/**
 * Worker runtime: polls the job queue, dispatches the outbox and recovers
 * stale locks. Domain modules contribute job handlers and event subscriptions;
 * the runtime itself knows nothing about the domain.
 */
import { claimJobs, completeJob, failJob, PermanentJobError, recoverStaleJobs } from './jobs.js';
import { dispatchOutbox } from './outbox.js';
import { HEARTBEAT_INTERVAL_MS, recordHeartbeat, removeHeartbeat } from './monitoring.js';

/**
 * @param {{
 *   pool: import('pg').Pool,
 *   logger: ReturnType<import('./logger.js').createLogger>,
 *   handlers: Record<string, (ctx: { job: object, pool: import('pg').Pool, log: object, signal: AbortSignal }) => Promise<unknown>>,
 *   subscriptions: ReturnType<import('./outbox.js').createSubscriptions>,
 *   workerId: string,
 *   queues?: string[],
 *   concurrency?: number,
 *   pollIntervalMs?: number,
 *   lockTimeoutMs?: number,
 *   staleCheckIntervalMs?: number,
 *   periodicTasks?: Array<{ name: string, intervalMs: number, run: (ctx: { pool: import('pg').Pool, log: object }) => Promise<void> }>,
 *   errorReporter?: ReturnType<import('./monitoring.js').createErrorReporter> | null,
 *   heartbeat?: { version?: string, intervalMs?: number } | null   check in while running (ADR-0031)
 * }} opts
 */
export function createWorker(opts) {
  const {
    pool,
    logger,
    handlers,
    subscriptions,
    workerId,
    queues = ['default'],
    concurrency = 4,
    pollIntervalMs = 1000,
    lockTimeoutMs = 300_000,
    staleCheckIntervalMs = 30_000,
    periodicTasks = [],
    errorReporter = null,
    heartbeat = null,
  } = opts;
  let lastHeartbeat = 0;
  // Periodic tasks run inside the poll loop. They must be safe to run from
  // several workers at once (use SKIP LOCKED / idempotency keys).
  const lastRun = new Map(periodicTasks.map((t) => [t.name, 0]));

  const inFlight = new Set();
  const abort = new AbortController();
  let running = false;
  let loopPromise = null;
  let lastStaleCheck = 0;
  let wake = null;

  async function runJob(job) {
    const log = logger.child({ jobId: job.id, jobType: job.job_type, attempt: job.attempts });
    const handler = handlers[job.job_type];
    const started = Date.now();
    try {
      if (!handler) throw new PermanentJobError(`No handler registered for job type ${job.job_type}`);
      const result = await handler({ job, pool, log, signal: abort.signal });
      await completeJob(pool, job, workerId, result ?? null);
      log.info('job succeeded', { durationMs: Date.now() - started });
    } catch (err) {
      const status = await failJob(pool, job, workerId, err).catch((e) => {
        log.error('could not record job failure', { err: e });
        return 'unknown';
      });
      // Retries are expected (a source asks to wait); a job that gives up is a failure.
      if (status === 'dead') errorReporter?.report({ kind: 'job', location: job.job_type, err });
      const level = status === 'dead' ? 'error' : 'warn';
      log[level]('job failed', { err: { name: err?.name, message: err?.message }, nextStatus: status, durationMs: Date.now() - started });
    }
  }

  /** One polling iteration. Exposed for tests. Returns the number of jobs started. */
  async function tick() {
    const now = Date.now();
    if (heartbeat && now - lastHeartbeat >= (heartbeat.intervalMs ?? HEARTBEAT_INTERVAL_MS)) {
      lastHeartbeat = now;
      await recordHeartbeat(pool, { workerId, queues, version: heartbeat.version ?? null }).catch((err) => {
        lastHeartbeat = 0;
        logger.warn('could not check in', { err: { name: err?.name, code: err?.code } });
      });
    }
    if (now - lastStaleCheck >= staleCheckIntervalMs) {
      lastStaleCheck = now;
      const recovered = await recoverStaleJobs(pool);
      if (recovered) logger.warn('recovered stale jobs', { count: recovered });
    }
    for (const task of periodicTasks) {
      if (now - lastRun.get(task.name) < task.intervalMs) continue;
      lastRun.set(task.name, now);
      try {
        await task.run({ pool, log: logger.child({ task: task.name }) });
      } catch (err) {
        errorReporter?.report({ kind: 'task', location: task.name, err });
        logger.error('periodic task failed', { task: task.name, err: { name: err?.name, message: err?.message } });
      }
    }
    await dispatchOutbox(pool, subscriptions);
    const capacity = concurrency - inFlight.size;
    if (capacity <= 0) return 0;
    const jobs = await claimJobs(pool, { workerId, queues, limit: capacity, lockTimeoutMs });
    for (const job of jobs) {
      const p = runJob(job).finally(() => {
        inFlight.delete(p);
        wake?.();
      });
      inFlight.add(p);
    }
    return jobs.length;
  }

  async function loop() {
    while (running) {
      let started = 0;
      try {
        started = await tick();
      } catch (err) {
        errorReporter?.report({ kind: 'worker', location: 'poll', err });
        logger.error('worker poll failed', { err });
      }
      if (!running) break;
      // Poll again immediately if we filled capacity, otherwise wait.
      if (started === 0 || inFlight.size >= concurrency) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, pollIntervalMs);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
      }
    }
  }

  return {
    tick,
    /** Wait for currently running jobs (tests). */
    drain: () => Promise.all([...inFlight]),
    start() {
      if (running) return;
      running = true;
      logger.info('worker started', { workerId, queues, concurrency });
      loopPromise = loop();
    },
    /** Stop polling and wait up to `timeoutMs` for in-flight jobs. */
    async stop(timeoutMs = 15_000) {
      running = false;
      wake?.();
      await loopPromise;
      let timer;
      const timedOut = await Promise.race([
        Promise.all([...inFlight]).then(() => false),
        new Promise((r) => (timer = setTimeout(() => r(true), timeoutMs))),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        // Signal handlers to abort; their locks will expire and the jobs will be retried.
        abort.abort();
        logger.warn('worker stopped with jobs still in flight', { count: inFlight.size });
      } else {
        logger.info('worker stopped', { workerId });
      }
      if (heartbeat) await removeHeartbeat(pool, workerId).catch(() => {});
      await errorReporter?.stop();
    },
  };
}
