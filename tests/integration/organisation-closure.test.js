/**
 * Closing an organisation (ADR-0035), over HTTP with the real worker: who may
 * close and reopen it, what members and linked employees can still do, who is
 * told, and the owner's download. Everyone and everything is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { hashSessionToken, newSessionToken } from '#identity/tokens.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const PASSWORD = 'synthetic-password-123';
const ME = '/api/v1/me';
const NAME = 'SYNTHETIC Closing Pty Ltd';
let pool;
let owner;
let api;
let worker;
let storageDir;
const s = {};
const O = () => `/api/v1/organisations/${s.orgId}`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

async function person(label) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  return { client, user, email };
}
async function runWorker() {
  for (let i = 0; i < 30; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await worker.tick();
    await worker.drain();
    const pending = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !pending && !undispatched) return;
  }
  throw new Error('the worker did not settle');
}
const kinds = async (p) => (await p.client.get('/api/v1/notifications')).body.data.map((n) => n.kind);

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-org-closure-'));
  api = await startApi(pool, { STORAGE_PATH: storageDir });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'org-closure', queues: ['default', 'notify', 'compliance', 'investigations'], concurrency: 2 });

  s.boss = await person('boss');
  s.hr = await person('hr');
  s.admin = await person('admin');
  s.staff = await person('employee');
  s.orgId = (await s.boss.client.post('/api/v1/organisations', { legalName: NAME, tradingName: 'SYNTHETIC Closing' })).body.data.id;
  assert.equal((await s.boss.client.post(`${O()}/members`, { email: s.hr.email, role: 'hr_manager' })).status, 201);
  // An administrator can manage the organisation, but closing it is for owners.
  assert.equal((await s.boss.client.post(`${O()}/members`, { email: s.admin.email, role: 'admin' })).status, 201);
  s.employeeId = (await s.boss.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Employee' })).body.data.id;
  assert.equal((await s.boss.client.post(`${O()}/employees/${s.employeeId}/employments`, { employmentType: 'casual', startDate: '2026-07-01' })).status, 201);
  const inv = (await s.boss.client.post(`${O()}/employees/${s.employeeId}/invitations`, { email: s.staff.email })).body.data;
  const token = newSessionToken();
  await owner.query('UPDATE workforce.invitations SET token_hash = $2 WHERE id = $1', [inv.id, hashSessionToken(token)]);
  s.linkId = (await s.staff.client.post(`${ME}/invitations/accept`, { token })).body.data.id;
  assert.equal((await s.boss.client.post(`${O()}/employment-links/${s.linkId}/verify`, {})).status, 200);
  await runWorker();
});
after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

test('only an owner sees what closing would affect, and can download everything first', async () => {
  for (const p of [s.hr, s.admin]) assert.equal((await p.client.get(`${O()}/closure`)).status, 403);
  const preview = await s.boss.client.get(`${O()}/closure`);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.data, { employees: 1, linkedEmployees: 1, members: 3, payRuns: 0, openDisputes: 0, openCorrections: 0, days: 30 });

  const dl = await fetch(`${api.baseUrl}${O()}/reports/organisation-records.json`, { headers: { cookie: s.boss.client.cookie } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="awardwise-organisation-records-\d{4}-\d{2}-\d{2}\.json"/);
  const text = await dl.text();
  const records = JSON.parse(text);
  assert.equal(records.organisation.legal_name, NAME);
  assert.equal(records.tables['workforce.employee_records'].length, 1);
  assert.equal(records.tables['workforce.invitations'].length, 1);
  assert.ok(!text.includes('token_hash'), 'no invitation token hashes');
  assert.ok(records.auditEvents.some((e) => e.action === 'organisation.created'));
  assert.ok(records.rowHistory.length > 0);
  for (const p of [s.hr, s.admin]) assert.equal((await fetch(`${api.baseUrl}${O()}/reports/organisation-records.json`, { headers: { cookie: p.client.cookie } })).status, 403);
});

test('closing needs the owner, their password and the organisation\'s name', async () => {
  for (const p of [s.hr, s.admin]) assert.equal((await p.client.post(`${O()}/closure`, { password: PASSWORD, confirmName: NAME })).status, 403);
  assert.equal((await s.boss.client.post(`${O()}/closure`, { password: 'wrong-password-1', confirmName: NAME })).status, 401);
  const wrongName = await s.boss.client.post(`${O()}/closure`, { password: PASSWORD, confirmName: 'Something else' });
  assert.equal(wrongName.status, 400);
  assert.equal(wrongName.body.error.details[0].field, 'confirmName');

  const before = Date.now();
  const r = await s.boss.client.post(`${O()}/closure`, { password: PASSWORD, confirmName: 'synthetic closing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const days = (Date.parse(r.body.data.deleteAfter) - before) / 86_400_000;
  assert.ok(days > 29.9 && days < 30.1, `deleted in 30 days, not ${days}`);
  const [event] = await q("SELECT actor_user_id FROM audit.events WHERE organisation_id = $1 AND action = 'organisation.closed'", [s.orgId]);
  assert.equal(event.actor_user_id, s.boss.user.id);
});

test('once closed nobody can use it; the list says when it will be deleted', async () => {
  for (const p of [s.boss, s.hr]) {
    assert.equal((await p.client.get(O())).status, 404);
    assert.equal((await p.client.get(`${O()}/employees`)).status, 404);
  }
  const [listed] = (await s.boss.client.get('/api/v1/organisations')).body.data;
  assert.equal(listed.status, 'closed');
  assert.ok(listed.deleteAfter);
});

test('a linked employee can still read and download their records, but cannot raise anything new', async () => {
  const employments = await s.staff.client.get(`${ME}/employments`);
  assert.equal(employments.status, 200);
  assert.equal(employments.body.data.length, 1);
  const records = await fetch(`${api.baseUrl}${ME}/reports/my-records.json`, { headers: { cookie: s.staff.client.cookie } });
  assert.equal(records.status, 200);
  assert.ok((await records.text()).includes('SYNTHETIC Closing'));
  const dispute = await s.staff.client.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'pay', statement: 'SYNTHETIC: too late' });
  assert.equal(dispute.status, 409);
  assert.match(dispute.body.error.message, /closed its organisation/);
});

test('members and linked employees are told; the owner who closed it is not', async () => {
  await runWorker();
  assert.ok((await kinds(s.hr)).includes('tenancy.organisation_closed'));
  assert.ok((await kinds(s.staff)).includes('tenancy.employer_closed'));
  const mine = await kinds(s.boss);
  assert.ok(!mine.includes('tenancy.organisation_closed') && !mine.includes('tenancy.employer_closed'));
  const [n] = (await s.staff.client.get('/api/v1/notifications')).body.data.filter((x) => x.kind === 'tenancy.employer_closed');
  assert.match(n.body, /will be deleted on \d{1,2} \w+ \d{4}/);
  const emails = await q("SELECT to_address FROM notify.email_messages WHERE kind IN ('tenancy.organisation_closed', 'tenancy.employer_closed') ORDER BY to_address");
  assert.deepEqual(emails.map((e) => e.to_address), [s.staff.email, s.hr.email, s.admin.email].sort());
});

test('only an owner can reopen it, and then it works as before', async () => {
  assert.equal((await s.hr.client.post(`${O()}/reopen`, {})).status, 403);
  const r = await s.boss.client.post(`${O()}/reopen`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.status, 'active');
  assert.equal(r.body.data.deleteAfter, null);
  assert.equal((await s.hr.client.get(`${O()}/employees`)).status, 200);
  assert.equal((await s.boss.client.post(`${O()}/reopen`, {})).status, 409, 'not closed');
  assert.ok((await q("SELECT 1 FROM audit.events WHERE organisation_id = $1 AND action = 'organisation.reopened'", [s.orgId])).length);
  assert.equal((await s.staff.client.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'pay', statement: 'SYNTHETIC: open again' })).status, 201);
});
