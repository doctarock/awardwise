/**
 * Monitoring (ADR-0031): error reports from requests and jobs, worker
 * check-ins, the uptime monitor's checks and the staff operations view.
 * All data is SYNTHETIC.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '#platform/logger.js';
import { createErrorReporter, recordHeartbeat } from '#platform/monitoring.js';
import { enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { createSubscriptions } from '#platform/outbox.js';
import { createWorker } from '#platform/worker-runtime.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const TOKEN = 'synthetic-monitor-token-0123456789abcdef';
const SECRET = 'person@example.test';
const silent = createLogger({ level: 'silent' });
const A = '/api/v1/admin/operations';

let pool;
let owner;
let api;
let off;

async function person(role) {
  const c = api.client();
  const user = await c.register(`ops-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role]);
  return { client: c, user };
}

const checks = (token = TOKEN) => fetch(`${api.baseUrl}/health/checks`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const reports = async () => (await owner.query('SELECT * FROM platform.error_reports ORDER BY last_seen_at')).rows;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  owner = ownerPool();
  api = await startApi(pool, { MONITOR_TOKEN: TOKEN });
  off = await startApi(pool);
  // A route that fails the way a bug would, with personal data in its message.
  api.app.router.add('GET', '/api/v1/test/fails/:id', () => { throw new Error(`could not load ${SECRET}`); }, { auth: 'public' });
});
after(async () => {
  await api.stop();
  await off.stop();
  await owner.end();
  await pool.end();
});
beforeEach(async () => {
  await owner.query('TRUNCATE platform.error_reports, platform.worker_heartbeats, platform.jobs, platform.outbox_events');
});

test('a failing request becomes one report with a count, the route pattern and no message', async () => {
  const first = await fetch(`${api.baseUrl}/api/v1/test/fails/123`);
  assert.equal(first.status, 500);
  const body = await first.text();
  assert.ok(!body.includes(SECRET));
  const second = await fetch(`${api.baseUrl}/api/v1/test/fails/456`);
  await api.app.errorReporter.flush();

  const rows = await reports();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.service, 'api');
  assert.equal(r.kind, 'request');
  assert.equal(r.location, 'GET /api/v1/test/fails/:id');
  assert.equal(Number(r.occurrences), 2);
  assert.equal(r.error_name, 'Error');
  assert.equal(r.last_request_id, second.headers.get('x-request-id'));
  assert.equal(r.last_version, 'test');
  assert.ok(r.frames.some((f) => f.startsWith('tests/integration/monitoring.test.js:')), r.frames.join(', '));
  const stored = JSON.stringify(r);
  assert.ok(!stored.includes(SECRET) && !stored.includes('could not load') && !stored.includes('456'), stored);
});

test('ordinary refusals are not errors', async () => {
  const c = api.client();
  assert.equal((await c.get('/api/v1/identity/me')).status, 401);
  assert.equal((await c.get('/api/v1/no-such-thing')).status, 404);
  assert.equal((await c.post('/api/v1/identity/login', { email: 'x@example.test', password: 'wrong-password-1' })).status, 401);
  await api.app.errorReporter.flush();
  assert.equal((await reports()).length, 0);
});

test('the monitor check is off without a token, and refuses a wrong one', async () => {
  assert.equal((await fetch(`${off.baseUrl}/health/checks`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
  assert.equal((await checks(null)).status, 401);
  assert.equal((await checks(`${TOKEN}x`)).status, 401);
  const r = await fetch(`${api.baseUrl}/health/checks`, { headers: { authorization: TOKEN } });
  assert.equal(r.status, 401);
});

test('the monitor check reports a stopped worker, late jobs and recent errors', async () => {
  let r = await checks();
  assert.equal(r.status, 503);
  assert.deepEqual((await r.json()).data, { status: 'problem', checks: { database: 'ok', schema: 'ok', worker: 'problem', queue: 'ok', errors: 'ok' } });

  await recordHeartbeat(pool, { workerId: 'synthetic-worker', queues: ['default'], version: 'test' });
  r = await checks();
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data.status, 'ok');

  // A job in a queue no worker serves (the operator's) is not late.
  await enqueueJob(pool, { type: 'test.waiting', queue: 'operator', runAt: new Date(Date.now() - 3_600_000) });
  assert.equal((await checks()).status, 200);
  await enqueueJob(pool, { type: 'test.waiting', runAt: new Date(Date.now() - 3_600_000) });
  r = await checks();
  assert.equal((await r.json()).data.checks.queue, 'problem');
  await owner.query('TRUNCATE platform.jobs');

  // An event the worker has not passed on for too long.
  await owner.query("INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, occurred_at) VALUES ('thing', '1', 'test.happened', now() - interval '1 hour')");
  assert.equal((await (await checks()).json()).data.checks.queue, 'problem');
  await owner.query('TRUNCATE platform.outbox_events');

  // A worker that stopped checking in.
  await owner.query("UPDATE platform.worker_heartbeats SET seen_at = now() - interval '10 minutes'");
  assert.equal((await (await checks()).json()).data.checks.worker, 'problem');
  await recordHeartbeat(pool, { workerId: 'synthetic-worker', queues: ['default'] });

  await fetch(`${api.baseUrl}/api/v1/test/fails/1`);
  await api.app.errorReporter.flush();
  r = await checks();
  assert.equal(r.status, 503);
  assert.equal((await r.json()).data.checks.errors, 'problem');
  // Older than the window: no longer a problem, though still open.
  await owner.query("UPDATE platform.error_reports SET first_seen_at = now() - interval '2 days', last_seen_at = now() - interval '2 days'");
  assert.equal((await checks()).status, 200);
});

test('a job that gives up is reported; one that will retry is not', async () => {
  const reporter = createErrorReporter({ pool, logger: silent, service: 'worker', version: 'test', flushIntervalMs: 60_000 });
  const worker = createWorker({
    pool,
    logger: silent,
    workerId: 'synthetic-worker',
    subscriptions: createSubscriptions(),
    errorReporter: reporter,
    heartbeat: { version: 'test' },
    handlers: {
      'test.gives_up': async () => { throw new PermanentJobError(`no record for ${SECRET}`); },
      'test.retries': async () => { throw new Error('try later'); },
    },
  });
  await enqueueJob(pool, { type: 'test.gives_up' });
  await enqueueJob(pool, { type: 'test.retries', maxAttempts: 3 });
  await worker.tick();
  await worker.drain();
  const beat = (await owner.query('SELECT * FROM platform.worker_heartbeats')).rows;
  assert.equal(beat.length, 1);
  assert.deepEqual(beat[0].queues, ['default']);
  assert.equal(beat[0].version, 'test');

  await worker.stop();
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM platform.worker_heartbeats')).rows[0].n, 0, 'a clean stop removes the check-in');
  const rows = await reports();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].service, 'worker');
  assert.equal(rows[0].kind, 'job');
  assert.equal(rows[0].location, 'test.gives_up');
  assert.equal(rows[0].error_name, 'PermanentJobError');
  assert.ok(!JSON.stringify(rows[0]).includes(SECRET));
});

test('only platform administrators see operations, and resolving is audited and reopens on recurrence', async () => {
  const user = await person('user');
  const publisher = await person('kb_publisher');
  const admin = await person('platform_admin');
  assert.equal((await user.client.get(A)).status, 404);
  assert.equal((await publisher.client.get(A)).status, 403);
  assert.equal((await publisher.client.get(`${A}/errors`)).status, 403);

  await recordHeartbeat(pool, { workerId: 'synthetic-worker', queues: ['default', 'notify'], version: 'test' });
  await enqueueJob(pool, { type: 'test.waiting' });
  await fetch(`${api.baseUrl}/api/v1/test/fails/1`);
  await api.app.errorReporter.flush();

  const status = await admin.client.get(A);
  assert.equal(status.status, 200);
  const s = status.body.data;
  assert.deepEqual(s.checks, { worker: 'ok', queue: 'ok', errors: 'problem' });
  assert.equal(s.workers[0].workerId, 'synthetic-worker');
  assert.equal(s.workers[0].current, true);
  // Registering the people above queued their verification emails on 'notify'.
  assert.deepEqual(s.queues.filter((q) => q.queue === 'default').map((q) => [q.pending, q.served]), [[1, true]]);
  assert.deepEqual(s.errorReports, { open: 1, recent: 1 });

  const list = await admin.client.get(`${A}/errors`);
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  const report = list.body.data[0];
  assert.equal(report.location, 'GET /api/v1/test/fails/:id');
  assert.ok(!JSON.stringify(list.body).includes(SECRET));
  assert.equal((await admin.client.get(`${A}/errors?status=bogus`)).status, 400);

  assert.equal((await publisher.client.post(`${A}/errors/${report.id}/resolve`)).status, 403);
  const resolved = await admin.client.post(`${A}/errors/${report.id}/resolve`);
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.data.resolvedBy, admin.user.id);
  assert.equal((await admin.client.post(`${A}/errors/${report.id}/resolve`)).status, 200);
  const audits = await owner.query("SELECT * FROM audit.events WHERE action = 'operations.error_resolved'");
  assert.equal(audits.rows.length, 1, 'resolving twice is recorded once');
  assert.equal(audits.rows[0].target_id, report.id);
  assert.equal((await admin.client.get(`${A}/errors`)).body.data.length, 0);
  assert.equal((await admin.client.get(`${A}/errors?status=resolved`)).body.data.length, 1);
  assert.equal((await admin.client.post(`${A}/errors/00000000-0000-4000-8000-000000000000/resolve`)).status, 404);

  await fetch(`${api.baseUrl}/api/v1/test/fails/2`);
  await api.app.errorReporter.flush();
  const [again] = await reports();
  assert.equal(again.resolved_at, null);
  assert.ok(again.reopened_at);
  assert.equal(Number(again.occurrences), 2);
});
