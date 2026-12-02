/**
 * The ingestion system actor (awardwise_ingest) and the ingest schema,
 * enforced by the database. All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

const U = {
  editor: '60000000-0000-4000-8000-0000000000e1',
  publisher: '60000000-0000-4000-8000-0000000000b1',
  user: '60000000-0000-4000-8000-0000000000aa',
};
const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Table-level privileges of the ingest role. Changing this list needs review (ADR-0010). */
const INGEST_TABLE_PRIVILEGES = [
  'ingest.changes:INSERT', 'ingest.changes:SELECT',
  'ingest.extractions:SELECT',
  'ingest.feeds:SELECT',
  'ingest.retrievals:INSERT', 'ingest.retrievals:SELECT',
  'ingest.runs:INSERT', 'ingest.runs:SELECT',
  // Read-only, limited by RLS to PUBLISHED material (Milestone 005 validation).
  'kb.classifications:SELECT', 'kb.clauses:SELECT', 'kb.cross_references:SELECT', 'kb.definitions:SELECT',
  'kb.instrument_versions:SELECT', 'kb.instruments:SELECT', 'kb.pay_components:SELECT',
  'kb.source_documents:INSERT', 'kb.source_documents:SELECT',
  'kb.sources:SELECT',
  'platform.jobs:INSERT', 'platform.jobs:SELECT',
  'platform.outbox_events:INSERT',
];

/** Column privileges on extractions: results belong to the ingest role, decisions to staff. */
const EXTRACTION_COLUMN_PRIVILEGES = {
  awardwise_ingest: {
    INSERT: ['change_id', 'document_id', 'parser', 'trigger'],
    UPDATE: ['comparison', 'effective_from', 'error', 'instrument_code', 'instrument_id', 'instrument_type', 'issues', 'output', 'output_sha256', 'parser_version', 'status'],
  },
  awardwise_app: {
    INSERT: ['document_id', 'parser', 'trigger'],
    UPDATE: ['proposed_version_id', 'rejection_note', 'release_note', 'status'],
  },
};

let app;
let owner;
let feedSourceId;
let otherSourceId;
let feedId;
let runId;
let changeId;
let documentId;
let instrumentId;
let publishedVersionId;
let draftVersionId;
let unfedDocumentId;

