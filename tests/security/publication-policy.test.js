/**
 * Automatic publication (ADR-0012, ADR-0022), enforced by the database: the
 * publishing role cannot be assumed, a policy needs two different publishers,
 * and kb.auto_publish re-verifies every condition itself, so a forged
 * extraction result never gets a (reviewed) policy publication: at most an
 * unreviewed one, flagged as such. Only publishers review, as themselves.
 * All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '#platform/db.js';
import { getParser } from '#ingest/parsers/index.js';
import { buildOutput } from '#ingest/validation.js';
import { createVersion, replaceDraftContent } from '#knowledgebase/service.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext } from '../helpers/fixtures.js';

const U = {
  editor: '70000000-0000-4000-8000-0000000000e1',
  publisher: '70000000-0000-4000-8000-0000000000b1',
  publisher2: '70000000-0000-4000-8000-0000000000b2',
};
const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';
const FIXTURES = new URL('../fixtures/parsers/awardwise_content_json/', import.meta.url);

let app;
let owner;
let sourceId;
let feedId;
let instrumentId;
let previousId;
let policyId;
let v2;
let unreviewedId;

const as = (userId, fn) => asContext(app, { userId }, fn);
const asIngest = (fn) => withTransaction(app, async (c) => {
  await c.query('SET LOCAL ROLE awardwise_ingest');
  return fn(c);
});
const deniedCode = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err.code;
  }
  return 'allowed';
};
const parseFixture = async (name) => {
  const out = buildOutput(getParser('awardwise_content_json').parse(await readFile(new URL(`${name}.input.json`, FIXTURES))));
  out.instrument.code = 'SYN000400';
  return out;
};

/** A retrieved document, run, change and ready extraction carrying `output` and the claimed comparison. */
async function readyExtraction(output, { comparison, issues = [], retrievalMethod = 'http', status = 'ready', instrumentId: inst = instrumentId } = {}) {
  const doc = (await owner.query(
    `INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method)
     VALUES ($1, 'application/json', 1, $2, 'sha256/x', $3) RETURNING id`,
    [sourceId, randomUUID().replaceAll('-', '').padEnd(64, '0'), retrievalMethod],
  )).rows[0].id;
  const run = (await owner.query("INSERT INTO ingest.runs (feed_id, job_id, trigger) VALUES ($1, gen_random_uuid(), 'schedule') RETURNING id", [feedId])).rows[0].id;
  const change = (await owner.query(
    "INSERT INTO ingest.changes (feed_id, run_id, previous_document_id, new_document_id, significance) VALUES ($1, $2, $3, $3, 'content') RETURNING id",
    [feedId, run, doc],
  )).rows[0].id;
  return asIngest(async (c) => {
    const ex = (await c.query(
      "INSERT INTO ingest.extractions (document_id, change_id, parser, trigger) VALUES ($1, $2, 'awardwise_content_json', 'change') RETURNING id",
      [doc, change],
    )).rows[0].id;
    await c.query(
      `UPDATE ingest.extractions SET status = $7, parser_version = '1.0.0', instrument_type = 'modern_award', instrument_code = $8,
              instrument_id = $2, effective_from = $3, output = $4::jsonb, output_sha256 = repeat('a', 64), issues = $5::jsonb, comparison = $6::jsonb
        WHERE id = $1`,
      [ex, inst, output.version.effectiveFrom, JSON.stringify(output), JSON.stringify(issues),
        JSON.stringify(comparison ?? { changeClass: 'rate_only', previousVersionId: previousId }), status, output.instrument.code],
    );
    return ex;
  });
}

