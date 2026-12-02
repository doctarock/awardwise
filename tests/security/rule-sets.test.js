/**
 * Rule sets (Milestone 006, ADR-0017), enforced by the database itself:
 * drafts are invisible to ordinary users, only staff write, publication is
 * four-eyes by a publisher, published rules are immutable (even for the schema
 * owner), the definition hash cannot be forged, and published rule sets of one
 * instrument never overlap. All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext } from '../helpers/fixtures.js';

const U = {
  editor: '51000000-0000-4000-8000-0000000000e1',
  publisher: '51000000-0000-4000-8000-0000000000b1',
  publisher2: '51000000-0000-4000-8000-0000000000b2',
  user: '51000000-0000-4000-8000-0000000000aa',
};
const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';
const DEFINITION = JSON.stringify({ format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_hour' }, lineRounding: { places: 2, mode: 'half_up' } });

let app;
let owner;
let instrumentId;
const as = (userId, fn) => asContext(app, { userId }, fn);
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];

async function draft(label, from, to = null) {
  return as(U.editor, async (c) => (await one(c,
    'INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, effective_to, definition) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id',
    [instrumentId, label, from, to, DEFINITION])).id);
}
const submit = (id, by = U.editor) => as(by, (c) => c.query("UPDATE kb.rule_sets SET status = 'in_review' WHERE id = $1", [id]));
const publish = (id, by) => as(by, (c) => c.query("UPDATE kb.rule_sets SET status = 'published' WHERE id = $1", [id]));

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'rs-editor@example.test', 'Synthetic Editor', $5), ($2, 'rs-publisher@example.test', 'Synthetic Publisher', $5),
       ($3, 'rs-publisher2@example.test', 'Synthetic Publisher 2', $5), ($4, 'rs-user@example.test', 'Synthetic User', $5)`,
    [U.editor, U.publisher, U.publisher2, U.user, HASH],
  );
  await owner.query(
    "INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor'), ($2, 'kb_publisher'), ($3, 'kb_publisher')",
    [U.editor, U.publisher, U.publisher2],
  );
  await as(U.editor, async (c) => {
    const sourceId = (await one(c, "INSERT INTO kb.sources (key, name, authority, kind, is_synthetic) VALUES ('synthetic', 'SYNTHETIC source', 'Nobody', 'manual', true) RETURNING id")).id;
    instrumentId = (await one(c,
      "INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'SYN000001', 'SYNTHETIC Test Award', 'Nobody', $1) RETURNING id",
      [sourceId])).id;
  });
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('rule set integrity', () => {
  test('ordinary users neither see drafts nor write rule sets', async () => {
    const id = await draft('hidden', '2030-01-01');
    await as(U.user, async (c) => {
      assert.equal((await c.query('SELECT id FROM kb.rule_sets WHERE id = $1', [id])).rows.length, 0);
      await assert.rejects(c.query(
        'INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition) VALUES ($1, $2, $3, $4::jsonb)',
        [instrumentId, 'mine', '2030-01-01', DEFINITION]), { code: '42501' });
    });
  });

  test('rule sets start as drafts, and only in the rules format', async () => {
    await as(U.editor, async (c) => {
      await assert.rejects(c.query(
        "INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition, status) VALUES ($1, 'x', '2030-01-01', $2::jsonb, 'published')",
        [instrumentId, DEFINITION]), { code: '55000' });
    });
    await as(U.editor, async (c) => {
      await assert.rejects(c.query(
        "INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition) VALUES ($1, 'y', '2030-01-01', '{\"format\":\"other\"}'::jsonb)",
        [instrumentId]), { code: '23514' });
    });
  });

  test('the definition hash is always the database\'s own', async () => {
    const id = await draft('hash', '2031-01-01');
    const expected = (await owner.query("SELECT encode(sha256(convert_to(definition::text, 'UTF8')), 'hex') AS h FROM kb.rule_sets WHERE id = $1", [id])).rows[0].h;
    await as(U.editor, (c) => c.query("UPDATE kb.rule_sets SET definition_sha256 = repeat('0', 64) WHERE id = $1", [id]));
    assert.equal((await owner.query('SELECT definition_sha256 FROM kb.rule_sets WHERE id = $1', [id])).rows[0].definition_sha256, expected);
  });

  test('publication needs a publisher who did not submit it; editors cannot publish even with SQL', async () => {
    const id = await draft('four-eyes', '2032-01-01', '2032-06-01');
    await submit(id, U.publisher);
    await assert.rejects(publish(id, U.editor), { code: '42501' });
    await assert.rejects(publish(id, U.publisher), { code: '42501' }, 'the submitter cannot publish');
    await publish(id, U.publisher2);
    const row = (await owner.query('SELECT status, published_by FROM kb.rule_sets WHERE id = $1', [id])).rows[0];
    assert.deepEqual([row.status, row.published_by], ['published', U.publisher2]);
  });

  test('published rule sets are immutable, even for the schema owner', async () => {
    const id = await draft('frozen', '2033-01-01', '2034-01-01');
    await submit(id);
    await publish(id, U.publisher);
    for (const sql of [
      "UPDATE kb.rule_sets SET definition = jsonb_set(definition, '{weekStartsOn}', '\"sun\"') WHERE id = $1",
      "UPDATE kb.rule_sets SET effective_from = '2033-02-01' WHERE id = $1",
      "UPDATE kb.rule_sets SET status = 'draft' WHERE id = $1",
    ]) {
      await assert.rejects(as(U.publisher2, (c) => c.query(sql, [id])), { code: '55000' }, sql);
      await assert.rejects(owner.query(sql, [id]), { code: '55000' }, `owner: ${sql}`);
    }
    await assert.rejects(app.query('DELETE FROM kb.rule_sets WHERE id = $1', [id]), { code: '42501' }, 'no DELETE privilege');
  });

  test('published rule sets of one instrument never overlap', async () => {
    const a = await draft('overlap-a', '2040-01-01', '2041-01-01');
    const b = await draft('overlap-b', '2040-06-01', '2041-06-01');
    await submit(a);
    await submit(b);
    await publish(a, U.publisher);
    await assert.rejects(publish(b, U.publisher), { code: '23P01' });
  });

  test('as-at selection ignores drafts and respects what was known when', async () => {
    const id = await draft('as-at', '2050-01-01');
    const asAt = async (date, knownAt) => (await as(U.user, (c) => c.query('SELECT id FROM kb.rule_set_as_at($1, $2, coalesce($3::timestamptz, now()))', [instrumentId, date, knownAt ?? null]))).rows[0]?.id ?? null;
    assert.equal(await asAt('2050-06-01'), null, 'a draft is never in effect');
    const before = (await owner.query('SELECT now() AS t')).rows[0].t;
    await submit(id);
    await publish(id, U.publisher);
    assert.equal(await asAt('2050-06-01'), id);
    assert.equal(await asAt('2050-06-01', before), null, 'not yet published at that time');
    await as(U.user, async (c) => assert.equal((await c.query('SELECT id FROM kb.rule_sets WHERE id = $1', [id])).rows.length, 1, 'published rules are visible'));
  });
});
