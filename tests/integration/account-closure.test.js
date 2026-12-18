/**
 * Closing an account (ADR-0029), over HTTP with the real worker and storage.
 * Everyone and everything is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
const CLOSURE = '/api/v1/identity/closure';
const ME = '/api/v1/me';
let pool;
let owner;
let api;
let worker;
let storageDir;
const q = async (sql, params) => (await owner.query(sql, params)).rows;

async function person(label, { email = `${label}-${randomUUID().slice(0, 8)}@example.test` } = {}) {
  const client = api.client();
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  return { client, user, email };
}
async function organisation(p, name) {
  const r = await p.client.post('/api/v1/organisations', { legalName: `SYNTHETIC ${name}` });
  assert.equal(r.status, 201);
  return r.body.data.id;
}
async function link(hr, orgId, employeeId, p) {
  const inv = (await hr.client.post(`/api/v1/organisations/${orgId}/employees/${employeeId}/invitations`, { email: p.email })).body.data;
  const token = newSessionToken();
  await owner.query('UPDATE workforce.invitations SET token_hash = $2 WHERE id = $1', [inv.id, hashSessionToken(token)]);
  const claim = await p.client.post(`${ME}/invitations/accept`, { token });
  assert.equal(claim.status, 201, JSON.stringify(claim.body));
  return claim.body.data.id;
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
const upload = async (p, text, description = 'SYNTHETIC evidence') => {
  const r = await fetch(`${api.baseUrl}${ME}/evidence?description=${encodeURIComponent(description)}`, {
    method: 'POST', headers: { cookie: p.client.cookie, 'x-csrf-token': p.client.csrf, 'content-type': 'text/plain', 'x-filename': 'note.txt' }, body: text,
  });
  return { status: r.status, body: await r.json() };
};
const filesOf = (userId) => readdir(path.join(storageDir, 'evidence', userId)).catch(() => []);

/** Every table in the database with a row that contains `text`. New tables are covered automatically. */
async function tablesContaining(text) {
  const tables = await q("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1");
  const found = [];
  for (const { t } of tables) {
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM ${t} x WHERE strpos(lower(x::text), lower($1)) > 0`, [text]);
    if (n) found.push(t);
  }
  return found;
}

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-closure-'));
  api = await startApi(pool, { STORAGE_PATH: storageDir });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'closure', queues: ['default', 'notify', 'compliance', 'investigations'], concurrency: 2 });
});
after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('an employee closes their account', () => {
  const s = {};
  const O = () => `/api/v1/organisations/${s.orgId}`;

  before(async () => {
    s.boss = await person('boss');
    s.other = await person('bystander');
    s.worker = await person('leaver');
    s.orgId = await organisation(s.boss, 'Employer');
    s.employeeId = (await s.boss.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Leaver' })).body.data.id;
    s.linkId = await link(s.boss, s.orgId, s.employeeId, s.worker);
    assert.equal((await s.boss.client.post(`${O()}/employment-links/${s.linkId}/verify`, {})).status, 200);
    assert.equal((await s.worker.client.post(`${ME}/qualifications`, { title: 'SYNTHETIC-QUAL-7781' })).status, 201);
    s.evidenceId = (await upload(s.worker, 'SYNTHETIC file one', 'SYNTHETIC-EVID-9913')).body.data.id;
    await upload(s.worker, 'SYNTHETIC file two');
    await upload(s.other, 'SYNTHETIC not theirs');
    s.shareId = (await s.worker.client.post(`${ME}/evidence/${s.evidenceId}/shares`, { linkId: s.linkId })).body.data.id;
    s.dispute = (await s.worker.client.post(`${ME}/employment-links/${s.linkId}/disputes`, { subject: 'pay', statement: 'SYNTHETIC: my pay looks wrong' })).body.data;
    await s.worker.client.request('PUT', '/api/v1/notifications/preferences/workforce.claim_decided', { email: false });
    await runWorker();
    // A second sign-in, and an email still waiting to go out.
    s.second = api.client();
    await s.second.post('/api/v1/identity/login', { email: s.worker.email, password: PASSWORD });
    await s.other.client.post('/api/v1/identity/password-reset', { email: s.worker.email });
    s.employerBefore = (await s.boss.client.get(`${O()}/employees/${s.employeeId}`)).body.data;
  });

  test('the preview says what is erased and what stays', async () => {
    const { data } = (await s.worker.client.get(CLOSURE)).body;
    assert.deepEqual(data, {
      canClose: true, staffRole: false, organisations: [], employers: [{ name: 'SYNTHETIC Employer', status: 'verified' }],
      erased: { qualifications: 1, evidence: 2 }, leftOpen: { corrections: 0, disputes: 1 }, nameKept: false, backupRetentionDays: 30,
    });
  });

  test('before closing, the search used below does find them', async () => {
    const found = await tablesContaining(s.worker.email);
    for (const t of ['identity.users', 'identity.email_tokens']) assert.ok(found.includes(t), t);
    assert.ok((await tablesContaining('Synthetic leaver')).includes('identity.users'));
    assert.ok((await tablesContaining('SYNTHETIC-QUAL-7781')).includes('personal.qualifications'));
    assert.ok((await tablesContaining('SYNTHETIC-EVID-9913')).includes('personal.evidence_items'));
  });

  test('the wrong password changes nothing', async () => {
    assert.equal((await s.worker.client.post(CLOSURE, { password: 'not-the-password' })).status, 401);
    assert.equal((await s.worker.client.post(CLOSURE, {})).status, 400);
    assert.equal((await s.worker.client.get('/api/v1/identity/me')).status, 200);
    assert.equal((await s.worker.client.get(`${ME}/employment-links`)).body.data[0].status, 'verified');
    assert.equal((await filesOf(s.worker.user.id)).length, 2);
  });

  test('closing signs them out everywhere, and the sign-in stops working', async () => {
    const r = await s.worker.client.post(CLOSURE, { password: PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(s.worker.client.cookie, null, 'the cookie is cleared');
    assert.equal((await s.second.get('/api/v1/identity/me')).status, 401);
    const login = (email) => api.client().post('/api/v1/identity/login', { email, password: PASSWORD });
    assert.equal((await login(s.worker.email)).status, 401);
    assert.equal((await login(`closed-${s.worker.user.id}@account.invalid`)).status, 401);
  });

  test('the files go; another person\'s stay; running the job again does nothing more', async () => {
    await runWorker();
    assert.deepEqual(await filesOf(s.worker.user.id), []);
    assert.equal((await filesOf(s.other.user.id)).length, 1);
    await owner.query("UPDATE platform.jobs SET status = 'pending', completed_at = NULL WHERE job_type = 'personal.delete_files'");
    await runWorker();
    assert.deepEqual(await q("SELECT status FROM platform.jobs WHERE job_type = 'personal.delete_files'"), [{ status: 'succeeded' }]);
    assert.equal((await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status = 'dead'"))[0].n, 0, 'no email job was left to fail');
  });

  test('nothing in the database names them, outside what the employer wrote down', async () => {
    assert.deepEqual(await tablesContaining(s.worker.email), ['workforce.invitations'],
      'only the address the employer sent its invitation to');
    for (const text of ['SYNTHETIC-QUAL-7781', 'SYNTHETIC-EVID-9913']) assert.deepEqual(await tablesContaining(text), [], text);
    // Notices the employer's members already received ("… claims an employee record") are theirs.
    assert.deepEqual(await q("SELECT DISTINCT user_id FROM notify.notifications x WHERE x::text LIKE '%Synthetic leaver%'"), [{ user_id: s.boss.user.id }]);
    assert.deepEqual((await tablesContaining('Synthetic leaver')).filter((t) => !t.startsWith('notify.')), []);
    const [u] = await q('SELECT status, email, display_name, email_verified_at FROM identity.users WHERE id = $1', [s.worker.user.id]);
    assert.deepEqual(u, { status: 'closed', email: `closed-${s.worker.user.id}@account.invalid`, display_name: 'Closed account', email_verified_at: null });
    assert.equal((await q('SELECT count(*)::int AS n FROM audit.events WHERE actor_user_id = $1 AND organisation_id IS NULL AND ip_address IS NOT NULL', [s.worker.user.id]))[0].n, 0);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit.events WHERE actor_user_id = $1 AND action = 'identity.account_closed'", [s.worker.user.id]))[0].n, 1);
  });

  test('the employer keeps its records, is told, and can still answer the dispute', async () => {
    assert.deepEqual((await s.boss.client.get(`${O()}/employees/${s.employeeId}`)).body.data, s.employerBefore);
    const [l] = (await s.boss.client.get(`${O()}/employment-links`)).body.data;
    assert.equal(l.status, 'ended');
    assert.deepEqual(l.claimant, { displayName: 'Closed account', email: null, accountClosed: true, emailVerified: false });
    assert.deepEqual((await s.boss.client.get(`${O()}/shared-evidence`)).body.data, []);
    assert.equal((await fetch(`${api.baseUrl}${O()}/shared-evidence/${s.shareId}/content`, { headers: { cookie: s.boss.client.cookie } })).status, 404);
    const [share] = await q('SELECT evidence_item_id, revoked_at IS NOT NULL AS revoked FROM personal.evidence_shares WHERE id = $1', [s.shareId]);
    assert.deepEqual(share, { evidence_item_id: null, revoked: true });
    const told = (await s.boss.client.get('/api/v1/notifications?limit=50')).body.data.find((n) => n.kind === 'workforce.link_left');
    assert.equal(told?.title, 'Someone linked to SYNTHETIC Employer closed their AwardWise account');
    const answered = await s.boss.client.post(`${O()}/disputes/${s.dispute.id}/resolve`, { outcome: 'agreed', response: 'SYNTHETIC: corrected' });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.data.statement, 'SYNTHETIC: my pay looks wrong');
    await runWorker();
    assert.equal((await q('SELECT count(*)::int AS n FROM notify.notifications WHERE user_id = $1', [s.worker.user.id]))[0].n, 0, 'a closed account collects nothing new');
  });

  test('the address can be used again, for a new account with no connection to the old one', async () => {
    const again = await person('leaver', { email: s.worker.email });
    assert.notEqual(again.user.id, s.worker.user.id);
    assert.deepEqual((await again.client.get(`${ME}/employment-links`)).body.data, []);
    assert.deepEqual((await again.client.get(`${ME}/evidence?archived=true`)).body.data, []);
  });
});

describe('members, owners and staff', () => {
  test('the only owner cannot leave other members or employee records behind; with another owner they can', async () => {
    const a = await person('owner-a');
    const b = await person('owner-b');
    const orgId = await organisation(a, 'Two Owners');
    await a.client.post(`/api/v1/organisations/${orgId}/employees`, { givenName: 'Synthetic', familyName: 'Person' });
    assert.deepEqual((await a.client.get(CLOSURE)).body.data.organisations, [{ id: orgId, name: 'SYNTHETIC Two Owners', outcome: 'needs_owner' }]);
    const refused = await a.client.post(CLOSURE, { password: PASSWORD });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /only owner of: SYNTHETIC Two Owners/);
    assert.equal((await a.client.get('/api/v1/identity/me')).status, 200, 'still signed in');

    await a.client.post(`/api/v1/organisations/${orgId}/members`, { email: b.email, role: 'owner' });
    const { data } = (await a.client.get(CLOSURE)).body;
    assert.deepEqual([data.canClose, data.organisations[0].outcome, data.nameKept], [true, 'leave', true]);
    assert.equal((await a.client.post(CLOSURE, { password: PASSWORD })).status, 200);

    const members = (await b.client.get(`/api/v1/organisations/${orgId}/members`)).body.data;
    const gone = members.find((m) => m.userId === a.user.id);
    assert.deepEqual([gone.displayName, gone.email, gone.accountClosed, gone.status], ['Synthetic owner-a', null, true, 'removed'], 'the name stays on what they did');
    assert.equal((await b.client.patch(`/api/v1/organisations/${orgId}/members/${gone.id}`, { status: 'active' })).status, 409);
    assert.equal((await b.client.get(CLOSURE)).body.data.organisations[0].outcome, 'needs_owner', 'a closed account does not count as an owner');
  });

  test('two owners closing at once: one is refused, and the organisation keeps an owner', async () => {
    for (let i = 0; i < 5; i++) {
      const a = await person('race-a');
      const b = await person('race-b');
      const orgId = await organisation(a, `Race ${i}`);
      await a.client.post(`/api/v1/organisations/${orgId}/employees`, { givenName: 'Synthetic', familyName: 'Person' });
      await a.client.post(`/api/v1/organisations/${orgId}/members`, { email: b.email, role: 'owner' });
      const results = await Promise.all([a, b].map((p) => p.client.post(CLOSURE, { password: PASSWORD })));
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await q("SELECT count(*)::int AS n FROM tenancy.memberships WHERE organisation_id = $1 AND role_key = 'owner' AND status = 'active'", [orgId]))[0].n, 1);
    }
  });

  test('an organisation with no one else and no employees closes with its owner, and the name goes', async () => {
    const a = await person('solo');
    const orgId = await organisation(a, 'Solo');
    const { data } = (await a.client.get(CLOSURE)).body;
    assert.deepEqual([data.canClose, data.organisations[0].outcome, data.nameKept], [true, 'close', false]);
    assert.equal((await a.client.post(CLOSURE, { password: PASSWORD })).status, 200);
    assert.deepEqual(await q('SELECT status FROM tenancy.organisations WHERE id = $1', [orgId]), [{ status: 'closed' }]);
    assert.deepEqual(await q('SELECT display_name FROM identity.users WHERE id = $1', [a.user.id]), [{ display_name: 'Closed account' }]);
  });

  test('staff give up their role first', async () => {
    const a = await person('staff');
    await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor')", [a.user.id]);
    assert.equal((await a.client.get(CLOSURE)).body.data.canClose, false);
    assert.equal((await a.client.post(CLOSURE, { password: PASSWORD })).status, 409);
    await owner.query('UPDATE identity.platform_admins SET revoked_at = now() WHERE user_id = $1', [a.user.id]);
    assert.equal((await a.client.post(CLOSURE, { password: PASSWORD })).status, 200);
  });

  test('guessing the password is limited', async () => {
    const a = await person('guesser');
    for (let i = 0; i < 5; i++) assert.equal((await a.client.post(CLOSURE, { password: `wrong-${i}` })).status, 401);
    assert.equal((await a.client.post(CLOSURE, { password: PASSWORD })).status, 429);
  });
});
