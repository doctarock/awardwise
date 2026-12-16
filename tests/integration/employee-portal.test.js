/**
 * Milestone 012 acceptance (ADR-0027): the core employee flows, driven over
 * HTTP as the employee portal drives them, and the exit criterion that an
 * employee cannot change their employer's records. All data is SYNTHETIC
 * (tests/fixtures/rules/synthetic-award.json, hand-verified in Milestone 006).
 *
 *   an employer invites → the person accepts → the employer verifies →
 *   the employer classifies and assesses → the employee sees their record,
 *   classification, entitlements and progression → the employer shares the
 *   pay check → the employee reads it and disputes it → the employer answers →
 *   the employee downloads their records.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '#platform/csv.js';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { hashSessionToken, newSessionToken } from '#identity/tokens.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const award = JSON.parse(await readFile(new URL('../fixtures/rules/synthetic-award.json', import.meta.url), 'utf8'));
const A = '/api/v1/admin';
const ME = '/api/v1/me';
let pool;
let owner;
let api;
let worker;
let storageDir;
let orgId;
let instrumentId;
const people = {};
const s = {};
const O = (id = orgId) => `/api/v1/organisations/${id}`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

const criteria = {
  duties: [{ code: 'make', description: 'SYNTHETIC: makes widgets', clauseKey: '15' }],
  qualifications: [{ code: 'cert-w', description: 'SYNTHETIC: widget certificate' }],
  criteria: [
    { classificationKey: 'level-1', clauseKey: '15', requirements: [{ id: 'makes', type: 'duties', anyOf: ['make'] }] },
    { classificationKey: 'level-2', clauseKey: '15', requirements: [{ id: 'makes', type: 'duties', anyOf: ['make'] }, { id: 'experience', type: 'experience', minMonths: 12 }] },
  ],
};
const progression = {
  paths: [{ id: 'l1-to-l2', from: 'level-1', to: 'level-2', clauseKey: '15', requirements: [
    { id: 'twelve-months', type: 'service_at_level', minMonths: 12, clauseKey: '15' },
    { id: 'certificate', type: 'qualification', anyOf: ['cert-w'], clauseKey: '15' }] }],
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
    const busy = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running') AND queue IN ('default', 'compliance', 'notify')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !busy && !undispatched) return;
  }
  throw new Error('the worker did not settle');
}

const notificationsOf = async (p) => (await p.client.get('/api/v1/notifications?limit=50')).body.data;

/** A fingerprint of everything the employer keeps, to show the employee changed none of it. */
async function employerRecords() {
  const tables = ['workforce.employee_records', 'workforce.employments', 'workforce.invitations', 'tenancy.workplaces', 'tenancy.memberships',
    'classification.requests', 'classification.decisions', 'compliance.assessments', 'compliance.findings', 'compliance.remediations',
    'compliance.assessment_releases', 'progression.reviews'];
  const out = {};
  for (const t of tables) out[t] = (await q(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x WHERE organisation_id = $1`, [orgId]))[0].h;
  return out;
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-employee-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'employee', queues: ['default', 'compliance', 'notify'], concurrency: 2 });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'hr', 'payroll', 'worker', 'stranger']) people[label] = await person(label);

  // The SYNTHETIC award with classification criteria and a progression path, published by four eyes.
  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-employee', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  const documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000992', title: 'SYNTHETIC Employee Widget Award', authority: 'Nobody', sourceId })).body.data.id;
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
  const rs = (await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC employee rules v1', effectiveFrom: '2026-07-01', definition: { ...award.definition, classification: criteria, progression } })).body.data;
  await ed.post(`${A}/rule-sets/${rs.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${rs.id}/publish`)).status, 200);
  await runWorker();

  // The employer: an organisation, staff, a workplace and the employee's record.
  const own = people.owner.client;
  orgId = (await own.post('/api/v1/organisations', { legalName: 'SYNTHETIC Employee Widgets Pty Ltd', tradingName: 'SYNTHETIC Widgets' })).body.data.id;
  for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer']]) assert.equal((await own.post(`${O()}/members`, { email: p.email, role })).status, 201);
  const wp = (await people.hr.client.post(`${O()}/workplaces`, { name: 'SYNTHETIC Factory', state: 'VIC' })).body.data;
  s.employee = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Worker', employeeNumber: 'E100', contactEmail: people.worker.email })).body.data;
  s.employment = (await people.hr.client.post(`${O()}/employees/${s.employee.id}/employments`, {
    employmentType: 'full_time', startDate: '2026-07-01', workplaceId: wp.id, positionTitle: 'SYNTHETIC Widget maker',
  })).body.data;
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('employee portal: core flows', () => {
  test('the portal is served under /my/ with the strict CSP, and no view writes markup from data', async () => {
    const page = await fetch(`${api.baseUrl}/my/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await page.text(), /src="\/my\/js\/main\.js"/);
    const files = ['main.js', 'views/home.js', 'views/employment.js', 'views/pay.js', 'views/records.js', 'views/requests.js', 'views/reports.js'];
    for (const f of files) {
      const r = await fetch(`${api.baseUrl}/my/js/${f}`);
      assert.equal(r.status, 200, f);
      const src = await r.text();
      assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, f);
    }
  });

  test('the person accepts an invitation; until the employer verifies, they see nothing of the employer', async () => {
    const inv = (await people.hr.client.post(`${O()}/employees/${s.employee.id}/invitations`, {})).body.data;
    // Mint the emailed token as the notify worker would (its delivery is tested in Milestone 007).
    const token = newSessionToken();
    await owner.query('UPDATE workforce.invitations SET token_hash = $2, sent_at = now() WHERE id = $1', [inv.id, hashSessionToken(token)]);
    const link = (await people.worker.client.post(`${ME}/invitations/accept`, { token })).body.data;
    assert.equal(link.status, 'claimed');
    s.linkId = link.id;
    const w = people.worker.client;
    assert.deepEqual((await w.get(`${ME}/employments`)).body.data, []);
    assert.equal((await w.get(`${ME}/employments/${s.employment.id}`)).status, 404);
    assert.deepEqual((await w.get(`${ME}/dashboard`)).body.data.links, { verified: 0, claimed: 1 });
    assert.equal((await people.hr.client.post(`${O()}/employment-links/${s.linkId}/verify`, {})).status, 200);
  });

  test('dashboard and employment: the verified employee sees their own record, unclassified so far', async () => {
    const w = people.worker.client;
    const d = (await w.get(`${ME}/dashboard?asAt=2026-08-10`)).body.data;
    assert.deepEqual(d.links, { verified: 1, claimed: 0 });
    assert.equal(d.employments.length, 1);
    assert.equal(d.employments[0].organisationName, 'SYNTHETIC Widgets');
    assert.equal(d.employments[0].workplace, 'SYNTHETIC Factory');
    assert.equal(d.unclassified, 1);
    const e = (await w.get(`${ME}/employments/${s.employment.id}?asAt=2026-08-10`)).body.data;
    assert.equal(e.status, 'current');
    assert.equal(e.employee.employeeNumber, 'E100');
    assert.equal(e.classification, null);
    const ent = (await w.get(`${ME}/employments/${s.employment.id}/entitlements?asAt=2026-08-10`)).body.data;
    assert.equal(ent.available, false);
    assert.match(ent.reason, /not confirmed a classification/);
    assert.equal((await w.get(`${ME}/employments/${s.employment.id}/progression?asAt=2026-08-10`)).status, 422);
  });

  test('classification: the employer asks for evidence, then confirms; the employee sees each decision and why', async () => {
    const hr = people.hr.client;
    const req = (await hr.post(`${O()}/classification-requests`, { employmentId: s.employment.id, instrumentId, asAt: '2026-07-01', facts: { duties: ['make'] } })).body.data;
    assert.equal((await hr.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'needs_evidence', reason: 'SYNTHETIC: please confirm your duties' })).status, 201);
    const d = (await people.worker.client.get(`${ME}/dashboard?asAt=2026-08-10`)).body.data;
    assert.deepEqual(d.classificationEvidenceRequested.map((x) => x.reason), ['SYNTHETIC: please confirm your duties']);
    assert.equal((await hr.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-07-01' })).status, 201);
    const e = (await people.worker.client.get(`${ME}/employments/${s.employment.id}?asAt=2026-08-10`)).body.data;
    assert.equal(e.classification.classificationKey, 'level-1');
    assert.equal(e.classification.classificationTitle, 'SYNTHETIC Level 1');
    assert.equal(e.classification.award.code, 'SYN000992');
    assert.deepEqual(e.classificationHistory.map((h) => h.outcome), ['confirmed', 'needs_evidence']);
    assert.ok(e.classificationHistory.every((h) => !('decidedBy' in h)), 'staff identities are not shown');
  });

  test('entitlements: rates, penalties and the rest come from the award data and cite clauses; nothing invented', async () => {
    const ent = (await people.worker.client.get(`${ME}/employments/${s.employment.id}/entitlements?asAt=2026-08-10`)).body.data;
    assert.equal(ent.available, true);
    assert.equal(ent.classification.key, 'level-1');
    assert.equal(ent.employmentType, 'full_time');
    const weekly = award.content.payComponents.find((pc) => pc.component_key === 'min:level-1');
    assert.deepEqual(ent.minimumRates.map((r) => [r.componentKey, r.basis, r.amount]), [['min:level-1', weekly.rate_basis, weekly.amount]]);
    // The ordinary hourly rate is derived as a calculation derives it (weekly ÷ 38, rounded as the rules say).
    assert.equal(ent.ordinaryHourlyRate.fromComponent, 'min:level-1');
    assert.equal(ent.ordinaryHourlyRate.hourlyRate, '25');
    assert.equal(ent.casualLoading, null, 'no casual loading for a full-time employee');
    assert.ok(ent.penalties.length > 0 && ent.penalties.every((p) => p.clauseKey && p.percentage));
    const known = new Set(award.content.payComponents.map((pc) => pc.component_key));
    for (const item of [...ent.penalties, ...ent.allowances, ...ent.overtime.flatMap((o) => o.tiers)]) assert.ok(known.has(item.componentKey), item.componentKey);
    const clauses = new Set(award.content.clauses.map((c) => c.clause_key));
    for (const item of [...ent.minimumRates, ...ent.penalties, ...ent.allowances, ...ent.overtime]) assert.ok(clauses.has(item.clauseKey), item.clauseKey);
    assert.deepEqual(ent.gaps, []);
  });

  test('progression: eligibility for the employee\'s own employment, without reviewer identities', async () => {
    const p = (await people.worker.client.get(`${ME}/employments/${s.employment.id}/progression?asAt=2026-08-10`)).body.data;
    const path = p.paths.find((x) => x.pathId === 'l1-to-l2');
    assert.ok(path, JSON.stringify(p));
    assert.equal(path.status, 'unknown', 'the certificate is not yet known');
    assert.equal(path.requirements.find((r) => r.id === 'twelve-months').dueDate, '2027-07-01');
    assert.ok(p.reviews.every((r) => !('reviewedBy' in r)));
  });

  test('pay checks: nothing is visible until the employer shares it; then the employee is told and can read it', async () => {
    const pay = people.payroll.client;
    const r = await pay.post(`${O()}/employments/${s.employment.id}/assessments`, {
      periodStart: '2026-08-03', periodEnd: '2026-08-09', shifts: [weekdayShift], publicHolidays: [],
      payItems: [{ category: 'ordinary', amount: '190.00' }, { category: 'overtime', amount: '10.00' }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.assessment = r.body.data;
    assert.equal(s.assessment.sharedWithEmployee, null);
    const w = people.worker.client;
    assert.deepEqual((await w.get(`${ME}/assessments`)).body.data, []);
    assert.equal((await w.get(`${ME}/assessments/${s.assessment.id}`)).status, 404, 'not shared yet');

    assert.equal((await people.worker.client.post(`${O()}/assessments/${s.assessment.id}/share`, {})).status, 404, 'the employee cannot share it');
    const shared = await pay.post(`${O()}/assessments/${s.assessment.id}/share`, {});
    assert.equal(shared.status, 201);
    assert.equal(shared.body.data.sharedWithEmployee.carried, false);
    assert.equal((await pay.post(`${O()}/assessments/${s.assessment.id}/share`, {})).status, 200, 'sharing again changes nothing');
    await runWorker();
    assert.ok((await notificationsOf(people.worker)).some((n) => n.title === 'SYNTHETIC Widgets shared a pay check with you' && n.link === `/my/#/pay/${s.assessment.id}`));

    const list = (await w.get(`${ME}/assessments`)).body.data;
    assert.deepEqual(list.map((a) => [a.id, a.overall, a.difference]), [[s.assessment.id, 'confirmed_discrepancy', '-5.00']]);
    const full = (await w.get(`${ME}/assessments/${s.assessment.id}`)).body.data;
    assert.equal(full.shifts.length, 1);
    assert.equal(full.payItems.length, 2);
    assert.ok(full.calculation.lines.length > 0);
    assert.ok(full.findings.some((f) => f.category === 'confirmed_discrepancy'));
    assert.ok(!JSON.stringify(full).includes('createdBy'), 'no staff identities');
  });

  test('a reassessment of a shared pay check is shared too, and the employee is told', async () => {
    const pay = people.payroll.client;
    const re = (await pay.post(`${O()}/assessments/${s.assessment.id}/reassess`, {})).body.data;
    assert.equal(re.sharedWithEmployee.carried, true);
    await runWorker();
    const list = (await people.worker.client.get(`${ME}/assessments`)).body.data;
    assert.deepEqual(list.map((a) => a.status).sort(), ['current', 'superseded']);
    assert.equal((await people.worker.client.get(`${ME}/assessments?status=current`)).body.data[0].id, re.id);
    assert.equal((await notificationsOf(people.worker)).filter((n) => n.title === 'SYNTHETIC Widgets shared a pay check with you').length, 2);
    s.current = re;
  });

  test('remediation: the employee sees how a finding is being put right, not the employer\'s notes', async () => {
    const finding = s.current.findings.find((f) => f.category === 'confirmed_discrepancy');
    await people.payroll.client.post(`${O()}/findings/${finding.id}/remediation`, { amount: '5.00', note: 'SYNTHETIC: internal note' });
    const full = (await people.worker.client.get(`${ME}/assessments/${s.current.id}`)).body.data;
    const f = full.findings.find((x) => x.id === finding.id);
    assert.deepEqual(f.remediation, { status: 'open', amount: '5.00', closedAt: null });
    assert.ok(!JSON.stringify(full).includes('internal note'));
  });

  test('disputes: raised over the verified link, answered by the employer, seen by the employee', async () => {
    const w = people.worker.client;
    assert.equal((await w.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'pay', statement: ' ' })).status, 400);
    assert.equal((await w.post(`${ME}/employment-links/${s.linkId}/disputes`, {
      subject: 'pay', employmentId: s.employment.id, assessmentId: s.assessment.id, statement: 'SYNTHETIC',
    })).status, 201, 'a superseded shared pay check can still be disputed');
    const d = await w.post(`${ME}/employment-links/${s.linkId}/disputes`, {
      subject: 'pay', employmentId: s.employment.id, assessmentId: s.current.id, periodStart: '2026-08-03', periodEnd: '2026-08-09',
      statement: 'SYNTHETIC: my evening hours on 5 August are missing',
    });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    s.dispute = d.body.data;
    assert.equal(s.dispute.status, 'open');
    // Withdrawing the first one.
    const mine = (await w.get(`${ME}/disputes`)).body.data;
    const first = mine.find((x) => x.id !== s.dispute.id);
    assert.equal((await w.post(`${ME}/disputes/${first.id}/withdraw`, {})).body.data.status, 'withdrawn');
    assert.equal((await w.post(`${ME}/disputes/${first.id}/withdraw`, {})).status, 409);

    await runWorker();
    assert.ok((await notificationsOf(people.hr)).some((n) => n.title === 'Synthetic worker raised a dispute about their employment'));
    assert.equal((await people.hr.client.get(`${O()}/dashboard`)).body.data.workforce.openDisputes, 1, 'the employer dashboard counts it');
    const list = (await people.hr.client.get(`${O()}/disputes?status=open`)).body.data;
    assert.deepEqual(list.map((x) => x.id), [s.dispute.id]);
    assert.equal(list[0].employee.employeeNumber, 'E100');
    assert.equal((await people.payroll.client.post(`${O()}/disputes/${s.dispute.id}/resolve`, { outcome: 'agreed', response: 'x' })).status, 403, 'payroll cannot answer');
    assert.equal((await people.hr.client.post(`${O()}/disputes/${s.dispute.id}/resolve`, { outcome: 'agreed', response: ' ' })).status, 400);
    const done = await people.hr.client.post(`${O()}/disputes/${s.dispute.id}/resolve`, { outcome: 'partly_agreed', response: 'SYNTHETIC: we will pay the missing hour' });
    assert.equal(done.status, 200);
    assert.equal((await people.hr.client.post(`${O()}/disputes/${s.dispute.id}/resolve`, { outcome: 'agreed', response: 'again' })).status, 409);
    await runWorker();
    const n = (await notificationsOf(people.worker)).find((x) => x.title === 'SYNTHETIC Widgets partly agreed with your dispute');
    assert.ok(n);
    assert.equal(n.link, '/my/#/requests');
    const seen = (await w.get(`${ME}/disputes`)).body.data.find((x) => x.id === s.dispute.id);
    assert.deepEqual([seen.status, seen.outcome, seen.response], ['resolved', 'partly_agreed', 'SYNTHETIC: we will pay the missing hour']);
    assert.ok(!('resolvedBy' in seen));
  });

  test('a dispute must be about the person\'s own employment, and a pay check shared with them', async () => {
    const w = people.worker.client;
    const unshared = (await people.payroll.client.post(`${O()}/employments/${s.employment.id}/assessments`, {
      periodStart: '2026-08-10', periodEnd: '2026-08-16', shifts: [], publicHolidays: [], payItems: [{ category: 'ordinary', amount: '1.00' }],
    })).body.data;
    const r = await w.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'pay', employmentId: s.employment.id, assessmentId: unshared.id, statement: 'SYNTHETIC' });
    assert.equal(r.status, 400);
    assert.equal((await w.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'other', employmentId: randomUUID(), statement: 'SYNTHETIC' })).status, 400);
    assert.equal((await people.stranger.client.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'other', statement: 'SYNTHETIC' })).status, 404);
  });

  test('reports: the employee downloads their records, employments and pay checks; each download is audited', async () => {
    const w = people.worker.client;
    const get = (p) => fetch(`${api.baseUrl}${ME}/reports/${p}`, { headers: { cookie: w.cookie } });
    const json = await get('my-records.json');
    assert.equal(json.status, 200);
    assert.match(json.headers.get('content-disposition'), /attachment; filename="awardwise-my-records-\d{4}-\d{2}-\d{2}\.json"/);
    assert.equal(json.headers.get('cache-control'), 'no-store');
    const records = await json.json();
    assert.equal(records.format, 'awardwise.my-records/1');
    assert.equal(records.account.email, people.worker.email);
    assert.equal(records.employers[0].organisationName, 'SYNTHETIC Widgets');
    assert.equal(records.employers[0].employments[0].classification.classificationKey, 'level-1');
    assert.equal(records.employers[0].sharedPayChecks.length, 2);
    assert.equal(records.disputes.length, 2);

    const emp = parseCsv(await (await get('employments.csv')).text());
    assert.deepEqual(emp[0].slice(0, 3), ['employer', 'employee_number', 'position_title']);
    assert.deepEqual([emp[1][0], emp[1][1], emp[1][8], emp[1][9]], ['SYNTHETIC Widgets', 'E100', 'SYN000992', 'SYNTHETIC Level 1']);
    const checks = parseCsv(await (await get('pay-checks.csv')).text());
    assert.equal(checks.length, 3);
    const audited = await q("SELECT details->>'report' AS report FROM audit.events WHERE action = 'report.exported' AND actor_user_id = $1 ORDER BY occurred_at", [people.worker.user.id]);
    assert.deepEqual(audited.map((a) => a.report), ['my-records', 'my-employments', 'my-pay-checks']);
    assert.equal((await fetch(`${api.baseUrl}${ME}/reports/my-records.json`)).status, 401, 'signed out');
  });

  test('another person sees none of it', async () => {
    const x = people.stranger.client;
    assert.deepEqual((await x.get(`${ME}/employments`)).body.data, []);
    assert.deepEqual((await x.get(`${ME}/assessments`)).body.data, []);
    assert.deepEqual((await x.get(`${ME}/disputes`)).body.data, []);
    for (const p of [`${ME}/employments/${s.employment.id}`, `${ME}/employments/${s.employment.id}/entitlements`, `${ME}/employments/${s.employment.id}/progression`, `${ME}/assessments/${s.current.id}`]) {
      assert.equal((await x.get(p)).status, 404, p);
    }
  });

  test('ending the link ends the employee\'s view of the employer\'s records; their own disputes remain theirs', async () => {
    const w = people.worker.client;
    assert.equal((await w.post(`${ME}/employment-links/${s.linkId}/leave`, {})).status, 200);
    assert.deepEqual((await w.get(`${ME}/employments`)).body.data, []);
    assert.deepEqual((await w.get(`${ME}/assessments`)).body.data, []);
    assert.equal((await w.get(`${ME}/assessments/${s.current.id}`)).status, 404);
    assert.equal((await w.get(`${ME}/disputes`)).body.data.length, 2);
    assert.equal((await w.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'other', statement: 'SYNTHETIC' })).status, 409);
  });
});

