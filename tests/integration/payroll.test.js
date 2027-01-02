/**
 * Milestone 013 acceptance (ADR-0028): payroll data in, read-only, over HTTP.
 * All data is SYNTHETIC (tests/fixtures/rules/synthetic-award.json and
 * tests/fixtures/payroll).
 *
 *   connect a CSV source → check and import pay lines and timesheets through
 *   a column mapping → the exact file is kept → unknown pay codes are flagged
 *   and block assessment until a person maps them → employees match by
 *   employee number or by a person → assess the pay run → a corrected import
 *   replaces the pay run, keeping the earlier rows and file → sync history →
 *   disconnect → and stay inside the organisation's own data.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const award = JSON.parse(await readFile(new URL('../fixtures/rules/synthetic-award.json', import.meta.url), 'utf8'));
const fixture = (name) => readFile(new URL(`../fixtures/payroll/${name}`, import.meta.url), 'utf8');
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
const PR = (id = orgId) => `${O(id)}/payroll`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;
const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

const criteria = {
  duties: [{ code: 'make', description: 'SYNTHETIC: makes widgets', clauseKey: '15' }],
  qualifications: [],
  criteria: [{ classificationKey: 'level-1', clauseKey: '15', requirements: [{ id: 'makes', type: 'duties', anyOf: ['make'] }] }],
};

// One weekday shift of 8 worked hours for W1 (SYNTHETIC level 1, full time: $25.00 an hour, overtime after 7.6 hours).
// The award minimum is 7.6 h ordinary ($190.00) plus 0.4 h overtime at 150% ($15.00).
const LINES_HEADER = 'Emp No,Full Name,Pay Period Start,Pay Period End,Date Paid,Earnings Code,Earnings Name,Hours,Rate,Total,Cost Centre';
const linesCsv = (overtime) => [LINES_HEADER,
  'W1,SYNTHETIC Maker,3/08/2026,9/08/2026,12/08/2026,ORD,Ordinary Time,7.6,25.00,$190.00,Kitchen',
  `W1,SYNTHETIC Maker,3/08/2026,9/08/2026,12/08/2026,OT15,Overtime x1.5,0.4,37.50,$${overtime},Kitchen`,
  'W1,SYNTHETIC Maker,3/08/2026,9/08/2026,12/08/2026,SUPER,Superannuation,,,$23.10,Kitchen',
  'E999,SYNTHETIC Unknown,3/08/2026,9/08/2026,12/08/2026,ORD,Ordinary Time,4,25.00,$100.00,Front',
  'W4,SYNTHETIC Twice,3/08/2026,9/08/2026,12/08/2026,ORD,Ordinary Time,4,25.00,$100.00,Front',
].join('\r\n') + '\r\n';
const MAPPING = {
  employeeId: 'Emp No', employeeName: 'Full Name', periodStart: 'Pay Period Start', periodEnd: 'Pay Period End', paymentDate: 'Date Paid',
  payCode: 'Earnings Code', payCodeName: 'Earnings Name', units: 'Hours', rate: 'Rate', amount: 'Total',
};
const timesheetsCsv = [
  'employeeId,payRunId,periodStart,periodEnd,start,end,breaks',
  'W1,period:2026-08-03..2026-08-09,2026-08-03,2026-08-09,2026-08-05 09:00,2026-08-05 17:30,12:00-12:30',
  'E999,period:2026-08-03..2026-08-09,2026-08-03,2026-08-09,2026-08-06 09:00,2026-08-06 13:00,',
].join('\r\n') + '\r\n';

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
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-payroll-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true' });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'payroll', queues: ['default', 'compliance'], concurrency: 2 });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'hr', 'payroll', 'auditor', 'other-owner']) people[label] = await person(label);

  // The SYNTHETIC award, published by four eyes, with classification criteria in its rule set.
  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-payroll', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  const documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000993', title: 'SYNTHETIC Payroll Widget Award', authority: 'Nobody', sourceId })).body.data.id;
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
  const rs = (await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC payroll rules v1', effectiveFrom: '2026-07-01', definition: { ...award.definition, classification: criteria } })).body.data;
  await ed.post(`${A}/rule-sets/${rs.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${rs.id}/publish`)).status, 200);
  await runWorker();

  // The organisation, its people and employees; W1 is classified at level 1.
  const own = people.owner.client;
  orgId = (await own.post('/api/v1/organisations', { legalName: 'SYNTHETIC Payroll Widgets Pty Ltd' })).body.data.id;
  for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer'], [people.auditor, 'auditor']]) {
    assert.equal((await own.post(`${O()}/members`, { email: p.email, role })).status, 201);
  }
  const csv = ['employeeNumber,givenName,familyName,employmentType,startDate',
    'W1,Synthetic,Maker,full_time,2026-01-01', 'W2,Synthetic,Packer,casual,2026-03-01', 'W4,Synthetic,Twice,part_time,2026-01-01'].join('\n');
  assert.equal((await people.hr.client.post(`${O()}/employees/import`, { csv })).status, 201);
  const twice = (await q("SELECT id FROM workforce.employee_records WHERE organisation_id = $1 AND employee_number = 'W4'", [orgId]))[0].id;
  assert.equal((await people.hr.client.post(`${O()}/employees/${twice}/employments`, { employmentType: 'casual', startDate: '2026-06-01' })).status, 201);
  const employments = (await own.get(`${O()}/employments`)).body.data;
  people.w1 = employments.find((e) => e.employee.employeeNumber === 'W1').id;
  people.w2 = employments.find((e) => e.employee.employeeNumber === 'W2').id;
  const req = (await people.hr.client.post(`${O()}/classification-requests`, { employmentId: people.w1, instrumentId, asAt: '2026-07-01', facts: { duties: ['make'] } })).body.data;
  assert.equal((await people.hr.client.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-07-01' })).status, 201);
  otherOrgId = (await people['other-owner'].client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Other Pty Ltd' })).body.data.id;
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('payroll: read-only import, mapping and assessment', () => {
  const s = {};

  test('the portal\'s payroll screens are served and build the page without markup injection', async () => {
    const r = await fetch(`${api.baseUrl}/portal/js/views/payroll.js`);
    assert.equal(r.status, 200);
    const src = await r.text();
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/);
    assert.match(await readFile(new URL('../../apps/portal/public/js/main.js', import.meta.url), 'utf8'), /path: 'payroll', label: 'Payroll', perm: P\.PAYROLL_READ/);
  });

  test('the dashboard counts what stops pay runs being assessed, for roles that read payroll', async () => {
    const d = (await people.payroll.client.get(`${O()}/dashboard`)).body.data;
    assert.deepEqual(d.payroll, { activeConnections: 0, unmappedPayCodes: 0, unmatchedEmployees: 0, payRuns: 0 });
  });

  test('the connector catalogue says what each connector reads and how; roles decide who may connect', async () => {
    const cat = (await people.hr.client.get(`${PR()}/providers`)).body.data;
    assert.deepEqual(cat.providers.map((p) => [p.provider, p.readOnly, p.availability]),
      [['csv', true, 'available'], ['employment_hero', true, 'not_built'], ['xero', true, 'not_built'], ['myob', true, 'not_built'], ['deputy', true, 'not_built']]);
    assert.deepEqual(cat.importKinds.pay_lines.filter((f) => f.required).map((f) => f.field), ['employeeId', 'payCode', 'amount']);
    assert.ok(cat.mappingCategories.includes('excluded'));
    assert.equal((await people.hr.client.post(`${PR()}/connections`, { provider: 'csv', label: 'x' })).status, 403, 'HR reads payroll but does not connect it');
    assert.equal((await people.auditor.client.post(`${PR()}/connections`, { provider: 'csv', label: 'x' })).status, 403);
    assert.equal((await people.payroll.client.post(`${PR()}/connections`, { provider: 'xero', label: 'x' })).status, 400, 'no provider before it is built and verified');
  });

  test('a CSV connection is created with its capabilities discovered', async () => {
    const r = await people.payroll.client.post(`${PR()}/connections`, { provider: 'csv', label: 'SYNTHETIC payroll export' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.conn = r.body.data;
    assert.equal(s.conn.status, 'active');
    assert.ok(s.conn.capabilitiesDiscoveredAt);
    assert.deepEqual(Object.entries(s.conn.capabilities).filter(([, c]) => c.available).map(([k]) => k), ['pay_runs', 'pay_lines', 'timesheets']);
    assert.deepEqual(s.conn.attention, { unmappedPayCodes: 0, unmatchedEmployees: 0 });
    assert.equal((await people.payroll.client.post(`${PR()}/connections`, { provider: 'csv', label: ' synthetic PAYROLL export ' })).status, 409);
    const again = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/discover`);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.error, null);
  });

  test('a check shows pay runs, new and unmapped pay codes and employee matches, and writes nothing', async () => {
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: linesCsv('15.00'), filename: 'pay-run-32.csv', mapping: MAPPING, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.data;
    assert.equal(d.valid, true);
    assert.deepEqual(d.payRuns, [{ externalId: 'period:2026-08-03..2026-08-09', periodStart: '2026-08-03', periodEnd: '2026-08-09', paymentDate: '2026-08-12', replaces: false }]);
    assert.deepEqual(d.payCodes, { seen: 3, new: ['ORD', 'OT15', 'SUPER'], unmapped: ['ORD', 'OT15', 'SUPER'] });
    assert.equal(d.employees.matchedNow, 1, 'W1 by employee number');
    assert.deepEqual(d.employees.unmatched.map((e) => e.externalId).sort(), ['E999', 'W4'], 'W4 has two employments in the period; E999 is unknown');
    assert.equal(d.preview.length, 5);
    assert.equal((await q('SELECT count(*)::int AS n FROM payroll.sync_runs WHERE organisation_id = $1', [orgId]))[0].n, 0);
  });

  test('a file with problems is refused whole, by line and field', async () => {
    const bad = linesCsv('15.00').replace('$190.00', '$190.005').replace('W4,', ',');
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: bad, mapping: MAPPING });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /nothing was imported/);
    assert.deepEqual(r.body.error.details.map((p) => p.field).sort(), ['line 2: amount', 'line 6: employeeId']);
    assert.equal((await q('SELECT count(*)::int AS n FROM payroll.sync_runs WHERE organisation_id = $1', [orgId]))[0].n, 0);
    const unmapped = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: linesCsv('15.00'), dryRun: true });
    assert.ok(unmapped.body.data.problems.some((p) => p.field === 'employeeId'), 'without a mapping the export\'s columns are not recognised');
  });

  test('the import keeps the exact file, hashed by the database, as the sync run\'s raw payload', async () => {
    const csv = linesCsv('15.00');
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv, filename: 'pay-run-32.csv', mapping: MAPPING });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.run1 = r.body.data.syncRun;
    assert.equal(s.run1.status, 'succeeded');
    assert.equal(s.run1.kind, 'pay_lines_csv');
    assert.deepEqual(s.run1.counts, { rows: 5, payRuns: 1, payRunsReplaced: 0, employees: 3, employeesUnmatched: 2, payCodes: 3, payCodesNew: 3, payCodesUnmapped: 3 });
    assert.deepEqual(s.run1.payloads.map((p) => [p.ordinal, p.source, p.mediaType, p.byteSize, p.sha256]), [[0, 'pay-run-32.csv', 'text/csv; charset=utf-8', Buffer.byteLength(csv), sha256(csv)]]);

    const dl = await fetch(`${api.baseUrl}${PR()}/sync-runs/${s.run1.id}/payloads/0`, { headers: { cookie: people.auditor.client.cookie } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /filename="pay-run-32.csv"/);
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString('utf8'), csv, 'byte for byte');
    // Stored encrypted (ADR-0034): the database holds no readable pay data.
    const stored = (await q('SELECT body, body_ciphertext, key_id FROM payroll.raw_payloads WHERE sync_run_id = $1', [s.run1.id]))[0];
    assert.equal(stored.body, null);
    assert.match(stored.key_id, /^[0-9a-f]{16}$/);
    assert.ok(!stored.body_ciphertext.includes(Buffer.from('SYNTHETIC Maker')));
    const audit = await q("SELECT details FROM audit.events WHERE organisation_id = $1 AND action = 'report.exported'", [orgId]);
    assert.equal(audit[0].details.report, 'payroll_raw_payload');
    assert.equal((await q("SELECT count(*)::int AS n FROM audit.events WHERE organisation_id = $1 AND action = 'payroll.imported'", [orgId]))[0].n, 1);
    // A server without the key says so, rather than failing anonymously.
    const keyless = await startApi(pool, { STORAGE_PATH: storageDir, DATA_ENCRYPTION_KEY: '' });
    try {
      const refused = await fetch(`${keyless.baseUrl}${PR()}/sync-runs/${s.run1.id}/payloads/0`, { headers: { cookie: people.auditor.client.cookie } });
      assert.equal(refused.status, 503);
      assert.equal((await refused.json()).error.code, 'encryption_key_missing');
    } finally {
      await keyless.stop();
    }

    const conn = (await people.payroll.client.get(`${PR()}/connections/${s.conn.id}`)).body.data;
    assert.deepEqual(conn.mappings.pay_lines, MAPPING, 'the mapping that worked is kept for the next file');
    assert.deepEqual(conn.attention, { unmappedPayCodes: 3, unmatchedEmployees: 2 });
  });

  test('timesheets for the same pay run come in through their own import', async () => {
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'timesheets', csv: timesheetsCsv, filename: 'timesheets-32.csv' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.syncRun.counts, { rows: 2, payRuns: 1, payRunsReplaced: 0, employees: 2, employeesUnmatched: 1 });
    const runs = (await people.hr.client.get(`${PR()}/pay-runs`)).body.data;
    assert.equal(runs.length, 1);
    s.payRun = runs[0];
    assert.deepEqual([s.payRun.employees, s.payRun.total, s.payRun.shifts, s.payRun.connectionLabel], [3, '428.10', 2, 'SYNTHETIC payroll export']);
  });

  test('the pay run shows each employee: match, pay by category, hours, and what blocks assessment', async () => {
    const d = (await people.payroll.client.get(`${PR()}/pay-runs/${s.payRun.id}`)).body.data;
    assert.deepEqual(d.sources.map((x) => x.kind).sort(), ['pay_lines_csv', 'timesheets_csv']);
    const w1 = d.employees.find((e) => e.externalId === 'W1');
    assert.equal(w1.match.employmentId, people.w1);
    assert.equal(w1.match.matchMethod, 'employee_number');
    assert.deepEqual([w1.total, w1.byCategory, w1.workedHours], ['228.10', { unmapped: '228.10' }, '8.00']);
    assert.deepEqual(w1.blockers.map((b) => b.code), ['unmapped_pay_codes']);
    assert.deepEqual(w1.blockers[0].payCodes, ['ORD', 'OT15', 'SUPER']);
    const e999 = d.employees.find((e) => e.externalId === 'E999');
    assert.deepEqual(e999.blockers.map((b) => b.code), ['unmatched', 'unmapped_pay_codes']);
    assert.equal(e999.shifts.length, 1);
  });

  test('an unmapped pay code is never guessed: assessment waits for a person to map it', async () => {
    const r = await people.payroll.client.post(`${PR()}/pay-runs/${s.payRun.id}/assessments`, {});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual([r.body.data.assessed, r.body.data.notAssessed], [0, 1]);
    assert.equal(r.body.data.results[0].problem.code, 'conflict');
    assert.match(r.body.data.results[0].problem.message, /Pay codes not mapped yet: ORD, OT15, SUPER/);
    assert.equal((await q('SELECT count(*)::int AS n FROM compliance.assessments WHERE organisation_id = $1', [orgId]))[0].n, 0);
  });

  test('a person maps pay codes; the mapping is stamped and kept in history', async () => {
    const pay = people.payroll.client;
    const codes = (await pay.get(`${PR()}/connections/${s.conn.id}/pay-codes?status=unmapped`)).body.data;
    assert.deepEqual(codes.map((c) => [c.code, c.name, c.status]), [['ORD', 'Ordinary Time', 'unmapped'], ['OT15', 'Overtime x1.5', 'unmapped'], ['SUPER', 'Superannuation', 'unmapped']]);
    const id = Object.fromEntries(codes.map((c) => [c.code, c.id]));
    assert.equal((await people.hr.client.post(`${PR()}/pay-codes/${id.ORD}/mapping`, { category: 'ordinary' })).status, 403);
    assert.equal((await pay.post(`${PR()}/pay-codes/${id.ORD}/mapping`, { category: 'bonus' })).status, 400);
    for (const [code, category] of [['ORD', 'ordinary'], ['OT15', 'overtime'], ['SUPER', 'excluded']]) {
      const m = await pay.post(`${PR()}/pay-codes/${id[code]}/mapping`, { category });
      assert.equal(m.status, 200);
      assert.deepEqual([m.body.data.category, m.body.data.mappedBy], [category, people.payroll.user.id]);
    }
    assert.deepEqual((await pay.get(`${PR()}/connections/${s.conn.id}/pay-codes?status=excluded`)).body.data.map((c) => c.code), ['SUPER']);
    const history = await q("SELECT count(*)::int AS n FROM audit.row_changes WHERE table_name = 'payroll.pay_codes' AND operation = 'UPDATE'");
    assert.equal(history[0].n, 3);
  });

  test('assessing the pay run: hours and pay come from the import, with their source in the snapshot', async () => {
    const r = await people.payroll.client.post(`${PR()}/pay-runs/${s.payRun.id}/assessments`, {});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual([r.body.data.assessed, r.body.data.notAssessed], [1, 0]);
    const res = r.body.data.results[0];
    assert.deepEqual([res.employmentId, res.overall, res.expectedTotal, res.paidTotal], [people.w1, 'no_discrepancy', '205.00', '205.00']);
    const a = (await people.payroll.client.get(`${O()}/assessments/${res.assessmentId}?full=true`)).body.data;
    assert.deepEqual(a.input.payItems, [{ category: 'ordinary', amount: '190.00', description: 'ORD Ordinary Time' }, { category: 'overtime', amount: '15.00', description: 'OT15 Overtime x1.5' }], 'superannuation is excluded');
    assert.deepEqual(a.input.shifts, [{ id: 'ts-1', start: '2026-08-05T09:00', end: '2026-08-05T17:30', breaks: [{ start: '2026-08-05T12:00', end: '2026-08-05T12:30' }] }]);
    assert.equal(a.input.source.payRunId, s.payRun.id);
    assert.deepEqual(a.input.source.payCodeMappings, { ORD: 'ordinary', OT15: 'overtime', SUPER: 'excluded' });
    assert.deepEqual(a.input.source.externalEmployeeIds, ['W1']);
    assert.equal(a.input.source.rawPayloadSha256.length, 2);
    assert.ok(a.input.source.rawPayloadSha256.includes(sha256(linesCsv('15.00'))));
    const w1 = (await people.payroll.client.get(`${PR()}/pay-runs/${s.payRun.id}`)).body.data.employees.find((e) => e.externalId === 'W1');
    assert.deepEqual([w1.blockers, w1.assessment.overall], [[], 'no_discrepancy']);
  });

  test('a corrected import replaces the pay run; the earlier rows and file stay', async () => {
    const corrected = linesCsv('10.00');
    const dry = (await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: corrected, dryRun: true })).body.data;
    assert.equal(dry.valid, true, 'the saved mapping is used');
    assert.equal(dry.payRuns[0].replaces, true);
    assert.deepEqual(dry.payCodes.unmapped, [], 'mappings carry over');
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: corrected, filename: 'pay-run-32-corrected.csv' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.syncRun.counts.payRunsReplaced, 1);
    const lines = await q('SELECT sync_run_id, count(*)::int AS n FROM payroll.pay_lines WHERE organisation_id = $1 GROUP BY sync_run_id', [orgId]);
    assert.deepEqual(lines.map((l) => l.n), [5, 5], 'both imports\' rows are kept');
    const old = await fetch(`${api.baseUrl}${PR()}/sync-runs/${s.run1.id}/payloads/0`, { headers: { cookie: people.payroll.client.cookie } });
    assert.equal(await old.text(), linesCsv('15.00'));

    const assessed = (await people.payroll.client.post(`${PR()}/pay-runs/${s.payRun.id}/assessments`, { employmentIds: [people.w1] })).body.data.results[0];
    assert.deepEqual([assessed.overall, assessed.difference], ['confirmed_discrepancy', '-5.00']);
    const detail = (await people.payroll.client.get(`${PR()}/pay-runs/${s.payRun.id}`)).body.data;
    assert.equal(detail.linesSyncRunId, r.body.data.syncRun.id);
    assert.equal(detail.employees.find((e) => e.externalId === 'W1').total, '223.10');
  });

  test('the same pay run identifier with another period is refused; a new pay code arrives unmapped', async () => {
    const shifted = linesCsv('15.00').replace(/3\/08\/2026,9\/08\/2026/g, '3/08/2026,16/08/2026');
    const r = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, {
      kind: 'pay_lines', csv: shifted.replace(LINES_HEADER, `${LINES_HEADER},Run`).replace(/Kitchen\r\n/g, 'Kitchen,period:2026-08-03..2026-08-09\r\n').replace(/Front\r\n/g, 'Front,period:2026-08-03..2026-08-09\r\n'),
      mapping: { ...MAPPING, payRunId: 'Run' }, dryRun: true,
    });
    assert.ok(r.body.data.problems.some((p) => /was imported before with the period 2026-08-03 to 2026-08-09/.test(p.message)), JSON.stringify(r.body));

    const next = linesCsv('15.00').replace(/3\/08\/2026,9\/08\/2026,12\/08\/2026/g, '10/08/2026,16/08/2026,19/08/2026').replace('SUPER,Superannuation', 'MEAL,Meal allowance');
    const n = await people.payroll.client.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: next });
    assert.equal(n.status, 201, JSON.stringify(n.body));
    assert.deepEqual(n.body.data.payCodes, { seen: 3, new: ['MEAL'], unmapped: ['MEAL'] });
    assert.deepEqual((await people.payroll.client.get(`${PR()}/connections/${s.conn.id}/pay-codes?status=unmapped`)).body.data.map((c) => c.code), ['MEAL']);
  });

  test('a person matches an employee the import could not, and can clear it', async () => {
    const pay = people.payroll.client;
    const unmatched = (await pay.get(`${PR()}/connections/${s.conn.id}/employees?status=unmatched`)).body.data;
    assert.deepEqual(unmatched.map((m) => [m.externalId, m.externalName]), [['E999', 'SYNTHETIC Unknown'], ['W4', 'SYNTHETIC Twice']]);
    const e999 = unmatched[0];
    assert.equal((await pay.post(`${PR()}/employee-matches/${e999.id}`, { employmentId: randomUUID() })).status, 400);
    const m = await pay.post(`${PR()}/employee-matches/${e999.id}`, { employmentId: people.w2 });
    assert.equal(m.status, 200);
    assert.deepEqual([m.body.data.matchMethod, m.body.data.matchedBy, m.body.data.employee.familyName], ['person', people.payroll.user.id, 'Packer']);
    const e = (await pay.get(`${PR()}/pay-runs/${s.payRun.id}`)).body.data.employees.find((x) => x.externalId === 'E999');
    assert.deepEqual(e.blockers.map((b) => b.code), [], 'matched, and its codes are mapped');
    const cleared = (await pay.post(`${PR()}/employee-matches/${e999.id}`, { employmentId: null })).body.data;
    assert.deepEqual([cleared.employmentId, cleared.matchMethod, cleared.employee], [null, null, null]);
  });

  test('sync history lists every import, newest first', async () => {
    const runs = (await people.auditor.client.get(`${PR()}/sync-runs?connectionId=${s.conn.id}`)).body.data;
    assert.deepEqual(runs.map((r) => r.kind), ['pay_lines_csv', 'pay_lines_csv', 'timesheets_csv', 'pay_lines_csv']);
    assert.ok(runs.every((r) => r.status === 'succeeded' && r.finishedAt && r.requestedBy === people.payroll.user.id));
  });

  test('the employee portal shows none of it, and another organisation sees nothing', async () => {
    const other = people['other-owner'].client;
    for (const p of [`${PR()}/connections`, `${PR()}/connections/${s.conn.id}`, `${PR()}/pay-runs/${s.payRun.id}`, `${PR()}/sync-runs/${s.run1.id}/payloads/0`]) {
      assert.equal((await other.get(p)).status, 404, p);
    }
    assert.equal((await other.get(`${PR(otherOrgId)}/pay-runs/${s.payRun.id}`)).status, 404);
    assert.equal((await other.get(`${PR(otherOrgId)}/sync-runs/${s.run1.id}`)).status, 404);
    assert.deepEqual((await other.get(`${PR(otherOrgId)}/connections`)).body.data, []);
  });

  test('disconnecting stops imports and mapping; the history stays readable', async () => {
    const pay = people.payroll.client;
    const d = await pay.post(`${PR()}/connections/${s.conn.id}/disconnect`);
    assert.equal(d.status, 200);
    assert.equal(d.body.data.status, 'disconnected');
    assert.equal((await pay.post(`${PR()}/connections/${s.conn.id}/imports`, { kind: 'pay_lines', csv: linesCsv('15.00'), dryRun: true })).status, 409);
    const meal = (await pay.get(`${PR()}/connections/${s.conn.id}/pay-codes?status=unmapped`)).body.data[0];
    assert.equal((await pay.post(`${PR()}/pay-codes/${meal.id}/mapping`, { category: 'allowance' })).status, 404);
    assert.equal((await pay.get(`${PR()}/sync-runs?connectionId=${s.conn.id}`)).body.data.length, 4);
    assert.equal((await pay.get(`${PR()}/pay-runs/${s.payRun.id}`)).status, 200);
    assert.equal((await pay.post(`${PR()}/connections/${s.conn.id}/disconnect`)).status, 200, 'idempotent');
  });
});
