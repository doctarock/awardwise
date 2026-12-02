/**
 * Knowledgebase integrity, enforced by the database itself: visibility of
 * drafts, immutability of published law, the publication workflow (roles and
 * four eyes), non-overlapping effective dates and historical (as-at) queries.
 * All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext } from '../helpers/fixtures.js';

const U = {
  editor: '50000000-0000-4000-8000-0000000000e1',
  publisher: '50000000-0000-4000-8000-0000000000b1',
  publisher2: '50000000-0000-4000-8000-0000000000b2',
  user: '50000000-0000-4000-8000-0000000000aa',
};
const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';

let app;
let owner;
let sourceId;
let documentId;
let instrumentId;

const as = (userId, fn) => asContext(app, { userId }, fn);
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];

/** Create a draft version with minimal content as the editor; returns its id. */
async function draft(label, effectiveFrom, effectiveTo = null) {
  return as(U.editor, async (c) => {
    const v = await one(c,
      `INSERT INTO kb.instrument_versions (instrument_id, version_label, title, effective_from, effective_to, source_document_id)
       VALUES ($1, $2, 'SYNTHETIC Test Award', $3, $4, $5) RETURNING id`,
      [instrumentId, label, effectiveFrom, effectiveTo, documentId]);
    await c.query("INSERT INTO kb.clauses (instrument_version_id, clause_key, ordinal, heading, body) VALUES ($1, '15', 0, 'Minimum rates', 'Synthetic text')", [v.id]);
    await c.query("INSERT INTO kb.classifications (instrument_version_id, classification_key, title, clause_key) VALUES ($1, 'level-1', 'Synthetic L1', '15')", [v.id]);
    await c.query(
      `INSERT INTO kb.pay_components (instrument_version_id, component_key, kind, name, classification_key, rate_basis, amount, clause_key)
       VALUES ($1, 'min:level-1', 'minimum_rate', 'L1 hourly', 'level-1', 'per_hour', $2, '15')`,
      [v.id, label === 'v1' ? '25.0000' : '26.0000']);
    return v.id;
  });
}

async function submit(versionId, by = U.editor) {
  await as(by, (c) => c.query("UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = $1", [versionId]));
}