describe('exit criterion: an employee cannot change their employer\'s records', () => {
  test('every employer write route refuses the employee (they are not a member), and nothing changes', async () => {
    // A fresh verified employee, so the check runs while the employee can see the records.
    const p = await person('second-worker');
    const emp = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Second', contactEmail: p.email })).body.data;
    const employment = (await people.hr.client.post(`${O()}/employees/${emp.id}/employments`, { employmentType: 'casual', startDate: '2026-07-01' })).body.data;
    const inv = (await people.hr.client.post(`${O()}/employees/${emp.id}/invitations`, {})).body.data;
    const token = newSessionToken();
    await owner.query('UPDATE workforce.invitations SET token_hash = $2, sent_at = now() WHERE id = $1', [inv.id, hashSessionToken(token)]);
    const link = (await p.client.post(`${ME}/invitations/accept`, { token })).body.data;
    await people.hr.client.post(`${O()}/employment-links/${link.id}/verify`, {});
    assert.equal((await p.client.get(`${ME}/employments/${employment.id}`)).status, 200, 'the employee can see the record');

    const ids = {
      orgId, employeeId: emp.id, employmentId: employment.id, linkId: link.id, invitationId: inv.id, assessmentId: s.current.id,
      findingId: s.current.findings[0].id, remediationId: randomUUID(), requestId: randomUUID(), disputeId: s.dispute.id,
      memberId: randomUUID(), workplaceId: randomUUID(), shareId: randomUUID(), caseId: randomUUID(), runId: randomUUID(),
    };
    const before = await employerRecords();
    const writes = api.app.router.routes.filter((r) => r.options.auth === 'organisation' && r.method !== 'GET');
    assert.ok(writes.length > 25, `${writes.length} employer write routes`);
    for (const r of writes) {
      const url = r.pattern.replace(/:([A-Za-z]+)/g, (_, k) => ids[k] ?? randomUUID());
      const res = await p.client.request(r.method, url, {});
      assert.equal(res.status, 404, `${r.method} ${r.pattern} → ${res.status}`);
    }
    // And the read routes: the employee reads only through /me.
    for (const r of api.app.router.routes.filter((x) => x.options.auth === 'organisation' && x.method === 'GET')) {
      const url = r.pattern.replace(/:([A-Za-z]+)/g, (_, k) => ids[k] ?? randomUUID());
      assert.equal((await p.client.get(url)).status, 404, `GET ${r.pattern}`);
    }
    assert.deepEqual(await employerRecords(), before, 'the employer\'s records are unchanged');
  });

  test('at the database, the employee\'s own context cannot write any employer table', async () => {
    const { withTransaction } = await import('#platform/db.js');
    const personId = (await q("SELECT user_id FROM workforce.employment_links WHERE organisation_id = $1 AND status = 'verified' LIMIT 1", [orgId]))[0].user_id;
    const as = (sql, params) => withTransaction(pool, (c) => c.query(sql, params), { settings: { 'app.user_id': personId } });
    const attempts = [
      ["UPDATE workforce.employee_records SET family_name = 'Changed' WHERE organisation_id = $1", [orgId]],
      ["UPDATE workforce.employments SET employment_type = 'full_time' WHERE organisation_id = $1", [orgId]],
      ["INSERT INTO workforce.employments (organisation_id, employee_record_id, employment_type, start_date) SELECT organisation_id, id, 'casual', '2026-01-01' FROM workforce.employee_records WHERE organisation_id = $1", [orgId]],
      ["DELETE FROM workforce.employments WHERE organisation_id = $1", [orgId]],
      ["INSERT INTO classification.decisions (organisation_id, request_id, outcome, reason) SELECT organisation_id, id, 'rejected', 'x' FROM classification.requests WHERE organisation_id = $1", [orgId]],
      ["UPDATE compliance.remediations SET status = 'resolved', resolution_note = 'x' WHERE organisation_id = $1", [orgId]],
      ["INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id) SELECT organisation_id, id, employment_id FROM compliance.assessments WHERE organisation_id = $1", [orgId]],
      ["INSERT INTO progression.reviews (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome) SELECT organisation_id, employment_id, rule_set_id, 'l1-to-l2', 'certificate', 'accepted' FROM compliance.assessments WHERE organisation_id = $1 AND rule_set_id IS NOT NULL", [orgId]],
      ["UPDATE workforce.disputes SET status = 'resolved', outcome = 'agreed', response = 'self' WHERE organisation_id = $1 AND status = 'open'", [orgId]],
    ];
    const before = await employerRecords();
    for (const [sql, params] of attempts) {
      const outcome = await as(sql, params).then((r) => r.rowCount, (e) => e.code);
      assert.ok(outcome === 0 || ['42501', '23514', '55000'].includes(outcome), `${sql} → ${outcome}`);
    }
    assert.deepEqual(await employerRecords(), before);
  });
});
