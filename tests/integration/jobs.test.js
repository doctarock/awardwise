import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '#platform/db.js';
import { claimJobs, completeJob, enqueueJob, failJob, PermanentJobError, recoverStaleJobs } from '#platform/jobs.js';
import { createSubscriptions, dispatchOutbox, recordEvent } from '#platform/outbox.js';
import { createLogger } from '#platform/logger.js';
import { createWorker } from '#platform/worker-runtime.js';
import { appPool, ownerPool, resetTestDatabase, truncatePlatformTables } from '../helpers/db.js';

let pool;
const silent = createLogger({ level: 'silent' });

before(async () => {
  await resetTestDatabase();
  pool = appPool(10);
});
beforeEach(truncatePlatformTables);
after(() => pool.end());

const jobRow = async (id) => (await pool.query('SELECT * FROM platform.jobs WHERE id = $1', [id])).rows[0];

test('enqueue with an idempotency key returns the existing job', async () => {
  const a = await enqueueJob(pool, { type: 'ingest.fetch', idempotencyKey: 'src-1', payload: { n: 1 } });
  const b = await enqueueJob(pool, { type: 'ingest.fetch', idempotencyKey: 'src-1', payload: { n: 2 } });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(a.job.id, b.job.id);
  assert.deepEqual(b.job.payload, { n: 1 });
  // Same key, different job type: independent.
  const c = await enqueueJob(pool, { type: 'ingest.parse', idempotencyKey: 'src-1' });
  assert.equal(c.created, true);
  // Still deduplicated after the original job completed.
  const [claimed] = await claimJobs(pool, { workerId: 'w', limit: 1 });
  await completeJob(pool, claimed, 'w');
  assert.equal((await enqueueJob(pool, { type: claimed.job_type, idempotencyKey: 'src-1' })).created, false);
});

test('concurrent enqueues with the same key create exactly one job', async () => {
  const results = await Promise.all(
    Array.from({ length: 10 }, () => enqueueJob(pool, { type: 'ingest.fetch', idempotencyKey: 'race' })),
  );
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(new Set(results.map((r) => r.job.id)).size, 1);
});

test('invalid job types are rejected before reaching the database', async () => {
  await assert.rejects(enqueueJob(pool, { type: 'Bad Type' }), /Invalid job type/);
});

test('concurrent workers never claim the same job', async () => {
  for (let i = 0; i < 20; i++) await enqueueJob(pool, { type: 'platform.noop' });
  const batches = await Promise.all(
    ['w1', 'w2', 'w3', 'w4'].map((workerId) => claimJobs(pool, { workerId, limit: 10 })),
  );
  const ids = batches.flat().map((j) => j.id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, 20);
});

test('claims respect queue, run_at and priority', async () => {
  const later = await enqueueJob(pool, { type: 'platform.noop', runAt: new Date(Date.now() + 60_000) });
  await enqueueJob(pool, { type: 'platform.noop', queue: 'other' });
  const low = await enqueueJob(pool, { type: 'platform.noop', priority: 0 });
  const high = await enqueueJob(pool, { type: 'platform.noop', priority: 10 });
  const claimed = await claimJobs(pool, { workerId: 'w', queues: ['default'], limit: 10 });
  assert.deepEqual(claimed.map((j) => j.id), [high.job.id, low.job.id]);
  assert.equal((await jobRow(later.job.id)).status, 'pending');
  assert.equal(claimed[0].status, 'running');
  assert.equal(claimed[0].attempts, 1);
});

test('completion requires the claiming worker', async () => {
  await enqueueJob(pool, { type: 'platform.noop' });
  const [job] = await claimJobs(pool, { workerId: 'w1' });
  assert.equal(await completeJob(pool, job, 'intruder'), false);
  assert.equal(await completeJob(pool, job, 'w1', { done: true }), true);
  const row = await jobRow(job.id);
  assert.equal(row.status, 'succeeded');
  assert.deepEqual(row.result, { done: true });
  assert.equal(row.locked_by, null);
});

test('failures retry with backoff, then go dead after max attempts', async () => {
  const { job } = await enqueueJob(pool, { type: 'platform.noop', maxAttempts: 2 });
  let [claimed] = await claimJobs(pool, { workerId: 'w' });
  assert.equal(await failJob(pool, claimed, 'w', new Error('transient'), { backoff: () => 0 }), 'pending');
  let row = await jobRow(job.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.last_error, 'Error: transient');

  [claimed] = await claimJobs(pool, { workerId: 'w' });
  assert.equal(claimed.attempts, 2);
  assert.equal(await failJob(pool, claimed, 'w', new Error('again')), 'dead');
  row = await jobRow(job.id);
  assert.equal(row.status, 'dead');
  assert.ok(row.completed_at);
});

test('retry delay is applied to run_at', async () => {
  await enqueueJob(pool, { type: 'platform.noop' });
  const [claimed] = await claimJobs(pool, { workerId: 'w' });
  await failJob(pool, claimed, 'w', new Error('x'), { backoff: () => 60_000 });
  assert.deepEqual(await claimJobs(pool, { workerId: 'w' }), [], 'not runnable until backoff elapses');
});