const autoPublish = (ex, allowSynthetic = true) => asIngest(async (c) => (await c.query('SELECT kb.auto_publish($1, $2) AS d', [ex, allowSynthetic])).rows[0].d);
/** The decision kb.auto_publish would take, rolled back so nothing is published. */
async function dryAutoPublish(ex) {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE awardwise_ingest');
    return (await c.query('SELECT kb.auto_publish($1, true) AS d', [ex])).rows[0].d;
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'ap-editor@example.test', 'Synthetic Editor', $4), ($2, 'ap-pub@example.test', 'Synthetic Publisher', $4),
       ($3, 'ap-pub2@example.test', 'Synthetic Publisher 2', $4)`,
    [U.editor, U.publisher, U.publisher2, HASH],
  );
  await owner.query(
    "INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor'), ($2, 'kb_publisher'), ($3, 'kb_publisher')",
    [U.editor, U.publisher, U.publisher2],
  );
  sourceId = (await owner.query(
    "INSERT INTO kb.sources (key, name, authority, kind, is_synthetic, terms_reviewed_on) VALUES ('synthetic-ap', 'SYNTHETIC', 'Nobody', 'website', true, '2026-11-24') RETURNING id",
  )).rows[0].id;
  feedId = (await owner.query(
    "INSERT INTO ingest.feeds (key, name, source_id, connector, target_url, parser) VALUES ('synthetic-ap', 'SYNTHETIC', $1, 'http_document', 'https://www.example.gov.au/x', 'awardwise_content_json') RETURNING id",
    [sourceId],
  )).rows[0].id;
  instrumentId = (await owner.query(
    "INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'SYN000400', 'SYNTHETIC award', 'Nobody', $1) RETURNING id",
    [sourceId],
  )).rows[0].id;
  // The published version (v1 fixture), through the normal workflow.
  const v1 = await parseFixture('synthetic-award-v1');
  const doc1 = (await owner.query(
    "INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method) VALUES ($1, 'application/json', 1, repeat('1', 64), 'sha256/x', 'upload') RETURNING id",
    [sourceId],
  )).rows[0].id;
  previousId = await as(U.editor, async (c) => {
    const v = await createVersion(c, instrumentId, { versionLabel: 'v1', title: 'SYNTHETIC', effectiveFrom: '2026-07-01', sourceDocumentId: doc1 });
    await replaceDraftContent(c, v.id, v1.content);
    await c.query("UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = $1", [v.id]);
    return v.id;
  });
  await as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET status = 'published' WHERE id = $1", [previousId]));
  v2 = await parseFixture('synthetic-award-v2-rates');
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('the publishing role and function', () => {
  test('nobody can log in as, assume or inherit the publishing role', async () => {
    const role = (await owner.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'awardwise_autopublish'")).rows[0];
    assert.deepEqual(role, { rolcanlogin: false, rolsuper: false, rolbypassrls: false });
    const members = await owner.query("SELECT 1 FROM pg_auth_members WHERE roleid = 'awardwise_autopublish'::regrole AND (set_option OR inherit_option)");
    assert.equal(members.rows.length, 0);
    assert.equal(await deniedCode(app.query('SET ROLE awardwise_autopublish')), '42501');
    assert.equal(await deniedCode(asIngest((c) => c.query('SET ROLE awardwise_autopublish'))), '42501');
  });

  test('kb.auto_publish runs as the publishing role and only the worker may call it', async () => {
    const fn = (await owner.query(
      "SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef FROM pg_proc p WHERE p.oid = 'kb.auto_publish(uuid, boolean)'::regprocedure",
    )).rows[0];
    assert.deepEqual(fn, { owner: 'awardwise_autopublish', prosecdef: true });
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query('SELECT kb.auto_publish(gen_random_uuid(), true)'))), '42501');
    assert.deepEqual(await asIngest(async (c) => (await c.query('SELECT kb.auto_publish(gen_random_uuid(), true) AS d')).rows[0].d), { outcome: 'not_applicable' });
  });

  test('staff cannot mark a version as automatically published', async () => {
    const fake = randomUUID();
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "INSERT INTO kb.instrument_versions (instrument_id, version_label, title, effective_from, source_document_id, auto_published_policy_id) SELECT $1, 'x', 'x', '2030-01-01', source_document_id, $2 FROM kb.instrument_versions WHERE id = $3",
      [instrumentId, fake, previousId]))), '42501');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query('UPDATE kb.instrument_versions SET auto_published_policy_id = $2 WHERE id = $1', [previousId, fake]))), '42501');
  });
});

describe('co-signed policies', () => {
  const insertPolicy = (userId, { validFrom = 'current_date', days = 300 } = {}) => as(userId, async (c) => (await c.query(
    `INSERT INTO kb.publication_policies (instrument_id, feed_id, max_increase_percent, valid_from, expires_on, rationale)
     VALUES ($1, $2, '5', ${validFrom}, ${validFrom} + ${days}, 'SYNTHETIC annual review') RETURNING *`, [instrumentId, feedId],
  )).rows[0]);

  test('only publishers create policies, the creator is stamped, and they last at most 366 days', async () => {
    assert.equal(await deniedCode(insertPolicy(U.editor)), '42501');
    assert.equal(await deniedCode(insertPolicy(U.publisher, { days: 367 })), '23514');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "INSERT INTO kb.publication_policies (instrument_id, feed_id, max_increase_percent, valid_from, expires_on, rationale, created_by) VALUES ($1, $2, '5', current_date, current_date + 30, 'x', $3)",
      [instrumentId, feedId, U.publisher2]))), '42501', 'created_by is not insertable');
    const p = await insertPolicy(U.publisher);
    assert.equal(p.created_by, U.publisher);
    assert.equal(p.status, 'pending_approval');
    policyId = p.id;
  });

  test('approval needs a different publisher; terms are immutable; revocation is final', async () => {
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [policyId]))), '42501', 'own policy');
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [policyId]))), '42501', 'editor');
    assert.equal(await deniedCode(owner.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [policyId])), '42501', 'no user');
    await as(U.publisher2, (c) => c.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [policyId]));
    const p = (await owner.query('SELECT * FROM kb.publication_policies WHERE id = $1', [policyId])).rows[0];
    assert.equal(p.approved_by, U.publisher2);
    assert.equal(await deniedCode(as(U.publisher2, (c) => c.query("UPDATE kb.publication_policies SET max_increase_percent = '9' WHERE id = $1", [policyId]))), '42501');
    assert.equal(await deniedCode(owner.query("UPDATE kb.publication_policies SET max_increase_percent = '9' WHERE id = $1", [policyId])), '55000', 'not even the owner');

    const other = await insertPolicy(U.publisher);
    assert.equal(await deniedCode(as(U.editor, (c) => c.query("UPDATE kb.publication_policies SET status = 'revoked' WHERE id = $1", [other.id]))), '55000', 'needs a reason');
    await as(U.editor, (c) => c.query("UPDATE kb.publication_policies SET status = 'revoked', revocation_reason = 'SYNTHETIC' WHERE id = $1", [other.id]));
    assert.equal(await deniedCode(as(U.publisher2, (c) => c.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [other.id]))), '55000');
  });

  test('policies are visible to staff only', async () => {
    const n = await asContext(app, { userId: randomUUID() }, async (c) => (await c.query('SELECT count(*)::int AS n FROM kb.publication_policies')).rows[0].n);
    assert.equal(n, 0);
  });
});

describe('kb.auto_publish verifies for itself', () => {
  test('a forged "rate_only" result with changed clause text gets no policy publication: only an unreviewed one', async () => {
    const forged = structuredClone(v2);
    forged.content.clauses[0].body = 'SYNTHETIC: quietly changed wording.';
    const d = await dryAutoPublish(await readyExtraction(forged));
    assert.equal(d.outcome, 'published_unreviewed');
    assert.equal(d.policyId, undefined);
    assert.deepEqual(d.policyReasons, ['Clauses differ from the published version.']);
  });

  test('decreases, increases beyond the band, changed pay terms and warnings fail the policy; uploads and synthetic data publish nothing', async () => {
    const policyReasons = async (output, opts) => (await dryAutoPublish(await readyExtraction(output, opts))).policyReasons;
    const down = structuredClone(v2);
    down.content.payComponents[0].amount = '24.00';
    assert.deepEqual(await policyReasons(down), ['1 rate(s) decrease.']);

    const big = structuredClone(v2);
    big.content.payComponents[0].amount = '26.5000'; // +6% against a 5% band
    assert.deepEqual(await policyReasons(big), ["1 rate(s) increase by more than the policy's 5.00%."]);

    const terms = structuredClone(v2);
    terms.content.payComponents[0].employment_types = ['casual'];
    assert.deepEqual(await policyReasons(terms), ['Pay components differ from the published version in more than their rates.']);

    assert.deepEqual(await policyReasons(v2, { issues: [{ code: 'rate_order', severity: 'warning', message: 'x' }] }),
      ['The extraction has validation issues (including warnings).']);

    const uploaded = await readyExtraction(v2, { retrievalMethod: 'upload' });
    const d = await autoPublish(uploaded);
    assert.equal(d.outcome, 'not_eligible');
    assert.deepEqual(d.reasons, ['The document was not retrieved automatically: a staff upload is published by people.']);
    assert.equal((await owner.query('SELECT auto_publication FROM ingest.extractions WHERE id = $1', [uploaded])).rows[0].auto_publication.outcome, 'not_eligible');
    assert.deepEqual(await autoPublish(uploaded), { outcome: 'not_applicable' }, 'the decision is recorded once');

    assert.deepEqual((await autoPublish(await readyExtraction(v2), false)).reasons, ['The document comes from a synthetic source.']);
  });

  test('an honest rate-only increase within the band is published as reviewed, superseding the previous version', async () => {
    const ex = await readyExtraction(v2);
    const d = await autoPublish(ex);
    assert.equal(d.outcome, 'published', JSON.stringify(d));
    const v = (await owner.query('SELECT * FROM kb.instrument_versions WHERE id = $1', [d.versionId])).rows[0];
    assert.equal(v.status, 'published');
    assert.equal(v.review_status, 'reviewed');
    assert.equal(v.published_by, null);
    assert.equal(v.submitted_by, null);
    assert.equal(v.auto_published_policy_id, policyId);
    assert.equal(v.published_from_extraction_id, ex);
    assert.equal(v.provenance.autoPublication.approvedBy, U.publisher2);
    const prev = (await owner.query('SELECT status, effective_to FROM kb.instrument_versions WHERE id = $1', [previousId])).rows[0];
    assert.deepEqual(prev, { status: 'superseded', effective_to: '2027-07-01' });
    const amount = (await owner.query("SELECT amount FROM kb.pay_components WHERE instrument_version_id = $1 AND component_key = 'min:level-1:hourly'", [d.versionId])).rows[0].amount;
    assert.equal(amount, '25.8750');
    const ext = (await owner.query('SELECT status, proposed_version_id FROM ingest.extractions WHERE id = $1', [ex])).rows[0];
    assert.deepEqual(ext, { status: 'auto_published', proposed_version_id: d.versionId });
    const [ev] = (await owner.query("SELECT * FROM audit.events WHERE action = 'kb.version.auto_published'")).rows;
    assert.equal(ev.actor_type, 'system');
    assert.equal(ev.target_id, d.versionId);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM platform.outbox_events WHERE event_type = 'kb.version_auto_published'")).rows[0].n, 1);
    // A second extraction of the same content is now stale: v2 is the published version, and the label exists.
    const again = await autoPublish(await readyExtraction(v2));
    assert.equal(again.outcome, 'not_eligible');
  });

  test('without an active policy, a newer version is published unreviewed; it is immutable except for its review', async () => {
    const [v] = (await owner.query('SELECT id FROM kb.instrument_versions WHERE auto_published_policy_id IS NOT NULL')).rows;
    assert.equal(await deniedCode(owner.query("UPDATE kb.instrument_versions SET title = 'x' WHERE id = $1", [v.id])), '55000');
    await as(U.editor, (c) => c.query("UPDATE kb.publication_policies SET status = 'revoked', revocation_reason = 'SYNTHETIC stop' WHERE id = $1", [policyId]));
    const v3 = structuredClone(v2);
    v3.version.label = 'v3';
    v3.version.effectiveFrom = '2028-07-01';
    v3.version.commencementBasis = null;
    const d = await autoPublish(await readyExtraction(v3, { comparison: { changeClass: 'rate_only', previousVersionId: v.id } }));
    assert.equal(d.outcome, 'published_unreviewed', JSON.stringify(d));
    assert.equal(d.policyId, undefined);
    unreviewedId = d.versionId;
    const row = (await owner.query('SELECT * FROM kb.instrument_versions WHERE id = $1', [unreviewedId])).rows[0];
    assert.deepEqual([row.status, row.review_status, row.commencement_basis, row.auto_published_policy_id, row.supersedes_version_id],
      ['published', 'unreviewed', null, null, v.id]);

    // Content and terms stay immutable, also while unreviewed.
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET title = 'x' WHERE id = $1", [unreviewedId]))), '55000');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "UPDATE kb.pay_components SET amount = '1.00' WHERE instrument_version_id = $1 AND component_key = 'min:level-1:hourly'", [unreviewedId]))), '55000');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "UPDATE kb.instrument_versions SET review_status = 'reviewed', commencement_basis = 'on_date', title = 'x' WHERE id = $1", [unreviewedId]))), '55000',
      'a review changes nothing else');
  });

  test('only a publisher, as a person, reviews; the reviewer is stamped; a stated commencement basis never changes', async () => {
    const review = "UPDATE kb.instrument_versions SET review_status = 'reviewed', commencement_basis = 'on_date' WHERE id = $1";
    assert.equal(await deniedCode(as(U.editor, (c) => c.query(review, [unreviewedId]))), '42501', 'editor');
    assert.equal(await deniedCode(owner.query(review, [unreviewedId])), '42501', 'no user');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "UPDATE kb.instrument_versions SET review_status = 'reviewed' WHERE id = $1", [unreviewedId]))), '23514', 'the commencement basis must be set');
    await as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET review_status = 'reviewed', commencement_basis = 'on_date', reviewed_by = $2 WHERE id = $1", [unreviewedId, U.editor]));
    const row = (await owner.query('SELECT review_status, reviewed_by, reviewed_at, commencement_basis FROM kb.instrument_versions WHERE id = $1', [unreviewedId])).rows[0];
    assert.equal(row.reviewed_by, U.publisher, 'the guard stamps the reviewer, whatever was sent');
    assert.ok(row.reviewed_at);
    assert.equal(row.commencement_basis, 'on_date');
    assert.equal(await deniedCode(as(U.publisher2, (c) => c.query(
      "UPDATE kb.instrument_versions SET review_status = 'unreviewed' WHERE id = $1", [unreviewedId]))), '55000', 'a review cannot be undone');
    assert.equal(await deniedCode(as(U.publisher2, (c) => c.query(
      "UPDATE kb.instrument_versions SET commencement_basis = 'first_full_pay_period_on_or_after' WHERE id = $1", [unreviewedId]))), '55000');
  });

  test('staff cannot create an unreviewed version or claim an extraction published it', async () => {
    const insert = (cols, vals) => as(U.publisher, (c) => c.query(
      `INSERT INTO kb.instrument_versions (instrument_id, version_label, title, effective_from, source_document_id, ${cols})
       SELECT $1, 'forged', 'x', '2031-01-01', source_document_id, ${vals} FROM kb.instrument_versions WHERE id = $2`, [instrumentId, previousId]));
    assert.equal(await deniedCode(insert('review_status, commencement_basis', "'unreviewed', NULL")), '42501');
    const [ex] = (await owner.query('SELECT id FROM ingest.extractions LIMIT 1')).rows;
    assert.equal(await deniedCode(insert('published_from_extraction_id', `'${ex.id}'`)), '42501');
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query(
      "UPDATE kb.instrument_versions SET published_from_extraction_id = $2 WHERE id = $1", [previousId, ex.id]))), '42501');
  });

  test('a quarantined extraction is published unreviewed, carrying its issues', async () => {
    const v4 = structuredClone(v2);
    v4.version.label = 'v4';
    v4.version.effectiveFrom = '2029-07-01';
    v4.content.payComponents[0].amount = '20.00';
    const current = (await owner.query("SELECT id FROM kb.instrument_versions WHERE instrument_id = $1 AND status = 'published'", [instrumentId])).rows[0].id;
    const ex = await readyExtraction(v4, { status: 'quarantined', issues: [{ code: 'rate_decrease', severity: 'quarantine', message: 'x' }],
      comparison: { changeClass: 'rate_only', previousVersionId: current } });
    const d = await autoPublish(ex);
    assert.equal(d.outcome, 'published_unreviewed', JSON.stringify(d));
    const v = (await owner.query('SELECT review_status, provenance FROM kb.instrument_versions WHERE id = $1', [d.versionId])).rows[0];
    assert.equal(v.review_status, 'unreviewed');
    assert.deepEqual(v.provenance.extraction.issues, [{ code: 'rate_decrease', severity: 'quarantine' }]);
    assert.equal(v.provenance.extraction.status, 'quarantined');
  });

  test('an unknown instrument is created; one created after validation makes the extraction stale', async () => {
    const fresh = structuredClone(v2);
    fresh.instrument = { type: 'modern_award', code: 'SYN000401', title: 'SYNTHETIC new award' };
    const ex = await readyExtraction(fresh, { instrumentId: null, comparison: { changeClass: 'initial', previousVersionId: null } });
    const d = await autoPublish(ex);
    assert.equal(d.outcome, 'published_unreviewed', JSON.stringify(d));
    assert.equal(d.instrumentCreated, true);
    const inst = (await owner.query("SELECT title, authority, source_id FROM kb.instruments WHERE code = 'SYN000401'")).rows[0];
    assert.deepEqual(inst, { title: 'SYNTHETIC new award', authority: 'Nobody', source_id: sourceId });

    const stale = await readyExtraction({ ...fresh, version: { ...fresh.version, label: 'again' } }, { instrumentId: null, comparison: { changeClass: 'initial', previousVersionId: null } });
    const s2 = await autoPublish(stale);
    assert.equal(s2.outcome, 'not_eligible');
    assert.match(s2.reasons.join(' '), /created after this extraction was validated/);
  });
});
