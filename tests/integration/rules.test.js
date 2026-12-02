/**
 * Rule sets (Milestone 006) end to end: the staff API, the four-eyes
 * lifecycle, immutability, as-at selection and evaluation against a published
 * knowledgebase version. All award content is SYNTHETIC
 * (tests/fixtures/rules/synthetic-award.json).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluate } from '#rules/evaluate.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const FIXTURES = new URL('../fixtures/rules/', import.meta.url);
const award = JSON.parse(await readFile(new URL('synthetic-award.json', FIXTURES), 'utf8'));
const { cases } = JSON.parse(await readFile(new URL('cases.json', FIXTURES), 'utf8'));
const A = '/api/v1/admin';

let pool;
let owner;
let api;
let storageDir;
const people = {};
const s = {};

async function person(role) {
  const c = api.client();
  const user = await c.register(`rules-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role.replace(/2$/, '')]);
  return { client: c, user };
}

/** The synthetic award's content in the knowledgebase API's input format. */
function apiContent() {
  const { clauses, classifications, payComponents } = award.content;
  return {
    clauses: clauses.map((c) => ({ key: c.clause_key, heading: c.heading, textStatus: 'not_captured' })),
    classifications: classifications.map((c) => ({ key: c.classification_key, title: c.title, clauseKey: '15' })),
    payComponents: payComponents.map((pc) => ({
      key: pc.component_key, kind: pc.kind, name: `SYNTHETIC ${pc.component_key}`, classificationKey: pc.classification_key ?? undefined,
      rateBasis: pc.rate_basis, amount: pc.amount ?? undefined, percentage: pc.percentage ?? undefined,
      effectiveFrom: pc.effective_from ?? undefined, clauseKey: pc.clause_key, conditionsText: pc.conditions_text ?? undefined,
    })),
  };
}

