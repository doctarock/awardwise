/**
 * Compliance (Milestone 009) end to end: assessments with input snapshots and
 * pinned rules, the findings, remediation, reproducibility, and reassessment
 * when a new rule set covers an assessed period. All data is SYNTHETIC
 * (tests/fixtures/rules/synthetic-award.json, hand-verified in Milestone 006).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { WORDING_FORBIDDEN } from '#compliance/reconcile.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const award = JSON.parse(await readFile(new URL('../fixtures/rules/synthetic-award.json', import.meta.url), 'utf8'));
const A = '/api/v1/admin';
let pool;
let owner;
let api;
let worker;
let storageDir;
let orgId;
let employmentId;
let instrumentId;
const people = {};
const O = () => `/api/v1/organisations/${orgId}`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

// The SYNTHETIC criteria: level-1 for anyone who makes widgets; level-2 needs 12 months as well.
const criteria = {
  duties: [{ code: 'make', description: 'SYNTHETIC: makes widgets', clauseKey: '15' }],
  qualifications: [],
  criteria: [
    { classificationKey: 'level-1', clauseKey: '15', requirements: [{ id: 'makes', type: 'duties', anyOf: ['make'] }] },
    { classificationKey: 'level-2', clauseKey: '15', requirements: [{ id: 'makes', type: 'duties', anyOf: ['make'] }, { id: 'experience', type: 'experience', minMonths: 12 }] },
  ],
};
const weekdayShift = { id: 's1', start: '2026-08-05T09:00', end: '2026-08-05T17:30', breaks: [{ start: '2026-08-05T12:00', end: '2026-08-05T12:30' }] };

async function person(label, staffRole) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  if (staffRole) await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, staffRole]);
  return { client, user, email };
}

async function runWorker() {
  for (let i = 0; i < 30; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await worker.tick();
    await worker.drain();
    const busy = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running') AND queue IN ('default', 'compliance')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !busy && !undispatched) return;
  }
  throw new Error('the worker did not settle');
}

async function publishRuleSet(label, effectiveFrom, definition) {
  const rs = (await people.editor.client.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: label, effectiveFrom, definition })).body.data;
  await people.editor.client.post(`${A}/rule-sets/${rs.id}/submit`);
  const pub = await people.publisher.client.post(`${A}/rule-sets/${rs.id}/publish`);
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  return rs.id;
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-compliance-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'compliance', queues: ['default', 'compliance'], concurrency: 2 });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'payroll', 'auditor', 'other-owner']) people[label] = await person(label);

  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-compliance', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  const documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000990', title: 'SYNTHETIC Widget Award', authority: 'Nobody', sourceId })).body.data.id;
  const v = (await ed.post(`${A}/instruments/${instrumentId}/versions`, { versionLabel: award.version.label, title: 'SYNTHETIC', effectiveFrom: '2026-07-01', sourceDocumentId: documentId })).body.data;
  const { clauses, classifications, payComponents } = award.content;
  assert.equal((await ed.request('PUT', `${A}/versions/${v.id}/content`, {
    clauses: clauses.map((c) => ({ key: c.clause_key, heading: c.heading, textStatus: 'not_captured' })),
    classifications: classifications.map((c) => ({ key: c.classification_key, title: c.title, clauseKey: '15' })),
    payComponents: payComponents.map((pc) => ({
      key: pc.component_key, kind: pc.kind, name: `SYNTHETIC ${pc.component_key}`, classificationKey: pc.classification_key ?? undefined, rateBasis: pc.rate_basis,
      amount: pc.amount ?? undefined, percentage: pc.percentage ?? undefined, effectiveFrom: pc.effective_from ?? undefined, clauseKey: pc.clause_key, conditionsText: pc.conditions_text ?? undefined,
    })),
  })).status, 200);
  await ed.post(`${A}/versions/${v.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/versions/${v.id}/publish`)).status, 200);
  await publishRuleSet('SYNTHETIC rules v1', '2026-07-01', { ...award.definition, classification: criteria });
  await runWorker();

  orgId = (await people.owner.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Widgets Pty Ltd' })).body.data.id;
  for (const [p, role] of [[people.payroll, 'payroll_officer'], [people.auditor, 'auditor']]) {
    assert.equal((await people.owner.client.post(`${O()}/members`, { email: p.email, role })).status, 201);
  }
  const own = people.owner.client;
  const employeeId = (await own.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Worker' })).body.data.id;
  employmentId = (await own.post(`${O()}/employees/${employeeId}/employments`, { employmentType: 'full_time', startDate: '2026-01-01' })).body.data.id;
  const req = (await own.post(`${O()}/classification-requests`, { employmentId, instrumentId, asAt: '2026-07-01', facts: { duties: ['make'] } })).body.data;
  assert.equal((await own.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-07-01' })).status, 201);
  await runWorker();
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

const assess = (client, body) => client.post(`${O()}/employments/${employmentId}/assessments`, { periodStart: '2026-08-03', periodEnd: '2026-08-09', publicHolidays: [], ...body });
const forbidden = (findings) => {
  for (const f of findings) {
    for (const re of [...WORDING_FORBIDDEN.all, ...(WORDING_FORBIDDEN[f.category] ?? [])]) assert.doesNotMatch(`${f.title} ${f.detail}`, re, f.code);
  }
};

describe('assessments, remediation and reassessment', () => {
  const s = {};

  test('an assessment snapshots its input, pins the rules, and finds the hand-checked shortfall', async () => {
    const r = await assess(people.payroll.client, { shifts: [weekdayShift], payItems: [{ category: 'ordinary', amount: '190.00' }, { category: 'overtime', amount: '10.00' }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.first = r.body.data;
    assert.deepEqual([s.first.overall, s.first.expectedTotal, s.first.paidTotal, s.first.difference], ['confirmed_discrepancy', '205.00', '200.00', '-5.00']);
    assert.deepEqual(s.first.findings.map((f) => [f.category, f.amount]), [['confirmed_discrepancy', '5.00']]);
    const pinned = (await q("SELECT id FROM kb.rule_sets WHERE status = 'published'"))[0].id;
    assert.equal(s.first.pins.ruleSetId, pinned);
    assert.ok(s.first.pins.versionId && s.first.pins.decisionId);
    const full = (await people.auditor.client.get(`${O()}/assessments/${s.first.id}?full=true`)).body.data;
    assert.equal(full.input.classification.key, 'level-1');
    assert.equal(full.input.classification.outcome, 'meets');
    assert.deepEqual(full.result.calculation.lines.map((l) => [l.type, l.amount]), [['ordinary', '190.00'], ['overtime', '15.00']]);
    forbidden(s.first.findings);
  });

  test('the same input under the same rules gives byte-identical results', async () => {
    const again = (await assess(people.payroll.client, { shifts: [weekdayShift], payItems: [{ category: 'ordinary', amount: '190.00' }, { category: 'overtime', amount: '10.00' }] })).body.data;
    assert.equal(again.audit.inputSha256, s.first.audit.inputSha256);
    assert.equal(again.audit.resultSha256, s.first.audit.resultSha256);
    s.duplicate = again;
  });

  test('missing information is reported, not guessed', async () => {
    const before = (await assess(people.payroll.client, { periodStart: '2026-06-01', periodEnd: '2026-06-07', shifts: [], payItems: [] })).body.data;
    assert.equal(before.overall, 'missing_information');
    assert.deepEqual(before.findings.map((f) => f.code), ['missing_classification', 'missing_shifts', 'missing_pay']);
    assert.equal(before.expectedTotal, null);
    const outside = await assess(people.payroll.client, { shifts: [{ ...weekdayShift, start: '2026-09-01T09:00', end: '2026-09-01T10:00', breaks: [] }], payItems: [] });
    assert.equal(outside.status, 400, 'shifts must fall within the period');
  });

  test('remediation: opened for a discrepancy only, moved through its states, closed with a note, audited', async () => {
    const finding = s.first.findings[0];
    const pay = people.payroll.client;
    assert.equal((await people.auditor.client.post(`${O()}/findings/${finding.id}/remediation`, {})).status, 403);
    const opened = await pay.post(`${O()}/findings/${finding.id}/remediation`, { note: 'SYNTHETIC: back-pay in next run' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.deepEqual([opened.body.data.status, opened.body.data.amount], ['open', '5.00']);
    assert.equal((await pay.post(`${O()}/findings/${finding.id}/remediation`, {})).status, 409, 'one remediation per finding');
    const r = opened.body.data.id;
    assert.equal((await pay.post(`${O()}/remediations/${r}/start`, {})).body.data.status, 'in_progress');
    assert.equal((await pay.post(`${O()}/remediations/${r}/resolve`, {})).status, 400, 'resolving needs a note');
    const resolved = (await pay.post(`${O()}/remediations/${r}/resolve`, { note: 'SYNTHETIC: paid $5.00 on 2026-08-20' })).body.data;
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.closedBy, people.payroll.user.id);
    assert.equal((await pay.post(`${O()}/remediations/${r}/dismiss`, { note: 'x' })).status, 409, 'closed is final');
    const history = await q("SELECT count(*)::int AS n FROM audit.row_changes WHERE table_name = 'compliance.remediations' AND row_id = $1", [r]);
    assert.ok(history[0].n >= 3, 'every change to the remediation is in row history');
    const ok = (await assess(pay, { shifts: [weekdayShift], payItems: [{ category: 'ordinary', amount: '190.00' }, { category: 'overtime', amount: '15.00' }] })).body.data;
    assert.equal((await pay.post(`${O()}/findings/${ok.findings[0].id}/remediation`, {})).status, 409, 'no remediation for "no discrepancy"');
  });

  test('publishing a rule set that covers the period reassesses it: same input, new rules, the change recorded', async () => {
    const definition = structuredClone({ ...award.definition, classification: criteria });
    definition.overtime[0].afterDailyHours = '8';
    const v2 = await publishRuleSet('SYNTHETIC rules v2', '2026-08-01', definition);
    await runWorker();
    const old = (await people.auditor.client.get(`${O()}/assessments/${s.first.id}`)).body.data;
    assert.equal(old.status, 'superseded');
    const now = (await people.auditor.client.get(`${O()}/assessments/${old.supersededById}?full=true`)).body.data;
    assert.equal(now.trigger, 'rule_change');
    assert.equal(now.createdBy, null, 'made by the system actor');
    assert.equal(now.pins.ruleSetId, v2);
    assert.equal(now.audit.inputSha256, old.audit.inputSha256, 'the same input');
    assert.equal(now.expectedTotal, '200.00', '8 h, all ordinary under the new rules');
    assert.deepEqual(now.findings.map((f) => f.category), ['no_discrepancy', 'unresolved_interpretation']);
    assert.deepEqual([now.changes.previousOverall, now.overall, now.changes.changed], ['confirmed_discrepancy', 'unresolved_interpretation', true]);
    forbidden(now.findings);
    // Every current assessment of the period was reassessed (the duplicate too).
    assert.equal((await people.auditor.client.get(`${O()}/assessments/${s.duplicate.id}`)).body.data.status, 'superseded');
    s.current = now;
  });

  test('a manual reassessment under unchanged rules supersedes with "no change"; superseded ones cannot be reassessed', async () => {
    const r = await people.payroll.client.post(`${O()}/assessments/${s.current.id}/reassess`);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.changes.changed, false);
    assert.equal(r.body.data.trigger, 'manual_reassessment');
    assert.equal((await people.payroll.client.post(`${O()}/assessments/${s.current.id}/reassess`)).status, 409);
  });

  test('other organisations see nothing', async () => {
    assert.equal((await people['other-owner'].client.get(`${O()}/assessments`)).status, 404);
    const list = (await people.auditor.client.get(`${O()}/assessments?status=current`)).body.data;
    assert.ok(list.length >= 1 && list.every((a) => a.status === 'current'));
  });
});
