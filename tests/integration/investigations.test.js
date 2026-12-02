/**
 * Investigations (ADR-0019) end to end: events → cases → runs submitted to a
 * local stand-in of the Evidence Desk service → findings for the employer and
 * the employee, with inputs, results and hashes kept for audit. All award and
 * employment data is SYNTHETIC. The stand-in does not investigate (its result
 * is labelled STUB); the real service is verified separately.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withTransaction } from '#platform/db.js';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { createRequestHandler } from '#investigations/service.js';
import { createInvestigationClient } from '#investigations/client.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { startInvestigationStub } from '../helpers/investigation-stub.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
const A = '/api/v1/admin';
const TOKEN = 's'.repeat(40);
let pool;
let owner;
let api;
let stub;
let worker;
let storageDir;
let orgId;
let employmentId;
let instrumentId;
let documentId;
const people = {};
const O = () => `/api/v1/organisations/${orgId}`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

async function person(label, staffRole) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  if (staffRole) await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, staffRole]);
  return { client, user, email };
}

async function runWorker() {
  for (let i = 0; i < 40; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await worker.tick();
    await worker.drain();
    const busy = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running') AND queue IN ('default', 'investigate')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !busy && !undispatched) return;
  }
  throw new Error('the worker did not settle');
}

const content = (rate) => ({
  clauses: fx.content.clauses.map((c) => ({ key: c.clause_key, heading: `SYNTHETIC ${c.clause_key}`, textStatus: 'not_captured' })),
  classifications: fx.content.classifications.map((c) => ({ key: c.classification_key, title: c.title, levelOrdinal: c.level_ordinal, clauseKey: '14' })),
  payComponents: fx.content.classifications.map((c, i) => ({
    key: `min:${c.classification_key}`, kind: 'minimum_rate', name: `SYNTHETIC ${c.title}`, classificationKey: c.classification_key, rateBasis: 'per_week',
    amount: c.classification_key === 'level-2' ? rate : `${900 + i * 50}.0000`, clauseKey: '15',
  })),
});

async function publishVersion(label, effectiveFrom, rate) {
  const ed = people.editor.client;
  const v = (await ed.post(`${A}/instruments/${instrumentId}/versions`, { versionLabel: label, title: 'SYNTHETIC', effectiveFrom, sourceDocumentId: documentId })).body.data;
  assert.equal((await ed.request('PUT', `${A}/versions/${v.id}/content`, content(rate))).status, 200);
  await ed.post(`${A}/versions/${v.id}/submit`);
  const pub = await people.publisher.client.post(`${A}/versions/${v.id}/publish`);
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  return v.id;
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-investigate-'));
  pool = appPool(6);
  owner = ownerPool();
  stub = await startInvestigationStub({ token: TOKEN });
  api = await startApi(pool, {
    STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true',
    INVESTIGATION_SERVICE_URL: stub.url, INVESTIGATION_SERVICE_TOKEN: TOKEN, INVESTIGATION_POLL_INTERVAL_MS: '500',
  });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'investigate', queues: ['default', 'investigate'], concurrency: 2 });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'hr', 'payroll', 'employee', 'other-owner', 'other-employee']) people[label] = await person(label);

  // Staff: a SYNTHETIC award, its first version and a rule set with classification criteria.
  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-investigate', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  documentId = (await doc.json()).data.id;
  instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000950', title: 'SYNTHETIC Widget Award', authority: 'Nobody', sourceId })).body.data.id;
  await publishVersion('SYNTHETIC 2026', '2026-07-01', '1000.0000');
  const definition = { format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_hour' }, lineRounding: { places: 2, mode: 'half_up' }, classification: fx.classification };
  const rs = (await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC rules', effectiveFrom: '2026-07-01', definition })).body.data;
  await ed.post(`${A}/rule-sets/${rs.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${rs.id}/publish`)).status, 200);
  await runWorker(); // publication events: no employments yet, nothing to investigate

  // Employer: an organisation, members, an employee with a verified link, an employment.
  orgId = (await people.owner.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Widgets Pty Ltd' })).body.data.id;
  for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer']]) {
    assert.equal((await people.owner.client.post(`${O()}/members`, { email: p.email, role })).status, 201);
  }
  const employeeId = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Pressoperator' })).body.data.id;
  employmentId = (await people.hr.client.post(`${O()}/employees/${employeeId}/employments`, { employmentType: 'full_time', startDate: '2026-01-15' })).body.data.id;
  await withTransaction(owner, async (c) => {
    const inv = (await c.query("INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, created_by, expires_at, accepted_at, accepted_by) VALUES ($1, $2, $3, $4, now() + interval '1 day', now(), $5) RETURNING id",
      [orgId, employeeId, people.employee.email, people.owner.user.id, people.employee.user.id])).rows[0].id;
    await c.query("INSERT INTO workforce.employment_links (organisation_id, employee_record_id, user_id, invitation_id, status, decided_at, decided_by) VALUES ($1, $2, $3, $4, 'verified', now(), $5)",
      [orgId, employeeId, people.employee.user.id, inv, people.owner.user.id]);
  }, { settings: { 'app.user_id': people.owner.user.id } });
});

after(async () => {
  await api.stop();
  await stub.close();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('investigations from events, for employer and employee', () => {
  const s = {};

  test('confirming a classification starts a progression investigation; the finding is labelled and auditable', async () => {
    const hr = people.hr.client;
    const req = (await hr.post(`${O()}/classification-requests`, { employmentId, instrumentId, asAt: '2026-08-01', facts: { duties: ['operate-machine', 'supervise'], qualifications: ['cert-ii'] } })).body.data;
    assert.equal((await hr.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-2', effectiveFrom: '2026-08-01' })).status, 201);
    await runWorker();
    const list = (await hr.get(`${O()}/investigations`)).body.data;
    assert.equal(list.length, 1);
    s.progression = list[0];
    assert.equal(s.progression.kind, 'progression');
    assert.equal(s.progression.raisedBy, 'system');
    const run = s.progression.latestRun;
    assert.equal(run.status, 'completed', run.error ?? '');
    assert.equal(run.trigger, 'classification_decision');
    assert.match(run.finding.label.text, /prediction, not legal advice/);
    assert.ok(run.finding.evidence.every((e) => e.bearing === 'supports' && e.refersTo), 'every record is tied to an AwardWise object');

    const full = (await hr.get(`${O()}/investigations/${s.progression.id}/runs/${run.id}`)).body.data;
    const sent = stub.received.at(-1);
    assert.equal(full.audit.inputSha256, createHash('sha256').update(JSON.stringify(sent)).digest('hex'), 'the stored hash is of exactly what was sent');
    assert.deepEqual(full.input, sent);
    assert.equal(full.audit.resultSha256, stub.jobs.get(full.audit.serviceJobId).resultSha256);
    const text = JSON.stringify(sent);
    for (const secret of ['Pressoperator', people.employee.email, employmentId, orgId]) assert.ok(!text.includes(secret), `the case does not contain ${secret}`);
  });

  test('publishing a new award version starts an award-change investigation for every employment classified under it', async () => {
    await publishVersion('SYNTHETIC 2027', '2027-07-01', '1035.0000');
    await runWorker();
    const list = (await people.hr.client.get(`${O()}/investigations`)).body.data;
    const award = list.find((c) => c.kind === 'award_change');
    assert.ok(award, JSON.stringify(list.map((c) => c.kind)));
    assert.equal(award.latestRun.trigger, 'new_version');
    const ev = award.latestRun.finding.evidence[0];
    assert.match(ev.content, /\$1000\.0000 per_week → \$1035\.0000 per_week/);
    assert.deepEqual(ev.facts, { 'classification.status': 'present', 'rate.direction': 'increase', 'terms.other': 'unchanged' });
    s.award = award;
  });

  test('the employee sees findings about their own employment, and can raise a question', async () => {
    const mine = (await people.employee.client.get('/api/v1/me/investigations')).body.data;
    assert.deepEqual(mine.map((c) => c.id).sort(), [s.progression.id, s.award.id].sort());
    const links = (await people.employee.client.get('/api/v1/me/employment-links')).body.data;
    const asked = await people.employee.client.post(`/api/v1/me/employment-links/${links[0].id}/questions`, { kind: 'progression', employmentId });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    await runWorker();
    const kase = (await people.employee.client.get(`/api/v1/me/investigations/${s.progression.id}`)).body.data;
    assert.equal(kase.runs.length, 2, 'the question re-investigates the same case');
    assert.equal(kase.runs[0].trigger, 'employee_question');
    const audit = (await q("SELECT actor_user_id FROM audit.events WHERE action = 'investigation.question_raised'"))[0];
    assert.equal(audit.actor_user_id, people.employee.user.id);
    assert.equal((await people.employee.client.post(`/api/v1/me/employment-links/${links[0].id}/questions`, { kind: 'progression', employmentId: randomUUID() })).status, 404);
  });

  test('other organisations and unlinked people see nothing; reading roles cannot request', async () => {
    assert.deepEqual((await people['other-employee'].client.get('/api/v1/me/investigations')).body.data, []);
    assert.equal((await people['other-employee'].client.get(`/api/v1/me/investigations/${s.award.id}`)).status, 404);
    assert.equal((await people['other-owner'].client.get(`${O()}/investigations`)).status, 404);
    assert.equal((await people.payroll.client.get(`${O()}/investigations/${s.award.id}`)).status, 200);
    assert.equal((await people.payroll.client.post(`${O()}/employments/${employmentId}/investigations`, { kind: 'award_change' })).status, 403);
    const r = await people.hr.client.post(`${O()}/employments/${employmentId}/investigations`, { kind: 'award_change' });
    assert.equal(r.status, 202);
  });

  test('a lost job is resubmitted; a result reported for different input is refused', async () => {
    const request = createRequestHandler({ config: api.config, client: createInvestigationClient(api.config) });
    const job = (kind) => ({ payload: { organisationId: orgId, employmentId, kind, trigger: 'employer_request', raisedByRole: 'employer', raisedBy: people.hr.user.id } });

    stub.loseNext(1);
    const lost = await request({ job: job('progression'), pool });
    await runWorker();
    const a = (await q('SELECT status, submissions FROM investigation.runs WHERE id = $1', [lost.runId]))[0];
    assert.deepEqual([a.status, a.submissions], ['completed', 2]);

    stub.tamperNext();
    const tampered = await request({ job: job('award_change'), pool });
    await runWorker();
    const b = (await q('SELECT status, error, result FROM investigation.runs WHERE id = $1', [tampered.runId]))[0];
    assert.equal(b.status, 'failed');
    assert.match(b.error, /different input hash/);
    assert.equal(b.result, null, 'nothing from that job is stored');
  });

  test('without a configured service the compiled input is still recorded, and nothing is sent', async () => {
    const before = stub.received.length;
    const handler = createRequestHandler({ config: api.config, client: null });
    const result = await handler({ job: { payload: { organisationId: orgId, employmentId, kind: 'award_change', trigger: 'employer_request', raisedByRole: 'employer', raisedBy: people.hr.user.id } }, pool });
    assert.equal(result.status, 'not_configured');
    const run = (await q('SELECT status, input_sha256, completed_at FROM investigation.runs WHERE id = $1', [result.runId]))[0];
    assert.equal(run.status, 'not_configured');
    assert.match(run.input_sha256, /^[0-9a-f]{64}$/);
    assert.equal(stub.received.length, before);
  });
});