const lineShape = (lines) => lines.map((l) => [l.type, l.ruleId, l.type === 'allowance' ? l.quantity : l.minutes, l.amount]);

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-rules-'));
  pool = appPool();
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  for (const role of ['kb_editor', 'kb_publisher', 'kb_publisher2', 'user']) people[role] = await person(role);

  const ed = people.kb_editor.client;
  s.sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-rules', name: 'SYNTHETIC rules source', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${s.sourceId}/documents`, {
    method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC Widget Award text',
  });
  s.documentId = (await doc.json()).data.id;
  s.instrumentId = (await ed.post(`${A}/instruments`, {
    instrumentType: 'modern_award', code: 'SYN000700', title: 'SYNTHETIC Widget Award 2026', authority: 'Nobody', sourceId: s.sourceId,
  })).body.data.id;
  const v = await ed.post(`${A}/instruments/${s.instrumentId}/versions`, {
    versionLabel: award.version.label, title: 'SYNTHETIC Widget Award', effectiveFrom: award.version.effectiveFrom, sourceDocumentId: s.documentId,
  });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  s.versionId = v.body.data.id;
  const content = await ed.request('PUT', `${A}/versions/${s.versionId}/content`, apiContent());
  assert.equal(content.status, 200, JSON.stringify(content.body));
  assert.equal((await ed.post(`${A}/versions/${s.versionId}/submit`)).status, 200);
  const pub = await people.kb_publisher.client.post(`${A}/versions/${s.versionId}/publish`);
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('rule set lifecycle', () => {
  test('rule sets are invisible to non-staff', async () => {
    assert.equal((await people.user.client.get(`${A}/instruments/${s.instrumentId}/rule-sets`)).status, 404);
  });

  test('nothing can be evaluated before a rule set is published', async () => {
    const r = await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: cases[0].input });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.details.reason, 'rule_set_not_in_effect');
  });

  test('an invalid definition is refused with every problem', async () => {
    const definition = structuredClone(award.definition);
    definition.penalties[1].priority = definition.penalties[0].priority;
    definition.hourlyRate = '25.00';
    const r = await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/rule-sets`, {
      versionLabel: 'bad', effectiveFrom: '2026-07-01', definition,
    });
    assert.equal(r.status, 400);
    const fields = r.body.error.details.map((d) => d.field);
    assert.ok(fields.includes('definition.penalties[1].priority') && fields.includes('definition.hourlyRate'), fields.join(', '));
  });

  test('draft → review → published by a different publisher; then immutable', async () => {
    const ed = people.kb_editor.client;
    const created = await ed.post(`${A}/instruments/${s.instrumentId}/rule-sets`, {
      versionLabel: award.ruleSet.label, effectiveFrom: award.ruleSet.effectiveFrom, definition: award.definition, changeSummary: 'SYNTHETIC first rules',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    s.v1 = created.body.data;
    assert.equal(s.v1.status, 'draft');
    assert.match(s.v1.definitionSha256, /^[0-9a-f]{64}$/);

    // The hash is the database's: supplying one is ignored.
    await owner.query("UPDATE kb.rule_sets SET definition_sha256 = repeat('0', 64) WHERE id = $1", [s.v1.id]);
    assert.equal((await owner.query('SELECT definition_sha256 FROM kb.rule_sets WHERE id = $1', [s.v1.id])).rows[0].definition_sha256, s.v1.definitionSha256);

    // A draft can be tried before review.
    const tried = await ed.post(`${A}/rule-sets/${s.v1.id}/evaluate`, { input: cases[0].input });
    assert.equal(tried.status, 200, JSON.stringify(tried.body));
    assert.equal(tried.body.data.totals.amount, cases[0].expected.total);

    assert.equal((await ed.post(`${A}/rule-sets/${s.v1.id}/publish`)).status, 403, 'editors cannot publish');
    const pub = people.kb_publisher.client;
    assert.equal((await pub.post(`${A}/rule-sets/${s.v1.id}/submit`)).status, 200);
    assert.equal((await pub.patch(`${A}/rule-sets/${s.v1.id}`, { changeSummary: 'edit under review' })).status, 409);
    const own = await pub.post(`${A}/rule-sets/${s.v1.id}/publish`);
    assert.equal(own.status, 403, 'the submitter cannot publish their own rule set');
    const ok = await people.kb_publisher2.client.post(`${A}/rule-sets/${s.v1.id}/publish`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.ruleSet.status, 'published');

    assert.equal((await ed.patch(`${A}/rule-sets/${s.v1.id}`, { changeSummary: 'x' })).status, 409);
    await assert.rejects(
      owner.query("UPDATE kb.rule_sets SET definition = jsonb_set(definition, '{weekStartsOn}', '\"sun\"') WHERE id = $1", [s.v1.id]),
      { code: '55000' }, 'published rules are immutable even for the schema owner',
    );
    const events = await owner.query("SELECT action FROM audit.events WHERE target_id = $1 ORDER BY occurred_at", [s.v1.id]);
    assert.deepEqual(events.rows.map((e) => e.action), ['kb.rule_set.created', 'kb.rule_set.submitted', 'kb.rule_set.published']);
  });
});

describe('evaluation against the published knowledgebase', () => {
  test('every hand-verified case gives the same result through the API as the pure engine', async () => {
    for (const c of cases) {
      const r = await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: c.input });
      if (c.expected.error) {
        assert.equal(r.status, 422, `${c.name}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error.code, 'calculation_refused');
        assert.equal(r.body.error.details.reason, c.expected.error, c.name);
        continue;
      }
      assert.equal(r.status, 200, `${c.name}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.data.totals.amount, c.expected.total, c.name);
      assert.deepEqual(lineShape(r.body.data.lines), c.expected.lines, c.name);
      assert.equal(r.body.data.ruleSet.id, s.v1.id);
      assert.equal(r.body.data.version.id, s.versionId);
      // Same definition → same hash as the pure engine computes.
      assert.equal(r.body.data.ruleSet.definitionSha256, evaluate({ ...award, input: c.input }).ruleSet.definitionSha256);
    }
  });

  test('the same request twice gives a byte-identical result', async () => {
    const a = await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: cases[3].input });
    const b = await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: cases[3].input });
    assert.equal(JSON.stringify(a.body.data), JSON.stringify(b.body.data));
  });

  test('a later rule set supersedes the earlier from its start date; each period uses its own rules', async () => {
    const definition = structuredClone(award.definition);
    definition.overtime[0].afterDailyHours = '8';
    const pub = people.kb_publisher.client;
    const v2 = (await people.kb_editor.client.post(`${A}/instruments/${s.instrumentId}/rule-sets`, {
      versionLabel: 'SYNTHETIC Widget rules v2', effectiveFrom: '2026-09-01', definition,
    })).body.data;
    assert.equal((await people.kb_editor.client.post(`${A}/rule-sets/${v2.id}/submit`)).status, 200);
    const published = await pub.post(`${A}/rule-sets/${v2.id}/publish`);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.equal(published.body.data.supersededRuleSetId, s.v1.id);
    const v1 = (await pub.get(`${A}/rule-sets/${s.v1.id}`)).body.data;
    assert.deepEqual([v1.status, v1.effectiveTo], ['superseded', '2026-09-01']);

    const shift = (date) => ({ employee: { classificationKey: 'level-1', employmentType: 'full_time' },
      shifts: [{ id: 's1', start: `${date}T09:00`, end: `${date}T17:30`, breaks: [{ start: `${date}T12:00`, end: `${date}T12:30` }] }] });
    const before = (await pub.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: shift('2026-08-05') })).body.data;
    const afterChange = (await pub.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: shift('2026-09-02') })).body.data;
    assert.deepEqual([before.ruleSet.id, before.totals.amount], [s.v1.id, '205.00'], '8 h with overtime after 7.6 h');
    assert.deepEqual([afterChange.ruleSet.id, afterChange.totals.amount], [v2.id, '200.00'], '8 h with overtime after 8 h: all ordinary');

    const spanning = { ...shift('2026-08-31'), shifts: [...shift('2026-08-31').shifts, { id: 's2', start: '2026-09-01T09:00', end: '2026-09-01T10:00' }] };
    const refused = await pub.post(`${A}/instruments/${s.instrumentId}/evaluate`, { input: spanning });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.error.details.reason, 'rule_set_not_in_effect');
  });
});