test('permanent errors skip remaining retries', async () => {
  const { job } = await enqueueJob(pool, { type: 'platform.noop', maxAttempts: 10 });
  const [claimed] = await claimJobs(pool, { workerId: 'w' });
  assert.equal(await failJob(pool, claimed, 'w', new PermanentJobError('bad input')), 'dead');
  assert.equal((await jobRow(job.id)).attempts, 1);
});

test('expired locks are recovered; exhausted jobs go dead', async () => {
  const a = await enqueueJob(pool, { type: 'platform.noop', maxAttempts: 3 });
  const b = await enqueueJob(pool, { type: 'platform.noop', maxAttempts: 1 });
  await claimJobs(pool, { workerId: 'crashed', limit: 2, lockTimeoutMs: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await recoverStaleJobs(pool), 2);
  assert.equal((await jobRow(a.job.id)).status, 'pending');
  assert.equal((await jobRow(b.job.id)).status, 'dead');
});

test('outbox events exist only if their transaction commits', async () => {
  await withTransaction(pool, (c) => recordEvent(c, { aggregateType: 'test', aggregateId: '1', eventType: 'test.committed' }));
  await assert.rejects(
    withTransaction(pool, async (c) => {
      await recordEvent(c, { aggregateType: 'test', aggregateId: '2', eventType: 'test.rolled_back' });
      throw new Error('abort');
    }),
  );
  const { rows } = await pool.query('SELECT event_type FROM platform.outbox_events');
  assert.deepEqual(rows.map((r) => r.event_type), ['test.committed']);
  await assert.rejects(withTransaction(pool, (c) => recordEvent(c, { aggregateType: 't', aggregateId: '1', eventType: 'noDot' })), /Invalid event type/);
});

test('outbox dispatch creates one job per subscriber exactly once', async () => {
  const subs = createSubscriptions({ 'test.happened': ['test.react_a', 'test.react_b'] });
  await withTransaction(pool, async (c) => {
    await recordEvent(c, { aggregateType: 'test', aggregateId: '1', eventType: 'test.happened' });
    await recordEvent(c, { aggregateType: 'test', aggregateId: '2', eventType: 'test.unsubscribed' });
  });
  const [n1, n2] = await Promise.all([dispatchOutbox(pool, subs), dispatchOutbox(pool, subs)]);
  assert.equal(n1 + n2, 2);
  assert.equal(await dispatchOutbox(pool, subs), 0);
  const { rows } = await pool.query('SELECT job_type, idempotency_key FROM platform.jobs ORDER BY job_type');
  assert.deepEqual(rows.map((r) => r.job_type), ['test.react_a', 'test.react_b']);
  assert.ok(rows.every((r) => r.idempotency_key.startsWith('outbox:')));
  const undispatched = await pool.query('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL');
  assert.equal(undispatched.rows[0].n, 0);
});

test('worker runtime processes events through to completed jobs', async () => {
  const seen = [];
  const worker = createWorker({
    pool,
    logger: silent,
    workerId: 'test-worker',
    subscriptions: createSubscriptions({ 'test.happened': ['test.handle'] }),
    handlers: {
      'test.handle': async ({ job }) => {
        seen.push(job.payload.aggregateId);
        return { handled: true };
      },
    },
  });
  await withTransaction(pool, (c) => recordEvent(c, { aggregateType: 'thing', aggregateId: 'abc', eventType: 'test.happened' }));
  await worker.tick();
  await worker.drain();
  assert.deepEqual(seen, ['abc']);
  const { rows } = await pool.query("SELECT status, result FROM platform.jobs WHERE job_type = 'test.handle'");
  assert.deepEqual(rows, [{ status: 'succeeded', result: { handled: true } }]);
});

test('worker marks jobs without a handler as dead and retries thrown errors', async () => {
  const worker = createWorker({
    pool,
    logger: silent,
    workerId: 'w',
    subscriptions: createSubscriptions(),
    handlers: { 'test.flaky': async () => { throw new Error('flaky'); } },
  });
  const orphan = await enqueueJob(pool, { type: 'test.unhandled' });
  const flaky = await enqueueJob(pool, { type: 'test.flaky', maxAttempts: 3 });
  await worker.tick();
  await worker.drain();
  const o = await jobRow(orphan.job.id);
  assert.equal(o.status, 'dead');
  assert.match(o.last_error, /No handler registered/);
  const f = await jobRow(flaky.job.id);
  assert.equal(f.status, 'pending');
  assert.equal(f.attempts, 1);
});

test('worker start/stop loop runs jobs and shuts down cleanly', async () => {
  let ran = 0;
  const worker = createWorker({
    pool,
    logger: silent,
    workerId: 'loop',
    pollIntervalMs: 20,
    subscriptions: createSubscriptions(),
    handlers: { 'platform.noop': async () => { ran++; } },
  });
  for (let i = 0; i < 5; i++) await enqueueJob(pool, { type: 'platform.noop' });
  worker.start();
  const deadline = Date.now() + 5000;
  while (ran < 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  await worker.stop(1000);
  assert.equal(ran, 5);
});

test('the owner helper pool is distinct from the app role', async () => {
  const owner = ownerPool();
  try {
    const { rows } = await owner.query('SELECT current_user AS u');
    assert.notEqual(rows[0].u, 'awardwise_app');
  } finally {
    await owner.end();
  }
});