async function publishAs(by, versionId) {
  await as(by, (c) => c.query("UPDATE kb.instrument_versions SET status = 'published' WHERE id = $1", [versionId]));
}

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'kb-editor@example.test', 'Synthetic Editor', $5), ($2, 'kb-publisher@example.test', 'Synthetic Publisher', $5),
       ($3, 'kb-publisher2@example.test', 'Synthetic Publisher 2', $5), ($4, 'kb-user@example.test', 'Synthetic User', $5)`,
    [U.editor, U.publisher, U.publisher2, U.user, HASH],
  );
  await owner.query(
    "INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor'), ($2, 'kb_publisher'), ($3, 'kb_publisher')",
    [U.editor, U.publisher, U.publisher2],
  );
  await as(U.editor, async (c) => {
    sourceId = (await one(c, "INSERT INTO kb.sources (key, name, authority, kind, is_synthetic) VALUES ('synthetic', 'SYNTHETIC source', 'Nobody', 'manual', true) RETURNING id")).id;
    documentId = (await one(c,
      `INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method)
       VALUES ($1, 'text/plain', 9, repeat('a', 64), 'sha256/aa/aa/x', 'upload') RETURNING id`, [sourceId])).id;
    instrumentId = (await one(c,
      "INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'SYN000001', 'SYNTHETIC Test Award', 'Nobody', $1) RETURNING id",
      [sourceId])).id;
  });
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('visibility and write access', () => {
  test('ordinary users cannot see unpublished material', async () => {
    await draft('hidden-draft', '2020-01-01');
    await as(U.user, async (c) => {
      assert.equal((await c.query('SELECT * FROM kb.instruments')).rows.length, 0, 'instrument with no published version is hidden');
      assert.equal((await c.query('SELECT * FROM kb.instrument_versions')).rows.length, 0);
      assert.equal((await c.query('SELECT * FROM kb.clauses')).rows.length, 0);
      assert.equal((await c.query('SELECT * FROM kb.pay_components')).rows.length, 0);
      assert.equal((await c.query('SELECT * FROM kb.source_documents')).rows.length, 0);
    });
    await as(U.editor, async (c) => assert.ok((await c.query('SELECT * FROM kb.instrument_versions')).rows.length > 0));
  });

  test('ordinary users cannot write to the knowledgebase', async () => {
    const deny = (sql, params) => assert.rejects(as(U.user, (c) => c.query(sql, params)), { code: '42501' });
    await deny("INSERT INTO kb.sources (key, name, authority, kind) VALUES ('x-src', 'x', 'x', 'manual')");
    await deny("INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'X1', 'x', 'x', $1)", [sourceId]);
    await deny("INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method) VALUES ($1, 'text/plain', 1, repeat('b', 64), 'k', 'upload')", [sourceId]);
    const r = await as(U.user, (c) => c.query("UPDATE kb.sources SET name = 'pwned'"));
    assert.equal(r.rowCount, 0);
  });

  test('source documents are append-only for everyone using the app role', async () => {
    await assert.rejects(as(U.publisher, (c) => c.query("UPDATE kb.source_documents SET media_type = 'x'")), { code: '42501' });
    await assert.rejects(as(U.publisher, (c) => c.query('DELETE FROM kb.source_documents')), { code: '42501' });
  });

  test('platform roles cannot be self-granted', async () => {
    await assert.rejects(as(U.user, (c) => c.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'platform_admin')", [U.user])), { code: '42501' });
    await assert.rejects(as(U.editor, (c) => c.query("UPDATE identity.platform_admins SET role = 'platform_admin' WHERE user_id = $1", [U.editor])), { code: '42501' });
  });

  test('an as_stated pay component without its source wording is refused by the database', async () => {
    const v = await draft('as-stated-check', '2031-01-01');
    const insert = (text) => as(U.editor, (c) => c.query(
      `INSERT INTO kb.pay_components (instrument_version_id, component_key, kind, name, rate_basis, amount, conditions_text, clause_key)
       VALUES ($1, 'meal', 'expense_allowance', 'Meal', 'as_stated', '20.5800', $2, '15')`, [v, text]));
    await assert.rejects(insert(null), { code: '23514' });
    await insert('Payment: for each meal');
  });

  test('clause content hashes are computed by the database and cannot be forged', async () => {
    const v = await draft('hash-check', '2019-01-01', '2019-06-01');
    const row = await as(U.editor, async (c) => {
      await c.query("INSERT INTO kb.clauses (instrument_version_id, clause_key, ordinal, heading, body, content_hash) VALUES ($1, '20', 1, 'Head', 'Body', 'forged')", [v]);
      return one(c, "SELECT content_hash FROM kb.clauses WHERE instrument_version_id = $1 AND clause_key = '20'", [v]);
    });
    assert.equal(row.content_hash, '6f5fcc62a9953cc4c07b513f9bb232807febafe11dfb230b609b29b65045d5e8'); // sha256("Head\nBody")
  });
});

describe('publication workflow', () => {
  let v1;
  let v2;

  before(async () => {
    v1 = await draft('v1', '2024-07-01');
  });

  test('a draft cannot be published without review', async () => {
    await assert.rejects(publishAs(U.publisher, v1), { code: '55000' });
  });

  test('editors cannot publish, even with direct SQL', async () => {
    await submit(v1, U.publisher2);
    await assert.rejects(publishAs(U.editor, v1), { code: '42501' });
  });

  test('the submitter cannot publish their own version (four eyes)', async () => {
    await assert.rejects(publishAs(U.publisher2, v1), { code: '42501' });
  });

  test('a different publisher can publish; publisher and time are recorded by the database', async () => {
    await publishAs(U.publisher, v1);
    const row = await one(owner, 'SELECT status, published_by, published_at, submitted_by FROM kb.instrument_versions WHERE id = $1', [v1]);
    assert.equal(row.status, 'published');
    assert.equal(row.published_by, U.publisher);
    assert.equal(row.submitted_by, U.publisher2);
    assert.ok(row.published_at);
  });

  test('published content is immutable — even for the schema owner', async () => {
    for (const db of ['app', 'owner']) {
      const run = (sql) => (db === 'app' ? as(U.publisher, (c) => c.query(sql, [v1])) : owner.query(sql, [v1]));
      await assert.rejects(run("UPDATE kb.pay_components SET amount = '99.0000' WHERE instrument_version_id = $1"), { code: '55000' }, db);
      await assert.rejects(run('DELETE FROM kb.pay_components WHERE instrument_version_id = $1'), { code: '55000' }, db);
      await assert.rejects(run("INSERT INTO kb.clauses (instrument_version_id, clause_key, ordinal, body) VALUES ($1, '99', 9, 'x')"), { code: '55000' }, db);
      await assert.rejects(run("UPDATE kb.instrument_versions SET title = 'Rewritten' WHERE id = $1"), { code: '55000' }, db);
      await assert.rejects(run("UPDATE kb.instrument_versions SET effective_from = '2024-01-01' WHERE id = $1"), { code: '55000' }, db);
    }
    const rate = await one(owner, 'SELECT amount FROM kb.pay_components WHERE instrument_version_id = $1', [v1]);
    assert.equal(rate.amount, '25.0000');
  });

  test('published versions of one instrument can never overlap', async () => {
    v2 = await draft('v2', '2025-07-01');
    await submit(v2);
    // Publishing without superseding v1 (open-ended) would overlap.
    await assert.rejects(publishAs(U.publisher, v2), { code: '23P01' });
  });

  test('supersession closes the earlier version; then the later one can be published', async () => {
    await as(U.publisher, async (c) => {
      await c.query(
        "UPDATE kb.instrument_versions SET status = 'superseded', effective_to = '2025-07-01', superseded_at = now(), superseded_by_version_id = $2 WHERE id = $1",
        [v1, v2],
      );
      await c.query("UPDATE kb.instrument_versions SET status = 'published', supersedes_version_id = $2 WHERE id = $1", [v2, v1]);
    });
    const rows = (await owner.query('SELECT version_label, status, effective_from, effective_to FROM kb.instrument_versions WHERE id = ANY($1) ORDER BY effective_from', [[v1, v2]])).rows;
    assert.deepEqual(rows, [
      { version_label: 'v1', status: 'superseded', effective_from: '2024-07-01', effective_to: '2025-07-01' },
      { version_label: 'v2', status: 'published', effective_from: '2025-07-01', effective_to: null },
    ]);
    await assert.rejects(as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET effective_to = '2025-08-01' WHERE id = $1", [v1])), { code: '55000' }, 'end date fixed once set');
  });

  test('ordinary users see published and superseded law, and the source document behind it', async () => {
    await as(U.user, async (c) => {
      const labels = (await c.query('SELECT version_label FROM kb.instrument_versions ORDER BY effective_from')).rows.map((r) => r.version_label);
      assert.deepEqual(labels, ['v1', 'v2']);
      assert.equal((await c.query('SELECT * FROM kb.instruments')).rows.length, 1);
      assert.equal((await c.query('SELECT * FROM kb.source_documents')).rows.length, 1);
      assert.equal((await c.query('SELECT * FROM kb.pay_components')).rows.length, 2);
    });
  });

  test('as-at queries reconstruct what applied on a date, and what we knew at a time', async () => {
    const asAt = (date, knownAt) => as(U.user, async (c) =>
      (await one(c, 'SELECT version_label FROM kb.version_as_at($1, $2, coalesce($3::timestamptz, now()))', [instrumentId, date, knownAt ?? null]))?.version_label ?? null);
    assert.equal(await asAt('2024-06-30'), null, 'before the first version');
    assert.equal(await asAt('2024-07-01'), 'v1');
    assert.equal(await asAt('2025-06-30'), 'v1');
    assert.equal(await asAt('2025-07-01'), 'v2', 'end dates are exclusive');
    assert.equal(await asAt('2030-01-01'), 'v2');

    const times = await one(owner, 'SELECT published_at FROM kb.instrument_versions WHERE id = $1', [v2]);
    const beforeV2 = new Date(times.published_at.getTime() - 1).toISOString();
    assert.equal(await asAt('2025-08-01', beforeV2), 'v1', 'before v2 was published, v1 was believed open-ended');

    const rate = await as(U.user, async (c) => (await one(c, 'SELECT amount FROM kb.pay_components_as_at($1, $2)', [instrumentId, '2025-01-15'])).amount);
    assert.equal(rate, '25.0000');
  });

  test('withdrawal requires a publisher, is terminal, and is respected by as-at (bitemporally)', async () => {
    await assert.rejects(as(U.editor, (c) => c.query("UPDATE kb.instrument_versions SET status = 'withdrawn', withdrawn_reason = 'x' WHERE id = $1", [v2])), { code: '42501' });
    await as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET status = 'withdrawn', withdrawn_reason = 'SYNTHETIC extraction error' WHERE id = $1", [v2]));
    const row = await one(owner, 'SELECT withdrawn_at, withdrawn_by FROM kb.instrument_versions WHERE id = $1', [v2]);
    assert.equal(row.withdrawn_by, U.publisher);
    await assert.rejects(as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET status = 'published' WHERE id = $1", [v2])), { code: '55000' });

    const asAt = (date, knownAt) => as(U.user, async (c) =>
      (await one(c, 'SELECT version_label FROM kb.version_as_at($1, $2, coalesce($3::timestamptz, now()))', [instrumentId, date, knownAt ?? null]))?.version_label ?? null);
    assert.equal(await asAt('2025-08-01'), null, 'withdrawn versions no longer apply');
    assert.equal(await asAt('2025-08-01', new Date(row.withdrawn_at.getTime() - 1).toISOString()), 'v2', 'but past answers remain reproducible');
    // The withdrawn version and its content are still there for audit.
    assert.equal((await one(owner, 'SELECT count(*)::int AS n FROM kb.pay_components WHERE instrument_version_id = $1', [v2])).n, 1);
  });
});
