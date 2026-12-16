/**
 * Milestone 011 acceptance (ADR-0026): the core employer flows, driven over
 * HTTP exactly as the employer portal drives them. All data is SYNTHETIC
 * (tests/fixtures/rules/synthetic-award.json, hand-verified in Milestone 006).
 *
 *   set up an organisation, roles and a workplace → import employees from CSV
 *   → see the workforce and the dashboard → classify (criteria → request →
 *   decision) → assess a pay period → open and close remediation → download
 *   reports → and stay inside the organisation's own data.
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
let otherOrgId;
let instrumentId;
const people = {};
const O = (id = orgId) => `/api/v1/organisations/${id}`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

const criteria = {
  duties: [{ code: 'make', description: 'SYNTHETIC: makes widgets', clauseKey: '15' }, { code: 'lead', description: 'SYNTHETIC: leads a team', clauseKey: '15' }],
  qualifications: [{ code: 'cert-w', description: 'SYNTHETIC: widget certificate' }],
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

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-portal-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'portal', queues: ['default', 'compliance'], concurrency: 2 });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'hr', 'payroll', 'auditor', 'other-owner']) people[label] = await person(label);

  // The SYNTHETIC award, published by four eyes, with classification criteria in its rule set.
  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-portal', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  const documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000991', title: 'SYNTHETIC Portal Widget Award', authority: 'Nobody', sourceId })).body.data.id;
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
  const rs = (await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC portal rules v1', effectiveFrom: '2026-07-01', definition: { ...award.definition, classification: criteria } })).body.data;
  await ed.post(`${A}/rule-sets/${rs.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${rs.id}/publish`)).status, 200);
  await runWorker();
  otherOrgId = (await people['other-owner'].client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Other Pty Ltd' })).body.data.id;
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('employer portal: core flows', () => {
  const s = {};

  test('the portal is served under /portal/ with the strict CSP', async () => {
    const page = await fetch(`${api.baseUrl}/portal/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await page.text(), /src="\/portal\/js\/main\.js"/);
    for (const asset of ['js/main.js', 'js/ui.js', 'js/views/dashboard.js', 'js/views/workforce.js', 'js/views/classification.js', 'js/views/compliance.js', 'js/views/people.js', 'js/views/reports.js', 'js/views/organisation.js', 'portal.css']) {
      const r = await fetch(`${api.baseUrl}/portal/${asset}`);
      assert.equal(r.status, 200, asset);
      await r.arrayBuffer();
    }
    // No view renders data with innerHTML (strict CSP and no markup injection).
    for (const f of ['main.js', 'ui.js', 'views/workforce.js', 'views/classification.js', 'views/compliance.js', 'views/people.js', 'views/organisation.js', 'views/dashboard.js', 'views/reports.js']) {
      const src = await readFile(new URL(`../../apps/portal/public/js/${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, f);
    }
  });

  test('an owner creates the organisation and sees what their role may do', async () => {
    const own = people.owner.client;
    const r = await own.post('/api/v1/organisations', { legalName: 'SYNTHETIC Portal Widgets Pty Ltd', tradingName: 'SYNTHETIC Widgets' });
    assert.equal(r.status, 201);
    orgId = r.body.data.id;
    const org = (await own.get(O())).body.data;
    assert.equal(org.myRole, 'owner');
    assert.ok(org.myPermissions.includes('members.manage') && org.myPermissions.includes('compliance.manage'));
    for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer'], [people.auditor, 'auditor']]) {
      assert.equal((await own.post(`${O()}/members`, { email: p.email, role })).status, 201);
    }
    const payroll = (await people.payroll.client.get(O())).body.data;
    assert.equal(payroll.myRole, 'payroll_officer');
    assert.ok(!payroll.myPermissions.includes('employees.manage') && !payroll.myPermissions.includes('members.read'));
    assert.equal((await people.payroll.client.get(`${O()}/members`)).status, 403);
    s.workplace = (await people.hr.client.post(`${O()}/workplaces`, { name: 'SYNTHETIC Head Office', state: 'VIC' })).body.data;
  });

  test('a new organisation has an empty dashboard', async () => {
    const d = (await people.owner.client.get(`${O()}/dashboard`)).body.data;
    assert.deepEqual(d.workforce, { activeEmployees: 0, currentEmployments: 0, claimsToDecide: 0, connectedAccounts: 0, openChangeRequests: 0, openDisputes: 0, pendingInvitations: 0 });
    assert.deepEqual(d.classification, { openRequests: 0, currentEmploymentsWithoutClassification: 0 });
    assert.equal(d.compliance.currentAssessments, 0);
    assert.deepEqual(d.remediation.open, { count: 0, amount: '0.00' });
  });

  const header = 'employeeNumber,givenName,familyName,contactEmail,positionTitle,employmentType,startDate,workplace';
  const good = [header,
    'W1,Synthetic,Maker,maker@example.test,Widget maker,full_time,2026-01-01,SYNTHETIC head office',
    'W2,Synthetic,Casual,,Widget packer,casual,2026-03-01,',
    'W3,"=HYPERLINK(""http://x"")",Formula,,,,,',
  ].join('\n');

  test('import: a check shows every problem; a bad file imports nothing; a good file imports all', async () => {
    const hr = people.hr.client;
    const bad = `${header}\nW1,Synthetic,Maker,,,full_time,2026-01-01,\nW1,Dup,Number,,,weekly,2026-01-01,Nowhere`;
    const check = await hr.post(`${O()}/employees/import`, { csv: bad, dryRun: true });
    assert.equal(check.status, 200);
    assert.equal(check.body.data.valid, false);
    assert.deepEqual(check.body.data.problems.map((p) => `${p.line} ${p.field}`).sort(), ['3 employeeNumber', '3 employmentType', '3 workplace'].sort());

    const refused = await hr.post(`${O()}/employees/import`, { csv: bad });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /nothing was imported/);
    assert.equal((await q('SELECT count(*)::int AS n FROM workforce.employee_records WHERE organisation_id = $1', [orgId]))[0].n, 0);

    const dry = (await hr.post(`${O()}/employees/import`, { csv: good, dryRun: true })).body.data;
    assert.deepEqual([dry.valid, dry.employees, dry.employments], [true, 3, 2]);
    assert.equal((await q('SELECT count(*)::int AS n FROM workforce.employee_records WHERE organisation_id = $1', [orgId]))[0].n, 0, 'a check writes nothing');

    const done = await hr.post(`${O()}/employees/import`, { csv: good });
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual([done.body.data.employees, done.body.data.employments, done.body.data.employeeIds.length], [3, 2, 3]);
    const audit = await q("SELECT details FROM audit.events WHERE organisation_id = $1 AND action = 'employees.imported'", [orgId]);
    assert.deepEqual(audit.map((a) => a.details), [{ employees: 3, employments: 2 }]);

    // Importing the same numbers again is refused as duplicates of existing records.
    const again = (await hr.post(`${O()}/employees/import`, { csv: good, dryRun: true })).body.data;
    assert.deepEqual(again.problems.filter((p) => p.field === 'employeeNumber').map((p) => p.line), [2, 3, 4]);
  });

  test('only a role that manages employees may import', async () => {
    assert.equal((await people.payroll.client.post(`${O()}/employees/import`, { csv: good, dryRun: true })).status, 403);
    assert.equal((await people.auditor.client.post(`${O()}/employees/import`, { csv: good, dryRun: true })).status, 403);
  });

  test('the workforce overview lists employments, filters, and finds employees without one', async () => {
    const own = people.owner.client;
    const current = (await own.get(`${O()}/employments`)).body.data;
    assert.deepEqual(current.map((e) => e.employee.employeeNumber), ['W2', 'W1']);
    const maker = current.find((e) => e.employee.employeeNumber === 'W1');
    assert.equal(maker.workplaceName, 'SYNTHETIC Head Office');
    assert.equal(maker.classification, null);
    assert.equal(maker.latestAssessment, null);
    s.employmentId = maker.id;
    s.employeeId = maker.employee.id;
    assert.deepEqual((await own.get(`${O()}/employments?q=pack`)).body.data.map((e) => e.employee.employeeNumber), ['W2']);
    assert.deepEqual((await own.get(`${O()}/employments?q=%25`)).body.data, [], 'a % in the search is literal');
    assert.deepEqual((await own.get(`${O()}/employments?status=none`)).body.data.map((e) => [e.id, e.employee.employeeNumber]), [[null, 'W3']]);
    assert.deepEqual((await own.get(`${O()}/employments?status=ended`)).body.data, []);
    assert.equal((await own.get(`${O()}/employments?status=sometimes`)).status, 400);
    const d = (await own.get(`${O()}/dashboard`)).body.data;
    assert.deepEqual([d.workforce.activeEmployees, d.workforce.currentEmployments, d.classification.currentEmploymentsWithoutClassification], [3, 2, 2]);
  });

  test('classification: the catalogues, a request with candidates, and a decision by a person', async () => {
    const hr = people.hr.client;
    const c = (await hr.get(`${O()}/classification/criteria?instrumentId=${instrumentId}&asAt=2026-07-01`)).body.data;
    assert.deepEqual(c.criteria.duties.map((d) => d.code), ['make', 'lead']);
    assert.deepEqual(c.criteria.qualifications, [{ code: 'cert-w', description: 'SYNTHETIC: widget certificate' }]);
    assert.deepEqual(c.classifications.map((x) => [x.classificationKey, x.hasCriteria]), [['level-1', true], ['level-2', true]]);
    assert.equal((await hr.get(`${O()}/classification/criteria?instrumentId=${instrumentId}&asAt=2026-06-30`)).status, 422, 'no version in effect');
    assert.equal((await hr.get(`${O()}/classification/criteria?asAt=2026-07-01`)).status, 400);

    const req = (await hr.post(`${O()}/classification-requests`, { employmentId: s.employmentId, instrumentId, asAt: '2026-07-01', facts: { duties: ['make'] } })).body.data;
    assert.equal(req.status, 'open');
    assert.deepEqual(req.assessment.candidates.map((x) => [x.classificationKey, x.outcome]), [['level-1', 'meets'], ['level-2', 'possible']]);
    assert.equal((await hr.get(`${O()}/dashboard`)).body.data.classification.openRequests, 1);
    assert.equal((await people.payroll.client.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-07-01' })).status, 403);
    assert.equal((await hr.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-07-01' })).status, 201);
    const row = (await hr.get(`${O()}/employments`)).body.data.find((e) => e.id === s.employmentId);
    assert.deepEqual(row.classification, { decisionId: row.classification.decisionId, classificationKey: 'level-1', effectiveFrom: '2026-07-01', instrumentCode: 'SYN000991', instrumentTitle: 'SYNTHETIC Portal Widget Award' });
    const d = (await hr.get(`${O()}/dashboard`)).body.data.classification;
    assert.deepEqual(d, { openRequests: 0, currentEmploymentsWithoutClassification: 1 });
  });

  test('compliance: an assessment with a discrepancy shows on the dashboard and the overview', async () => {
    const pay = people.payroll.client;
    const r = await pay.post(`${O()}/employments/${s.employmentId}/assessments`, {
      periodStart: '2026-08-03', periodEnd: '2026-08-09', shifts: [weekdayShift], publicHolidays: [],
      payItems: [{ category: 'ordinary', amount: '190.00' }, { category: 'overtime', amount: '10.00' }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.assessment = r.body.data;
    assert.deepEqual([s.assessment.overall, s.assessment.difference], ['confirmed_discrepancy', '-5.00']);
    const d = (await pay.get(`${O()}/dashboard`)).body.data;
    assert.equal(d.compliance.currentAssessments, 1);
    assert.equal(d.compliance.byCategory.confirmed_discrepancy, 1);
    assert.equal(d.compliance.onUnreviewedAwardData, 0);
    const row = (await pay.get(`${O()}/employments`)).body.data.find((e) => e.id === s.employmentId);
    assert.deepEqual(row.latestAssessment, { id: s.assessment.id, overall: 'confirmed_discrepancy', periodStart: '2026-08-03', periodEnd: '2026-08-09' });
  });

  test('remediation: open, list with its context, resolve; the dashboard follows', async () => {
    const pay = people.payroll.client;
    const finding = s.assessment.findings.find((f) => f.category === 'confirmed_discrepancy');
    const rem = (await pay.post(`${O()}/findings/${finding.id}/remediation`, { amount: '5.00', note: 'SYNTHETIC: back-pay in the next run' })).body.data;
    let d = (await pay.get(`${O()}/dashboard`)).body.data.remediation;
    assert.deepEqual(d.open, { count: 1, amount: '5.00' });
    const list = (await pay.get(`${O()}/remediations?status=open`)).body.data;
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].assessment, { id: s.assessment.id, employmentId: s.employmentId, periodStart: '2026-08-03', periodEnd: '2026-08-09' });
    assert.deepEqual([list[0].employee.id, list[0].employee.familyName, list[0].finding.category], [s.employeeId, 'Maker', 'confirmed_discrepancy']);
    assert.equal((await people.auditor.client.post(`${O()}/remediations/${rem.id}/resolve`, { note: 'no' })).status, 403);
    assert.equal((await pay.post(`${O()}/remediations/${rem.id}/resolve`, { note: 'SYNTHETIC: paid' })).status, 200);
    d = (await pay.get(`${O()}/dashboard`)).body.data.remediation;
    assert.deepEqual([d.open.count, d.resolved], [0, { count: 1, amount: '5.00' }]);
  });

  test('reports: CSV attachments, formula-safe, audited, and only with the right permission', async () => {
    const aud = people.auditor.client;
    const get = (p) => fetch(`${api.baseUrl}${O()}/reports/${p}`, { headers: { cookie: aud.cookie } });

    const w = await get('workforce.csv');
    assert.equal(w.status, 200);
    assert.equal(w.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(w.headers.get('content-disposition'), /^attachment; filename="workforce-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(w.headers.get('cache-control'), 'no-store');
    const rows = parseCsv(await w.text());
    assert.deepEqual(rows[0].slice(0, 3), ['employee_number', 'given_name', 'family_name']);
    const byNumber = new Map(rows.slice(1).map((r) => [r[0], Object.fromEntries(rows[0].map((h, i) => [h, r[i]]))]));
    assert.deepEqual([byNumber.get('W1').classification, byNumber.get('W1').latest_assessment, byNumber.get('W1').workplace], ['level-1', 'confirmed_discrepancy', 'SYNTHETIC Head Office']);
    assert.equal(byNumber.get('W2').classification, '');
    assert.ok(!byNumber.has('W3'), 'employees without an employment are not employment rows');

    const a = parseCsv(await (await get('assessments.csv')).text());
    const ai = Object.fromEntries(a[0].map((h, i) => [h, a[1][i]]));
    assert.deepEqual([a.length, ai.overall, ai.difference, ai.remediation, ai.award, ai.award_data_review], [2, 'confirmed_discrepancy', '-5.00', 'resolved', 'SYN000991', 'reviewed']);

    const m = parseCsv(await (await get('remediations.csv')).text());
    const mi = Object.fromEntries(m[0].map((h, i) => [h, m[1][i]]));
    assert.deepEqual([mi.status, mi.amount, mi.family_name, mi.resolution_note], ['resolved', '5.00', 'Maker', 'SYNTHETIC: paid']);

    const events = await q("SELECT details->>'report' AS report FROM audit.events WHERE organisation_id = $1 AND action = 'report.exported' ORDER BY occurred_at", [orgId]);
    assert.deepEqual(events.map((e) => e.report), ['workforce', 'assessments', 'remediations']);
    assert.equal((await get('assessments.csv?status=bogus')).status, 400);
  });

  test('a formula typed into a record is exported as text', async () => {
    // W3 has no employment, so give it one to put it in the workforce report.
    const hr = people.hr.client;
    const w3 = (await hr.get(`${O()}/employments?status=none`)).body.data[0].employee;
    await hr.post(`${O()}/employees/${w3.id}/employments`, { employmentType: 'casual', startDate: '2026-02-01' });
    const csv = await (await fetch(`${api.baseUrl}${O()}/reports/workforce.csv`, { headers: { cookie: hr.cookie } })).text();
    assert.match(csv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
    assert.doesNotMatch(csv, /(^|,)"?=HYPERLINK/m);
  });

  test('another organisation cannot see any of it', async () => {
    const other = people['other-owner'].client;
    for (const p of ['/dashboard', '/employments', '/employments?status=none', '/reports/workforce.csv', '/reports/assessments.csv', '/reports/remediations.csv', `/classification/criteria?instrumentId=${instrumentId}&asAt=2026-07-01`]) {
      assert.equal((await other.get(`${O()}${p}`)).status, 404, p);
    }
    assert.equal((await other.post(`${O()}/employees/import`, { csv: good, dryRun: true })).status, 404);
    // Their own organisation shows none of ours.
    const d = (await other.get(`${O(otherOrgId)}/dashboard`)).body.data;
    assert.deepEqual([d.workforce.activeEmployees, d.compliance.currentAssessments, d.remediation.resolved.count], [0, 0, 0]);
    assert.deepEqual((await other.get(`${O(otherOrgId)}/employments?status=all`)).body.data, []);
  });

  test('a signed-out request is refused', async () => {
    assert.equal((await fetch(`${api.baseUrl}${O()}/dashboard`)).status, 401);
    assert.equal((await fetch(`${api.baseUrl}${O()}/reports/workforce.csv`)).status, 401);
  });
});