const asIngest = (fn) => withTransaction(app, async (c) => {
  await c.query('SET LOCAL ROLE awardwise_ingest');
  return fn(c);
});
const as = (userId, fn) => asContext(app, { userId }, fn);
const deniedCode = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err.code;
  }
  return 'allowed';
};
const insertDoc = (c, sourceId, { method = 'http', sha = 'c', createdBy = null } = {}) => c.query(
  `INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method, created_by)
   VALUES ($1, 'text/plain', 1, repeat($2, 64), 'sha256/x', $3, $4) RETURNING id`,
  [sourceId, sha, method, createdBy],
);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'ingest-editor@example.test', 'Synthetic Editor', $3), ($2, 'ingest-user@example.test', 'Synthetic User', $3)`,
    [U.editor, U.user, HASH],
  );
  await owner.query(
    "INSERT INTO identity.users (id, email, display_name, password_hash) VALUES ($1, 'ingest-publisher@example.test', 'Synthetic Publisher', $2)",
    [U.publisher, HASH],
  );
  await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor'), ($2, 'kb_publisher')", [U.editor, U.publisher]);
  const src = await owner.query(
    `INSERT INTO kb.sources (key, name, authority, kind, is_synthetic, terms_reviewed_on) VALUES
       ('synthetic-fed', 'SYNTHETIC fed', 'Nobody', 'website', true, '2026-11-24'),
       ('synthetic-unfed', 'SYNTHETIC unfed', 'Nobody', 'website', true, NULL) RETURNING id`,
  );
  [feedSourceId, otherSourceId] = src.rows.map((r) => r.id);
  feedId = (await owner.query(
    `INSERT INTO ingest.feeds (key, name, source_id, connector, target_url) VALUES ('synthetic-feed', 'SYNTHETIC', $1, 'http_document', 'https://www.example.gov.au/x') RETURNING id`,
    [feedSourceId],
  )).rows[0].id;
  documentId = (await insertDoc(owner, feedSourceId, { sha: 'd' })).rows[0].id;
  runId = (await owner.query(
    "INSERT INTO ingest.runs (feed_id, job_id, trigger) VALUES ($1, gen_random_uuid(), 'schedule') RETURNING id", [feedId],
  )).rows[0].id;
  await owner.query(
    "INSERT INTO ingest.retrievals (run_id, attempt, requested_url, outcome, started_at) VALUES ($1, 1, 'https://www.example.gov.au/x', 'stored', now())", [runId],
  );
  // A staff upload to a source that never gets a feed.
  const loose = (await owner.query("INSERT INTO kb.sources (key, name, authority, kind, is_synthetic) VALUES ('synthetic-loose', 'SYNTHETIC loose', 'Nobody', 'manual', true) RETURNING id")).rows[0].id;
  unfedDocumentId = (await insertDoc(owner, loose, { sha: '9', method: 'upload' })).rows[0].id;
  // A published version and a draft of one SYNTHETIC instrument.
  instrumentId = (await owner.query(
    "INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'SYN000009', 'SYNTHETIC award', 'Nobody', $1) RETURNING id",
    [feedSourceId],
  )).rows[0].id;
  const version = (label, from) => as(U.editor, async (c) => {
    const v = (await c.query(
      "INSERT INTO kb.instrument_versions (instrument_id, version_label, title, effective_from, source_document_id) VALUES ($1, $2, 'SYNTHETIC', $3, $4) RETURNING id",
      [instrumentId, label, from, documentId],
    )).rows[0].id;
    await c.query("INSERT INTO kb.clauses (instrument_version_id, clause_key, ordinal, heading, body) VALUES ($1, '1', 0, $2, 'SYNTHETIC text')", [v, label]);
    return v;
  });
  publishedVersionId = await version('published', '2025-07-01');
  await as(U.editor, (c) => c.query("UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = $1", [publishedVersionId]));
  await as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET status = 'published' WHERE id = $1", [publishedVersionId]));
  draftVersionId = await version('draft', '2026-07-01');
  changeId = (await owner.query(
    "INSERT INTO ingest.changes (feed_id, run_id, new_document_id, significance) VALUES ($1, $2, $3, 'initial') RETURNING id",
    [feedId, runId, documentId],
  )).rows[0].id;
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('the ingest role', () => {
  test('the app role may assume it but does not inherit its privileges', async () => {
    const { rows } = await owner.query(
      `SELECT inherit_option, set_option, admin_option FROM pg_auth_members
        WHERE roleid = 'awardwise_ingest'::regrole AND member = 'awardwise_app'::regrole`,
    );
    assert.deepEqual(rows, [{ inherit_option: false, set_option: true, admin_option: false }]);
    const role = (await owner.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'awardwise_ingest'")).rows[0];
    assert.deepEqual(role, { rolcanlogin: false, rolsuper: false, rolbypassrls: false });
    // Without SET ROLE the app role cannot write ingestion records.
    assert.equal(await deniedCode(app.query("INSERT INTO ingest.runs (feed_id, job_id, trigger) VALUES ($1, gen_random_uuid(), 'schedule')", [feedId])), '42501');
  });

  test('its table privileges match the reviewed list', async () => {
    const { rows } = await owner.query(
      `SELECT table_schema || '.' || table_name || ':' || privilege_type AS p FROM information_schema.role_table_grants
        WHERE grantee = 'awardwise_ingest' ORDER BY 1`,
    );
    assert.deepEqual(rows.map((r) => r.p), INGEST_TABLE_PRIVILEGES);
  });

  test('it cannot read tenant, identity or audit data', async () => {
    for (const table of ['workforce.employee_records', 'workforce.employments', 'tenancy.organisations', 'tenancy.memberships',
      'identity.users', 'identity.sessions', 'identity.platform_admins', 'audit.events', 'audit.row_changes']) {
      assert.equal(await deniedCode(asIngest((c) => c.query(`SELECT 1 FROM ${table} LIMIT 1`))), '42501', table);
    }
  });

  test('it reads published knowledgebase content only, never drafts, and cannot write it', async () => {
    const seen = await asIngest(async (c) => ({
      versions: (await c.query('SELECT id FROM kb.instrument_versions')).rows.map((r) => r.id),
      clauses: (await c.query('SELECT heading FROM kb.clauses')).rows.map((r) => r.heading),
      asAt: (await c.query("SELECT id FROM kb.version_as_at($1, '2026-08-01')", [instrumentId])).rows.map((r) => r.id),
    }));
    assert.deepEqual(seen.versions, [publishedVersionId]);
    assert.deepEqual(seen.clauses, ['published']);
    assert.deepEqual(seen.asAt, [publishedVersionId], 'the draft is invisible to as-at queries too');
    assert.equal(await deniedCode(asIngest((c) => c.query("UPDATE kb.clauses SET heading = 'x'"))), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query(
      "INSERT INTO kb.instrument_versions (instrument_id, version_label, title, effective_from, source_document_id) VALUES ($1, 'x', 'x', '2027-01-01', $2)",
      [instrumentId, documentId]))), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query("UPDATE kb.instruments SET title = 'x'"))), '42501');
  });

  test('column privileges on extractions match the reviewed list', async () => {
    const { rows } = await owner.query(
      `SELECT grantee, privilege_type, array_agg(column_name::text ORDER BY column_name) AS cols FROM information_schema.column_privileges
        WHERE table_schema = 'ingest' AND table_name = 'extractions' AND privilege_type IN ('INSERT', 'UPDATE')
          AND grantee IN ('awardwise_ingest', 'awardwise_app')
        GROUP BY grantee, privilege_type`,
    );
    const actual = {};
    for (const r of rows) (actual[r.grantee] ??= {})[r.privilege_type] = r.cols;
    assert.deepEqual(actual, EXTRACTION_COLUMN_PRIVILEGES);
  });

  test('it preserves documents only for sources that have a feed, only as retrievals, never attributed to a user', async () => {
    const ok = await asIngest(async (c) => (await insertDoc(c, feedSourceId, { sha: 'e' })).rows[0].id);
    assert.ok(ok);
    assert.equal(await deniedCode(asIngest((c) => insertDoc(c, otherSourceId, { sha: 'f' }))), '42501', 'source without a feed');
    assert.equal(await deniedCode(asIngest((c) => insertDoc(c, feedSourceId, { sha: 'f', method: 'upload' }))), '42501', 'upload');
    assert.equal(await deniedCode(asIngest((c) => insertDoc(c, feedSourceId, { sha: 'f', createdBy: U.editor }))), '42501', 'attributed');
    assert.equal(await deniedCode(asIngest((c) => c.query("UPDATE kb.source_documents SET title = 'x' WHERE id = $1", [ok]))), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query('DELETE FROM kb.source_documents WHERE id = $1', [ok]))), '42501');
    const visible = await asIngest(async (c) => (await c.query('SELECT source_id FROM kb.source_documents')).rows);
    assert.ok(visible.length >= 2 && visible.every((r) => r.source_id === feedSourceId), 'sees only documents of fed sources');
  });

  test('it maintains feed state but cannot change feed configuration', async () => {
    await asIngest((c) => c.query('UPDATE ingest.feeds SET last_checked_at = now(), consecutive_failures = 1 WHERE id = $1', [feedId]));
    for (const set of ["target_url = 'https://evil.example/'", 'enabled = true', "connector = 'fwc_mapd'", 'check_interval_minutes = 15']) {
      assert.equal(await deniedCode(asIngest((c) => c.query(`UPDATE ingest.feeds SET ${set} WHERE id = $1`, [feedId]))), '42501', set);
    }
  });

  test('retrievals are append-only for every role', async () => {
    assert.equal(await deniedCode(asIngest((c) => c.query("UPDATE ingest.retrievals SET outcome = 'rejected'"))), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query('DELETE FROM ingest.retrievals'))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.retrievals SET outcome = 'rejected'"))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query('DELETE FROM ingest.runs'))), '42501');
  });

  test('only the ingestion runner, the notifier, the investigator and the compliance actor assume a system role', async () => {
    const hits = [];
    async function walk(dir) {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.endsWith('.js') && /\bSET\s+(LOCAL\s+|SESSION\s+)?ROLE\b/i.test(await readFile(p, 'utf8'))) hits.push(path.relative(ROOT, p).replaceAll('\\', '/'));
      }
    }
    await walk(path.join(ROOT, 'apps'));
    await walk(path.join(ROOT, 'packages'));
    assert.deepEqual(hits.sort(), ['packages/compliance/src/role.js', 'packages/ingest/src/runner.js', 'packages/investigations/src/role.js', 'packages/notify/src/role.js']);
    const comply = await readFile(path.join(ROOT, 'packages/compliance/src/role.js'), 'utf8');
    assert.match(comply, /SET LOCAL ROLE awardwise_compliance'/);
    assert.doesNotMatch(comply, /awardwise_ingest|awardwise_autopublish|awardwise_notify|awardwise_investigate/);
    const investigate = await readFile(path.join(ROOT, 'packages/investigations/src/role.js'), 'utf8');
    assert.match(investigate, /SET LOCAL ROLE awardwise_investigate'/);
    assert.doesNotMatch(investigate, /awardwise_ingest|awardwise_autopublish|awardwise_notify/);
    assert.match(await readFile(path.join(ROOT, 'packages/notify/src/role.js'), 'utf8'), /SET LOCAL ROLE awardwise_notify'/);
    assert.doesNotMatch(await readFile(path.join(ROOT, 'packages/notify/src/role.js'), 'utf8'), /awardwise_ingest|awardwise_autopublish/);
  });
});

describe('staff access and review', () => {
  test('ingestion records are visible to staff only', async () => {
    for (const table of ['ingest.feeds', 'ingest.runs', 'ingest.retrievals', 'ingest.changes']) {
      const count = (userId) => as(userId, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
      assert.ok((await count(U.editor)) > 0, `${table} staff`);
      assert.equal(await count(U.user), 0, `${table} user`);
    }
    // A tenant member with an organisation context sees nothing either.
    const tenant = await asContext(app, { userId: IDS.userA, orgId: IDS.orgA }, async (c) => (await c.query('SELECT count(*)::int AS n FROM ingest.feeds')).rows[0].n);
    assert.equal(tenant, 0);
    assert.equal(await deniedCode(as(U.user, (c) => c.query(
      "INSERT INTO ingest.feeds (key, name, source_id, connector, target_url) VALUES ('nope', 'x', $1, 'http_document', 'https://x.example/')", [feedSourceId]))), '42501');
  });

  test('a feed cannot be enabled before its source terms are reviewed, and its source and connector are fixed', async () => {
    const unfed = await owner.query(
      "INSERT INTO ingest.feeds (key, name, source_id, connector, target_url) VALUES ('synthetic-unreviewed', 'x', $1, 'http_document', 'https://x.example/') RETURNING id",
      [otherSourceId],
    );
    assert.equal(await deniedCode(owner.query("UPDATE ingest.feeds SET enabled = true, next_check_at = now() WHERE id = $1", [unfed.rows[0].id])), '55000');
    assert.equal(await deniedCode(owner.query("UPDATE ingest.feeds SET connector = 'fwc_mapd' WHERE id = $1", [feedId])), '55000');
    assert.equal(await deniedCode(owner.query('UPDATE ingest.feeds SET enabled = true WHERE id = $1', [feedId])), '23514', 'enabled feeds need a schedule');
  });

  test('a change is reviewed once, the reviewer is stamped from the context and cannot be forged', async () => {
    assert.equal(await deniedCode(as(U.editor, (c) => c.query('UPDATE ingest.changes SET reviewed_by = $2 WHERE id = $1', [changeId, U.user]))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.changes SET review_note = 'sneaky' WHERE id = $1", [changeId]))), '55000');
    assert.equal(await deniedCode(owner.query("UPDATE ingest.changes SET status = 'acknowledged' WHERE id = $1", [changeId])), '42501', 'needs a user context');
    await as(U.editor, (c) => c.query("UPDATE ingest.changes SET status = 'acknowledged', review_note = 'ok' WHERE id = $1", [changeId]));
    const [row] = (await owner.query('SELECT * FROM ingest.changes WHERE id = $1', [changeId])).rows;
    assert.equal(row.reviewed_by, U.editor);
    assert.ok(row.reviewed_at);
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.changes SET status = 'dismissed' WHERE id = $1", [changeId]))), '55000');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.changes SET status = 'open' WHERE id = $1", [changeId]))), '55000');
  });
});

describe('extractions', () => {
  const RESULT = {
    output: { declaredSynthetic: true, instrument: { type: 'modern_award', code: 'SYN000009', title: null }, version: {}, content: {} },
    sha: 'a'.repeat(64),
  };
  const request = (docId = documentId) => as(U.editor, async (c) => (await c.query(
    "INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, 'awardwise_content_json', 'manual') RETURNING *", [docId],
  )).rows[0]);
  const record = (id, status) => asIngest((c) => c.query(
    `UPDATE ingest.extractions SET status = $2, parser_version = '1.0.0', output = $3::jsonb, output_sha256 = $4 WHERE id = $1`,
    [id, status, JSON.stringify(RESULT.output), RESULT.sha],
  ));
  const row = async (id) => (await owner.query('SELECT * FROM ingest.extractions WHERE id = $1', [id])).rows[0];

  test('staff request manual extractions; the requester is stamped; only the ingest role creates change-triggered ones', async () => {
    const ex = await request();
    assert.equal(ex.requested_by, U.editor);
    assert.equal(ex.status, 'pending');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query(
      "INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, 'awardwise_content_json', 'change')", [documentId]))), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query(
      "INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, 'awardwise_content_json', 'manual')", [documentId]))), '42501');
    assert.equal(await deniedCode(as(U.user, (c) => c.query(
      "INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, 'awardwise_content_json', 'manual')", [documentId]))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query(
      "INSERT INTO ingest.extractions (document_id, parser, trigger, status) VALUES ($1, 'awardwise_content_json', 'manual', 'ready')", [documentId]))), '42501',
      'status is not insertable');
  });

  test('only the ingest role records a result, once; staff cannot fake one', async () => {
    const ex = await request();
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'ready' WHERE id = $1", [ex.id]))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET output = '{}' WHERE id = $1", [ex.id]))), '42501');
    assert.equal(await deniedCode(owner.query("UPDATE ingest.extractions SET status = 'failed' WHERE id = $1", [ex.id])), '42501', 'not even the owner');
    await record(ex.id, 'quarantined');
    const done = await row(ex.id);
    assert.equal(done.status, 'quarantined');
    assert.ok(done.completed_at);
    // Once recorded, the ingest role can no longer touch it (its policy only covers pending rows).
    const again = await asIngest((c) => c.query("UPDATE ingest.extractions SET status = 'ready', issues = '[]' WHERE id = $1", [ex.id]));
    assert.equal(again.rowCount, 0);
    assert.equal((await row(ex.id)).status, 'quarantined');
  });

  test('release needs a note and a user; the reviewer is stamped and cannot be forged', async () => {
    const ex = await request();
    await record(ex.id, 'quarantined');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'ready' WHERE id = $1", [ex.id]))), '55000', 'no note');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET released_by = $2 WHERE id = $1", [ex.id, U.user]))), '42501');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET release_note = 'sneaky' WHERE id = $1", [ex.id]))), '55000', 'note without a decision');
    assert.equal(await deniedCode(owner.query("UPDATE ingest.extractions SET status = 'ready', release_note = 'x' WHERE id = $1", [ex.id])), '42501', 'needs a user context');
    await as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'ready', release_note = 'Checked against the source: SYNTHETIC' WHERE id = $1", [ex.id]));
    const r = await row(ex.id);
    assert.equal(r.status, 'ready');
    assert.equal(r.released_by, U.editor);
    assert.ok(r.released_at);
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'quarantined' WHERE id = $1", [ex.id]))), '55000');
  });

  test('a proposal must cite a draft of the same document; terminal states are final', async () => {
    const ex = await request();
    await record(ex.id, 'ready');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query(
      "UPDATE ingest.extractions SET status = 'proposed', proposed_version_id = $2 WHERE id = $1", [ex.id, publishedVersionId]))), '55000', 'not a draft');
    await as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'proposed', proposed_version_id = $2 WHERE id = $1", [ex.id, draftVersionId]));
    const r = await row(ex.id);
    assert.equal(r.proposed_by, U.editor);
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'rejected', rejection_note = 'x' WHERE id = $1", [ex.id]))), '55000');

    const other = await request();
    await record(other.id, 'ready');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'rejected' WHERE id = $1", [other.id]))), '55000', 'rejection needs a note');
    await as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'rejected', rejection_note = 'Wrong document' WHERE id = $1", [other.id]));
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE ingest.extractions SET status = 'ready' WHERE id = $1", [other.id]))), '55000');
  });

  test('the ingest role can read a document only once an extraction of it is requested', async () => {
    const sees = () => asIngest(async (c) => (await c.query('SELECT id FROM kb.source_documents WHERE id = $1', [unfedDocumentId])).rows.length);
    assert.equal(await sees(), 0);
    await request(unfedDocumentId);
    assert.equal(await sees(), 1);
  });

  test('extractions are visible to staff only', async () => {
    const count = (userId) => as(userId, async (c) => (await c.query('SELECT count(*)::int AS n FROM ingest.extractions')).rows[0].n);
    assert.ok((await count(U.editor)) > 0);
    assert.equal(await count(U.user), 0);
  });
});
