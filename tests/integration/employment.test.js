/**
 * Milestone 007 end to end (ADR-0014): the real API and worker against
 * PostgreSQL, with emails written to disk by the file driver and evidence in
 * a temporary storage directory. Everyone and everything is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

let pool;
let owner;
let api;
let mailDir;
let storageDir;
let worker;
let orgId;
let employeeId;
let otherEmployeeId;
let linkId;
const people = {};
const q = async (sql, params) => (await owner.query(sql, params)).rows;
const O = () => `/api/v1/organisations/${orgId}`;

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

async function mailTo(address) {
  const out = [];
  for (const f of (await readdir(mailDir)).filter((n) => n.endsWith('.eml')).sort()) {
    const data = await readFile(path.join(mailDir, f), 'utf8');
    const [head, body] = data.split('\r\n\r\n');
    const h = Object.fromEntries(head.split('\r\n').map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
    if (h.to === address) out.push({ subject: h.subject, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') });
  }
  return out;
}
const invitationsTo = async (address) => (await mailTo(address)).filter((m) => m.subject.endsWith('invited you to AwardWise'));
const tokenIn = (text) => /[?&]token=([A-Za-z0-9_-]{43})(?:\s|$)/.exec(text)?.[1] ?? null;

async function person(label) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  return { client, user, email };
}

const notificationsOf = async (p) => (await p.client.get('/api/v1/notifications?limit=100')).body.data;

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  mailDir = await mkdtemp(path.join(tmpdir(), 'aw-mail-'));
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-evidence-'));
  api = await startApi(pool, { MAIL_DRIVER: 'file', MAIL_FROM: 'AwardWise <no-reply@example.test>', MAIL_FILE_PATH: mailDir, STORAGE_PATH: storageDir, EVIDENCE_MAX_BYTES: '65536' });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'employment', queues: ['default', 'notify'], concurrency: 2 });

  people.owner = await person('owner');
  people.hr = await person('hr');
  people.payroll = await person('payroll');
  people.worker = await person('worker');
  people.stranger = await person('stranger');
  const orgRes = await people.owner.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Employer Pty Ltd' });
  orgId = orgRes.body.data.id;
  for (const [p, role] of [[people.hr, 'hr_manager'], [people.payroll, 'payroll_officer']]) {
    const r = await people.owner.client.post(`${O()}/members`, { email: p.email, role });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const workplace = (await people.owner.client.post(`${O()}/workplaces`, { name: 'SYNTHETIC Site', state: 'VIC', timezone: 'Australia/Melbourne' })).body.data;
  employeeId = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Workr', contactEmail: people.worker.email })).body.data.id;
  otherEmployeeId = (await people.hr.client.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Colleague' })).body.data.id;
  await people.hr.client.post(`${O()}/employees/${employeeId}/employments`, { workplaceId: workplace.id, employmentType: 'casual', startDate: '2026-02-02' });
  await runWorker();
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(mailDir, { recursive: true, force: true });
  await rm(storageDir, { recursive: true, force: true });
});

describe('invite → claim → verify', () => {
  let token;

  test('only employees.manage can invite; the invitation is emailed with a single-use link, never stored', async () => {
    assert.equal((await people.payroll.client.post(`${O()}/employees/${employeeId}/invitations`, {})).status, 403);
    assert.equal((await people.stranger.client.post(`${O()}/employees/${employeeId}/invitations`, {})).status, 404);
    assert.equal((await people.hr.client.post(`${O()}/employees/${otherEmployeeId}/invitations`, {})).status, 400, 'no contact email and none given');
    const r = await people.hr.client.post(`${O()}/employees/${employeeId}/invitations`, {});
    assert.equal(r.status, 201);
    assert.equal(r.body.data.email, people.worker.email);
    assert.equal(r.body.data.status, 'sending');
    await runWorker();
    const [mail] = await invitationsTo(people.worker.email);
    assert.equal(mail.subject, 'SYNTHETIC Employer Pty Ltd invited you to AwardWise');
    assert.match(mail.text, /Synthetic hr at SYNTHETIC Employer Pty Ltd invited you/);
    assert.match(mail.text, /Until they do, they see nothing in your account/);
    token = tokenIn(mail.text);
    assert.ok(token);
    const listed = (await people.payroll.client.get(`${O()}/invitations?employeeId=${employeeId}`)).body.data;
    assert.equal(listed[0].status, 'sent');
    const dump = JSON.stringify(await q('SELECT (SELECT json_agg(j) FROM platform.jobs j) AS j, (SELECT json_agg(e) FROM platform.outbox_events e) AS e, (SELECT json_agg(m) FROM notify.email_messages m) AS m'));
    assert.ok(!dump.includes(token));
  });

  test('a re-sent invitation withdraws the first; its link stops working', async () => {
    const again = await people.hr.client.post(`${O()}/employees/${employeeId}/invitations`, {});
    assert.equal(again.status, 201);
    await runWorker();
    const mails = await invitationsTo(people.worker.email);
    assert.equal(mails.length, 2);
    assert.equal((await people.worker.client.post('/api/v1/me/invitations/accept', { token })).status, 400, 'the first link is dead');
    token = tokenIn(mails[1].text);
    const list = (await people.hr.client.get(`${O()}/invitations?employeeId=${employeeId}`)).body.data;
    assert.deepEqual(list.map((i) => i.status), ['sent', 'withdrawn']);
  });

  test('accepting needs a session; it creates a claim that grants nothing yet', async () => {
    assert.equal((await api.client().post('/api/v1/me/invitations/accept', { token })).status, 401);
    const r = await people.worker.client.post('/api/v1/me/invitations/accept', { token });
    assert.equal(r.status, 201);
    linkId = r.body.data.id;
    assert.deepEqual([r.body.data.status, r.body.data.organisationName, r.body.data.employee], ['claimed', 'SYNTHETIC Employer Pty Ltd', null]);
    assert.equal((await people.worker.client.post('/api/v1/me/invitations/accept', { token })).status, 400, 'single use');
    const mine = (await people.worker.client.get('/api/v1/me/employment-links')).body.data;
    assert.deepEqual(mine.map((l) => [l.status, l.employee, l.employments.length]), [['claimed', null, 0]]);
    // The organisation's API stays closed to the person.
    assert.equal((await people.worker.client.get(`${O()}/employees/${employeeId}`)).status, 404);
    assert.equal((await people.worker.client.get(`${O()}`)).status, 404);
  });

  test('the employer is notified and sees who claimed; payroll can see but not decide', async () => {
    await runWorker();
    for (const p of [people.owner, people.hr]) {
      const n = (await notificationsOf(p)).find((x) => x.kind === 'workforce.claim_submitted');
      assert.equal(n?.title, 'Synthetic worker claims an employee record at SYNTHETIC Employer Pty Ltd');
      assert.equal(n.link, `/portal/#/o/${orgId}/people`);
    }
    assert.ok(!(await notificationsOf(people.payroll)).some((x) => x.kind === 'workforce.claim_submitted'), 'payroll lacks employees.manage');
    assert.ok((await mailTo(people.hr.email)).some((m) => m.subject.includes('claims an employee record')));
    const links = (await people.payroll.client.get(`${O()}/employment-links?status=claimed`)).body.data;
    assert.equal(links.length, 1);
    assert.deepEqual(links[0].claimant, { displayName: 'Synthetic worker', email: people.worker.email, accountClosed: false, emailVerified: true });
    assert.equal(links[0].employee.familyName, 'Workr');
    assert.equal((await people.payroll.client.post(`${O()}/employment-links/${linkId}/verify`, {})).status, 403);
    assert.equal((await people.hr.client.post(`${O()}/employment-links/${linkId}/reject`, {})).status, 400, 'a reason is needed');
  });

  test('a member verifies; the person now sees their own record and employments, and nothing else', async () => {
    const r = await people.hr.client.post(`${O()}/employment-links/${linkId}/verify`, { note: 'SYNTHETIC: checked in person' });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.decidedBy, people.hr.user.id);
    assert.equal((await people.hr.client.post(`${O()}/employment-links/${linkId}/verify`, {})).status, 409, 'already decided');
    const [mine] = (await people.worker.client.get('/api/v1/me/employment-links')).body.data;
    assert.equal(mine.status, 'verified');
    assert.equal(mine.employee.familyName, 'Workr');
    assert.deepEqual(mine.employments.map((e) => [e.employmentType, e.startDate]), [['casual', '2026-02-02']]);
    assert.equal((await people.worker.client.get(`${O()}/employees`)).status, 404, 'still not a member');
    await runWorker();
    assert.ok((await notificationsOf(people.worker)).some((n) => n.kind === 'workforce.claim_decided' && n.title === 'SYNTHETIC Employer Pty Ltd verified your employment'));
    const events = await q("SELECT action FROM audit.events WHERE organisation_id = $1 AND target_id = $2 ORDER BY id", [orgId, linkId]);
    assert.deepEqual(events.map((e) => e.action), ['employment_link.claimed', 'employment_link.verified']);
  });
});

describe('change requests', () => {
  test('the person asks; the employer accepts; the record changes and history keeps the old value', async () => {
    const bad = await people.worker.client.post(`/api/v1/me/employment-links/${linkId}/change-requests`, { field: 'family_name', reason: 'x' });
    assert.equal(bad.status, 400, 'a new value is needed');
    const r = await people.worker.client.post(`/api/v1/me/employment-links/${linkId}/change-requests`, { field: 'family_name', proposedValue: 'Worker', reason: 'SYNTHETIC: my name is misspelt' });
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.data.currentValue, r.body.data.proposedValue, r.body.data.status], ['Workr', 'Worker', 'open']);
    await runWorker();
    assert.ok((await notificationsOf(people.hr)).some((n) => n.kind === 'workforce.change_request_submitted'));
    const listed = (await people.payroll.client.get(`${O()}/change-requests?status=open`)).body.data;
    assert.equal(listed[0].requester.displayName, 'Synthetic worker');
    assert.equal((await people.hr.client.post(`${O()}/change-requests/${r.body.data.id}/decline`, {})).status, 400);
    const done = await people.hr.client.post(`${O()}/change-requests/${r.body.data.id}/accept`, {});
    assert.equal(done.status, 200);
    assert.equal((await people.hr.client.get(`${O()}/employees/${employeeId}`)).body.data.familyName, 'Worker');
    const history = await q("SELECT old_data->>'family_name' AS old, new_data->>'family_name' AS new FROM audit.row_changes WHERE row_id = $1 AND 'family_name' = ANY(changed_fields)", [employeeId]);
    assert.deepEqual(history, [{ old: 'Workr', new: 'Worker' }]);
    await runWorker();
    assert.ok((await notificationsOf(people.worker)).some((n) => n.title === 'SYNTHETIC Employer Pty Ltd accepted your correction request'));
    const other = await people.worker.client.post(`/api/v1/me/employment-links/${linkId}/change-requests`, { field: 'other', reason: 'SYNTHETIC: my start date is wrong' });
    assert.equal((await people.worker.client.post(`/api/v1/me/change-requests/${other.body.data.id}/withdraw`)).body.data.status, 'withdrawn');
    assert.deepEqual((await people.worker.client.get('/api/v1/me/change-requests')).body.data.map((c) => c.status), ['withdrawn', 'accepted']);
  });
});

describe('qualifications, evidence and shares', () => {
  let qualificationId;
  let evidenceId;
  let shareId;
  const PDF = Buffer.from('%PDF-1.4\n% SYNTHETIC certificate\n%%EOF\n');

  const upload = (p, body, { type = 'application/pdf', description = 'SYNTHETIC certificate', qualification } = {}) => fetch(
    `${api.baseUrl}/api/v1/me/evidence?description=${encodeURIComponent(description)}${qualification ? `&qualificationId=${qualification}` : ''}`,
    { method: 'POST', headers: { cookie: p.client.cookie, 'x-csrf-token': p.client.csrf, 'content-type': type, 'x-filename': 'cert.pdf' }, body },
  );

  test('the person records a qualification and uploads checked evidence', async () => {
    const qr = await people.worker.client.post('/api/v1/me/qualifications', { title: 'SYNTHETIC Certificate III', issuer: 'SYNTHETIC RTO', aqfLevel: 3, awardedOn: '2025-06-30' });
    assert.equal(qr.status, 201);
    qualificationId = qr.body.data.id;
    assert.equal((await people.worker.client.post('/api/v1/me/qualifications', { title: 'x', awardedOn: '2025-06-30', expiresOn: '2025-01-01' })).status, 400);
    assert.equal((await upload(people.worker, Buffer.from('not a pdf'))).status, 400, 'bytes must match the type');
    assert.equal((await upload(people.worker, PDF, { type: 'text/html' })).status, 400, 'type not accepted');
    assert.equal((await upload(people.worker, Buffer.alloc(70000, 'a'), { type: 'text/plain' })).status, 413, 'too large');
    const r = await upload(people.worker, PDF, { qualification: qualificationId });
    assert.equal(r.status, 201);
    evidenceId = (await r.json()).data.id;
    const got = await fetch(`${api.baseUrl}/api/v1/me/evidence/${evidenceId}/content`, { headers: { cookie: people.worker.client.cookie } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PDF);
    assert.equal((await fetch(`${api.baseUrl}/api/v1/me/evidence/${evidenceId}/content`, { headers: { cookie: people.stranger.client.cookie } })).status, 404);
  });

  test('shared over the verified link, the employer can list and open it, and it is audited', async () => {
    assert.equal((await people.hr.client.get(`${O()}/shared-evidence`)).body.data.length, 0);
    const s = await people.worker.client.post(`/api/v1/me/evidence/${evidenceId}/shares`, { linkId });
    assert.equal(s.status, 201);
    shareId = s.body.data.id;
    assert.equal(s.body.data.effective, true);
    assert.equal((await people.worker.client.post(`/api/v1/me/evidence/${evidenceId}/shares`, { linkId })).status, 409, 'already shared');
    const listed = (await people.payroll.client.get(`${O()}/shared-evidence`)).body.data;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].qualification.title, 'SYNTHETIC Certificate III');
    assert.equal(listed[0].ownerName, 'Synthetic worker');
    const content = await fetch(`${api.baseUrl}${O()}/shared-evidence/${shareId}/content`, { headers: { cookie: people.payroll.client.cookie } });
    assert.equal(content.status, 200);
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), PDF);
    // The view is audited in the request's transaction, which commits just after the file has streamed.
    let viewed = 0;
    for (let i = 0; i < 20 && !viewed; i++) {
      viewed = (await q("SELECT count(*)::int AS n FROM audit.events WHERE action = 'evidence.viewed' AND actor_user_id = $1", [people.payroll.user.id]))[0].n;
      if (!viewed) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(viewed, 1);
    assert.equal((await people.stranger.client.get(`${O()}/shared-evidence`)).status, 404);
    await runWorker();
    assert.ok((await notificationsOf(people.payroll)).some((n) => n.kind === 'personal.evidence_shared'), 'employees.read is enough to be told');
  });

  test('withdrawing the share closes it at once', async () => {
    assert.equal((await people.worker.client.post(`/api/v1/me/evidence-shares/${shareId}/revoke`)).status, 200);
    assert.equal((await people.worker.client.post(`/api/v1/me/evidence-shares/${shareId}/revoke`)).status, 409);
    assert.equal((await fetch(`${api.baseUrl}${O()}/shared-evidence/${shareId}/content`, { headers: { cookie: people.hr.client.cookie } })).status, 404);
    shareId = (await people.worker.client.post(`/api/v1/me/evidence/${evidenceId}/shares`, { linkId })).body.data.id;
  });

  test('leaving the employer: their access ends, every personal record stays', async () => {
    const r = await people.worker.client.post(`/api/v1/me/employment-links/${linkId}/leave`);
    assert.deepEqual([r.body.data.status, r.body.data.closedByYou], ['ended', true]);
    assert.equal((await people.hr.client.get(`${O()}/shared-evidence`)).body.data.length, 0);
    assert.equal((await fetch(`${api.baseUrl}${O()}/shared-evidence/${shareId}/content`, { headers: { cookie: people.hr.client.cookie } })).status, 404);
    const [mine] = (await people.worker.client.get('/api/v1/me/employment-links')).body.data;
    assert.deepEqual([mine.status, mine.employee, mine.organisationName], ['ended', null, 'SYNTHETIC Employer Pty Ltd']);
    assert.equal((await people.worker.client.get('/api/v1/me/qualifications')).body.data.length, 1);
    const evidence = (await people.worker.client.get('/api/v1/me/evidence')).body.data;
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].shares[0].effective, false);
    assert.ok(evidence[0].shares.every((x) => x.revokedAt), 'leaving withdraws the shares explicitly');
    assert.equal((await fetch(`${api.baseUrl}/api/v1/me/evidence/${evidenceId}/content`, { headers: { cookie: people.worker.client.cookie } })).status, 200);
    assert.equal((await people.hr.client.get(`${O()}/employees/${employeeId}`)).body.data.familyName, 'Worker', 'the employer keeps its record');
    assert.equal((await people.worker.client.post(`/api/v1/me/evidence/${evidenceId}/shares`, { linkId })).status, 409, 'no sharing over an ended link');
    await runWorker();
    assert.ok((await notificationsOf(people.hr)).some((n) => n.kind === 'workforce.link_left' && n.title === 'Synthetic worker ended their link with SYNTHETIC Employer Pty Ltd'));
  });

  test('a new invitation can follow an ended link; the employer can end a link, with a reason', async () => {
    assert.equal((await people.hr.client.post(`${O()}/employees/${employeeId}/invitations`, {})).status, 201);
    await runWorker();
    const token = tokenIn((await invitationsTo(people.worker.email)).at(-1).text);
    const link = (await people.worker.client.post('/api/v1/me/invitations/accept', { token })).body.data;
    assert.equal((await people.hr.client.post(`${O()}/employees/${employeeId}/invitations`, {})).status, 409, 'claimed: no new invitation');
    await people.owner.client.post(`${O()}/employment-links/${link.id}/verify`, {});
    assert.equal((await people.hr.client.post(`${O()}/employment-links/${link.id}/end`, {})).status, 400);
    const ended = await people.hr.client.post(`${O()}/employment-links/${link.id}/end`, { note: 'SYNTHETIC: employment finished' });
    assert.deepEqual([ended.body.data.status, ended.body.data.closeNote], ['ended', 'SYNTHETIC: employment finished']);
    await runWorker();
    assert.ok((await notificationsOf(people.worker)).some((n) => n.kind === 'workforce.link_ended'));
  });
});
