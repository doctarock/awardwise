/**
 * Classification (Milestone 008) end to end: staff publish an award version
 * and a rule set with criteria; an employer assesses, requests, and decides.
 * Includes the AI suggestion path with a test provider (no real provider is
 * integrated). Everything is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { requestSuggestion } from '#classification/service.js';
import { AiOutputError } from '#ai/suggestions.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { asContext } from '../helpers/fixtures.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
const A = '/api/v1/admin';

let pool;
let owner;
let api;
let storageDir;
let orgId;
let employmentId;
let instrumentId;
const people = {};
const O = () => `/api/v1/organisations/${orgId}`;

async function person(label, staffRole) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  if (staffRole) await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, staffRole]);
  return { client, user, email };
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-class-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  people.owner = await person('owner');
  people.hr = await person('hr');
  people.payroll = await person('payroll');
  people.other = await person('other-owner');

  // Staff: a published SYNTHETIC version and a rule set with classification criteria.
  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-class', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, {
    method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC award',
  });
  const documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000800', title: 'SYNTHETIC Widget Award', authority: 'Nobody', sourceId })).body.data.id;
  const versionId = (await ed.post(`${A}/instruments/${instrumentId}/versions`, { versionLabel: 'SYNTHETIC 2026', title: 'SYNTHETIC', effectiveFrom: '2026-07-01', sourceDocumentId: documentId })).body.data.id;
  const content = {
    clauses: fx.content.clauses.map((c) => ({ key: c.clause_key, heading: `SYNTHETIC ${c.clause_key}`, textStatus: 'not_captured' })),
    classifications: fx.content.classifications.map((c) => ({ key: c.classification_key, title: c.title, levelOrdinal: c.level_ordinal, clauseKey: '14' })),
    payComponents: fx.content.classifications.map((c, i) => ({ key: `min:${c.classification_key}`, kind: 'minimum_rate', name: `SYNTHETIC ${c.title}`, classificationKey: c.classification_key, rateBasis: 'per_week', amount: `${900 + i * 50}.0000`, clauseKey: '15' })),
  };
  assert.equal((await ed.request('PUT', `${A}/versions/${versionId}/content`, content)).status, 200);
  await ed.post(`${A}/versions/${versionId}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/versions/${versionId}/publish`)).status, 200);
  const definition = { format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_week', divisor: '38', rounding: { places: 4, mode: 'half_up' } }, lineRounding: { places: 2, mode: 'half_up' }, classification: fx.classification };
  const ruleSetId = (await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC rules', effectiveFrom: '2026-07-01', definition })).body.data.id;
  await ed.post(`${A}/rule-sets/${ruleSetId}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${ruleSetId}/publish`)).status, 200);

  // Employer: an organisation, an HR manager and a payroll officer, an employment.
  orgId = (await people.owner.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Widgets Pty Ltd' })).body.data.id;
  for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer']]) {
    await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [p.user.id]);
    const r = await people.owner.client.post(`${O()}/members`, { email: p.email, role });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const employeeId = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Pressoperator' })).body.data.id;
  employmentId = (await people.hr.client.post(`${O()}/employees/${employeeId}/employments`, { employmentType: 'full_time', startDate: '2026-07-01' })).body.data.id;
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

const ambiguousFacts = { duties: ['pack', 'operate-machine'], qualifications: ['cert-ii'] };

describe('assess, request and decide', () => {
  const s = {};

  test('assessment shows every candidate and flags ambiguity; nothing is stored', async () => {
    const r = await people.hr.client.post(`${O()}/classification/assess`, { instrumentId, asAt: '2026-08-01', facts: ambiguousFacts });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.ambiguous, true);
    assert.deepEqual(r.body.data.candidates.map((c) => [c.classificationKey, c.outcome]), [['level-2', 'meets'], ['level-1', 'meets'], ['level-3', 'does_not_meet']]);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM classification.requests')).rows[0].n, 0);
    const before = await people.hr.client.post(`${O()}/classification/assess`, { instrumentId, asAt: '2026-06-30', facts: ambiguousFacts });
    assert.equal(before.status, 422);
    assert.equal(before.body.error.details.reason, 'version_not_in_effect');
    const bad = await people.hr.client.post(`${O()}/classification/assess`, { instrumentId, asAt: '2026-08-01', facts: { duties: ['juggle'] } });
    assert.deepEqual([bad.status, bad.body.error.details.reason], [422, 'facts_invalid']);
  });

  test('a request pins the facts, the assessment, the rule set and the version; it is never decided automatically', async () => {
    const r = await people.hr.client.post(`${O()}/classification-requests`, { employmentId, instrumentId, asAt: '2026-08-01', facts: ambiguousFacts, note: 'SYNTHETIC' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.request = r.body.data;
    assert.equal(s.request.status, 'open');
    assert.equal(s.request.assessment.ambiguous, true);
    assert.ok(s.request.ruleSetId && s.request.versionId);
    const got = (await people.hr.client.get(`${O()}/classification-requests/${s.request.id}`)).body.data;
    assert.deepEqual([got.request.status, got.decisions.length], ['open', 0], 'no decision exists until a person records one');
  });

  test('read-only roles see requests but cannot decide; other organisations see nothing', async () => {
    assert.equal((await people.payroll.client.get(`${O()}/classification-requests/${s.request.id}`)).status, 200);
    assert.equal((await people.payroll.client.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-2', effectiveFrom: '2026-08-01' })).status, 403);
    assert.equal((await people.other.client.get(`${O()}/classification-requests/${s.request.id}`)).status, 404);
  });

  test('AI suggestions are unavailable until a provider is integrated', async () => {
    const r = await people.hr.client.post(`${O()}/classification-requests/${s.request.id}/ai-suggestions`);
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /AI_PROVIDER=none/);
  });

  test('an AI suggestion (test provider) is labelled, validated and never becomes a decision', async () => {
    const provider = (output) => ({ name: 'test-provider', model: 'synthetic-1', suggestClassification: async (prompt) => {
      assert.ok(!JSON.stringify(prompt).includes('Pressoperator'), 'no personal details reach the provider');
      return output;
    } });
    const ctx = { userId: people.hr.user.id, orgId };
    const saved = await asContext(pool, ctx, (c) => requestSuggestion(c, orgId, s.request.id, provider({ classificationKey: 'level-2', rationale: 'Operates a press and holds a Certificate II.', citedClauses: ['14.2'] })));
    assert.equal(saved.label, 'ai_suggestion');
    await assert.rejects(
      asContext(pool, ctx, (c) => requestSuggestion(c, orgId, s.request.id, provider({ classificationKey: 'level-2', rationale: 'x', citedClauses: ['14.2'], outcome: 'confirmed' }))),
      AiOutputError, 'extra fields (e.g. a decision) are rejected',
    );
    const got = (await people.hr.client.get(`${O()}/classification-requests/${s.request.id}`)).body.data;
    assert.equal(got.aiSuggestions.length, 1);
    assert.equal(got.aiSuggestions[0].label, 'ai_suggestion');
    assert.deepEqual([got.request.status, got.decisions.length], ['open', 0], 'still undecided after the suggestion');
  });

  test('asking for evidence keeps the request open; confirming needs an assessed classification', async () => {
    const hr = people.hr.client;
    const need = await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'needs_evidence', reason: 'SYNTHETIC: upload the certificate' });
    assert.equal(need.status, 201, JSON.stringify(need.body));
    assert.equal(need.body.data.decidedBy, people.hr.user.id);
    assert.equal((await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-4', effectiveFrom: '2026-08-01' })).status, 400, 'level-4 was not assessed');
    const noReason = await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-3', effectiveFrom: '2026-08-01' });
    assert.equal(noReason.status, 400, 'level-3 does not meet the criteria: a reason is required');
    assert.equal((await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'rejected' })).status, 400, 'a rejection needs a reason');
  });

  test('a person confirms one of the ambiguous candidates; the request closes; history is kept', async () => {
    const hr = people.hr.client;
    const c = await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-2', effectiveFrom: '2026-08-01', reason: 'Principal duty is operating the press.' });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const got = (await hr.get(`${O()}/classification-requests/${s.request.id}`)).body.data;
    assert.equal(got.request.status, 'confirmed');
    assert.deepEqual(got.decisions.map((d) => d.outcome), ['needs_evidence', 'confirmed']);
    assert.equal((await hr.post(`${O()}/classification-requests/${s.request.id}/decisions`, { outcome: 'rejected', reason: 'x' })).status, 409, 'closed');
    const snapshot = (await owner.query("SELECT snapshot FROM classification.decisions WHERE outcome = 'confirmed'")).rows[0].snapshot;
    assert.equal(snapshot.assessment.ambiguous, true, 'the decision keeps what the decider saw');
    const audit = (await owner.query('SELECT action FROM audit.events WHERE target_id = $1 ORDER BY occurred_at', [s.request.id])).rows.map((r) => r.action);
    // (The suggestion above went through the service directly; the API route audits it as classification.ai_suggestion.created.)
    assert.deepEqual(audit, ['classification.request.created', 'classification.request.needs_evidence', 'classification.request.confirmed']);
  });

  test('a request can be withdrawn while open; listing filters by employment and status', async () => {
    const r = (await people.hr.client.post(`${O()}/classification-requests`, { employmentId, instrumentId, asAt: '2026-08-01', facts: { duties: ['pack'] } })).body.data;
    assert.equal((await people.hr.client.post(`${O()}/classification-requests/${r.id}/withdraw`)).status, 200);
    assert.equal((await people.hr.client.post(`${O()}/classification-requests/${r.id}/withdraw`)).status, 409);
    const list = (await people.payroll.client.get(`${O()}/classification-requests?employmentId=${employmentId}&status=confirmed`)).body.data;
    assert.deepEqual(list.map((x) => x.id), [s.request.id]);
  });
});
