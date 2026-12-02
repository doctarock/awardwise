/**
 * Generated base rule sets (ADR-0023), enforced by the database: only the
 * worker may offer one, kb.publish_generated_rule_set checks every reference
 * against the version itself, a rule set never carries an amount, staff cannot
 * forge a generated or unreviewed rule set, generation never touches people's
 * rules, and only a publisher reviews. All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withTransaction } from '#platform/db.js';
import { getParser } from '#ingest/parsers/index.js';
import { buildOutput } from '#ingest/validation.js';
import { createVersion, getVersionContent, replaceDraftContent } from '#knowledgebase/service.js';
import { generateBaseRules } from '#rules/generate.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext } from '../helpers/fixtures.js';

const U = {
  editor: '71000000-0000-4000-8000-0000000000e1',
  publisher: '71000000-0000-4000-8000-0000000000b1',
  publisher2: '71000000-0000-4000-8000-0000000000b2',
};
const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';

let app;
let owner;
let instrumentId;
let versionId;
let generated;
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
const offer = (definition, generation = { generator: generated.generator, gaps: generated.gaps }) => asIngest(async (c) => (await c.query(
  'SELECT kb.publish_generated_rule_set($1, $2::jsonb, $3::jsonb) AS d', [versionId, JSON.stringify(definition), JSON.stringify(generation)],
)).rows[0].d);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await owner.query(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'gr-editor@example.test', 'Synthetic Editor', $4), ($2, 'gr-pub@example.test', 'Synthetic Publisher', $4),
       ($3, 'gr-pub2@example.test', 'Synthetic Publisher 2', $4)`,
    [U.editor, U.publisher, U.publisher2, HASH],
  );
  await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor'), ($2, 'kb_publisher'), ($3, 'kb_publisher')",
    [U.editor, U.publisher, U.publisher2]);
  const sourceId = (await owner.query(
    "INSERT INTO kb.sources (key, name, authority, kind, is_synthetic, terms_reviewed_on) VALUES ('synthetic-gr', 'SYNTHETIC', 'Nobody', 'website', true, '2026-11-24') RETURNING id",
  )).rows[0].id;
  instrumentId = (await owner.query(
    "INSERT INTO kb.instruments (instrument_type, code, title, authority, source_id) VALUES ('modern_award', 'SYN000500', 'SYNTHETIC award', 'Nobody', $1) RETURNING id",
    [sourceId],
  )).rows[0].id;
  const out = buildOutput(getParser('awardwise_content_json').parse(await readFile(new URL('../fixtures/rules/base-rules-award.json', import.meta.url))));
  const doc = (await owner.query(
    "INSERT INTO kb.source_documents (source_id, media_type, byte_size, sha256, storage_key, retrieval_method) VALUES ($1, 'application/json', 1, repeat('5', 64), 'sha256/x', 'upload') RETURNING id",
    [sourceId],
  )).rows[0].id;
  versionId = await as(U.editor, async (c) => {
    const v = await createVersion(c, instrumentId, { versionLabel: 'v1', title: 'SYNTHETIC', effectiveFrom: '2026-07-01', sourceDocumentId: doc });
    await replaceDraftContent(c, v.id, out.content);
    await c.query("UPDATE kb.instrument_versions SET status = 'in_review' WHERE id = $1", [v.id]);
    return v.id;
  });
  await as(U.publisher, (c) => c.query("UPDATE kb.instrument_versions SET status = 'published' WHERE id = $1", [versionId]));
  const content = await as(U.editor, (c) => getVersionContent(c, versionId));
  generated = generateBaseRules({ version: { id: versionId, label: 'v1' }, content });
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('the generation function', () => {
  test('runs as the publishing role, and only the worker may call it', async () => {
    const fn = (await owner.query(
      "SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef FROM pg_proc p WHERE p.oid = 'kb.publish_generated_rule_set(uuid, jsonb, jsonb)'::regprocedure",
    )).rows[0];
    assert.deepEqual(fn, { owner: 'awardwise_autopublish', prosecdef: true });
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query("SELECT kb.publish_generated_rule_set($1, '{}'::jsonb, '{}'::jsonb)", [versionId]))), '42501');
  });

  test('refuses an amount, an unknown component, family or clause, and a record without its gaps', async () => {
    const withAmount = structuredClone(generated.definition);
    withAmount.allowances[0].amount = '99.00';
    assert.equal(await deniedCode(offer(withAmount)), '22023');
    const unknownKey = structuredClone(generated.definition);
    unknownKey.allowances[0].componentKey = 'fwc:expense-allowance:999';
    assert.equal(await deniedCode(offer(unknownKey)), '22023');
    const unknownFamily = structuredClone(generated.definition);
    unknownFamily.penalties[0].componentFamily = 'fwc:penalty:999';
    assert.equal(await deniedCode(offer(unknownFamily)), '22023');
    const unknownClause = structuredClone(generated.definition);
    unknownClause.penalties[0].clauseKey = '99.9';
    assert.equal(await deniedCode(offer(unknownClause)), '22023');
    assert.equal(await deniedCode(offer(generated.definition, { generator: generated.generator })), '22023');
    assert.equal(await deniedCode(offer(generated.definition, { generator: 'something-else/1.0.0', gaps: [] })), '22023');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM kb.rule_sets')).rows[0].n, 0);
  });

  test('publishes an honest definition unreviewed, once', async () => {
    const d = await offer(generated.definition);
    assert.equal(d.outcome, 'published_unreviewed', JSON.stringify(d));
    const rs = (await owner.query('SELECT * FROM kb.rule_sets WHERE id = $1', [d.ruleSetId])).rows[0];
    assert.deepEqual([rs.status, rs.review_status, rs.published_by, rs.source_version_id], ['published', 'unreviewed', null, versionId]);
    assert.equal(rs.generation.versionId, versionId);
    assert.deepEqual(await offer(generated.definition), { outcome: 'unchanged', ruleSetId: d.ruleSetId });
    assert.equal(await deniedCode(owner.query("UPDATE kb.rule_sets SET definition = '{\"format\":\"awardwise.rules/1\"}' WHERE id = $1", [d.ruleSetId])), '55000');
  });
});

describe('staff and generated rule sets', () => {
  test('staff cannot create a generated or unreviewed rule set, or claim generation', async () => {
    const insert = (cols, vals, params = []) => as(U.publisher, (c) => c.query(
      `INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition, ${cols}) VALUES ($1, 'forged', '2027-01-01', $2::jsonb, ${vals})`,
      [instrumentId, JSON.stringify(generated.definition), ...params]));
    assert.equal(await deniedCode(insert('review_status, generation, source_version_id', "'unreviewed', '{}'::jsonb, $3", [versionId])), '42501');
    assert.equal(await deniedCode(insert('generation, source_version_id', "'{}'::jsonb, $3", [versionId])), '42501');
    const [rs] = (await owner.query('SELECT id FROM kb.rule_sets WHERE generation IS NOT NULL')).rows;
    assert.equal(await deniedCode(as(U.publisher, (c) => c.query("UPDATE kb.rule_sets SET generation = '{}'::jsonb WHERE id = $1", [rs.id]))), '42501');
  });

  test('only a publisher, as a person, reviews; the reviewer is stamped; the review is final', async () => {
    const [rs] = (await owner.query("SELECT id FROM kb.rule_sets WHERE review_status = 'unreviewed'")).rows;
    const review = "UPDATE kb.rule_sets SET review_status = 'reviewed' WHERE id = $1";
    assert.equal(await deniedCode(as(U.editor, (c) => c.query(review, [rs.id]))), '42501');
    assert.equal(await deniedCode(owner.query(review, [rs.id])), '42501');
    await as(U.publisher, (c) => c.query("UPDATE kb.rule_sets SET review_status = 'reviewed', reviewed_by = $2 WHERE id = $1", [rs.id, U.editor]));
    const row = (await owner.query('SELECT reviewed_by, reviewed_at FROM kb.rule_sets WHERE id = $1', [rs.id])).rows[0];
    assert.equal(row.reviewed_by, U.publisher);
    assert.ok(row.reviewed_at);
    assert.equal(await deniedCode(as(U.publisher2, (c) => c.query("UPDATE kb.rule_sets SET review_status = 'unreviewed' WHERE id = $1", [rs.id]))), '55000');
  });

  test('generation never replaces or changes people\'s rules', async () => {
    const [gen] = (await owner.query("SELECT id FROM kb.rule_sets WHERE generation IS NOT NULL AND status = 'published'")).rows;
    await as(U.publisher, (c) => c.query("UPDATE kb.rule_sets SET status = 'withdrawn', withdrawn_reason = 'SYNTHETIC: people take over' WHERE id = $1", [gen.id]));
    const people = await as(U.editor, async (c) => (await c.query(
      "INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, definition) VALUES ($1, 'people', '2026-07-01', $2::jsonb) RETURNING id",
      [instrumentId, JSON.stringify(generated.definition)])).rows[0].id);
    await as(U.editor, (c) => c.query("UPDATE kb.rule_sets SET status = 'in_review' WHERE id = $1", [people]));
    await as(U.publisher, (c) => c.query("UPDATE kb.rule_sets SET status = 'published' WHERE id = $1", [people]));
    const changed = structuredClone(generated.definition);
    changed.allowances = [];
    assert.equal((await offer(changed)).outcome, 'people_rules_in_effect');
    const row = (await owner.query('SELECT status, generation FROM kb.rule_sets WHERE id = $1', [people])).rows[0];
    assert.deepEqual(row, { status: 'published', generation: null });
  });
});
