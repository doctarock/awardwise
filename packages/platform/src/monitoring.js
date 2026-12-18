/**
 * Monitoring (ADR-0031): error reports, worker check-ins and the status that
 * staff and an external monitor read.
 *
 * An error report records where AwardWise failed and never what it was
 * working on. Messages can quote personal data (a database error names the
 * duplicate email address), so only the error's name and code and the
 * AwardWise source lines it passed through are kept. The message stays in the
 * logs, found by the request id.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const ERROR_KINDS = ['request', 'job', 'task', 'worker', 'process'];

const MAX_FRAMES = 8;
const NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const FUNCTION_NAME = /^[A-Za-z0-9_$.<> ]{1,100}$/;
const FRAME = /^\s*at (?:(.+?) \()?((?:file:\/\/\/?)?(?:[A-Za-z]:)?[^():]+):(\d+):\d+\)?\s*$/;

/** The innermost cause: a wrapped database error says more than its wrapper. */
function rootCause(err) {
  let e = err;
  for (let i = 0; i < 5 && e?.cause instanceof Error; i++) e = e.cause;
  return e;
}

/**
 * AwardWise's own stack frames, newest first, as "relative/path.js:line function".
 * Frames from Node itself and from dependencies are left out.
 */
export function appFrames(stack, root = APP_ROOT) {
  if (typeof stack !== 'string') return [];
  const base = path.resolve(root);
  const out = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = FRAME.exec(line);
    if (!m) continue;
    let file = m[2];
    if (file.startsWith('file://')) {
      try { file = fileURLToPath(file); } catch { continue; }
    }
    if (!path.isAbsolute(file)) continue;
    const rel = path.relative(base, path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const posix = rel.split(path.sep).join('/');
    if (posix.split('/').includes('node_modules')) continue;
    const fn = m[1]?.replace(/^async /, '').trim();
    out.push(`${posix}:${m[3]}${fn && FUNCTION_NAME.test(fn) ? ` ${fn}` : ''}`);
    if (out.length === MAX_FRAMES) break;
  }
  return out;
}

/**
 * What is kept about a failure. The fingerprint leaves out line numbers, so
 * the same failure stays one report when unrelated lines move.
 */
export function describeFailure({ service, kind, location, err, root = APP_ROOT }) {
  if (!ERROR_KINDS.includes(kind)) throw new Error(`Unknown error kind: ${kind}`);
  const cause = rootCause(err);
  const isError = cause instanceof Error;
  const errorName = isError && NAME.test(cause.name ?? '') ? cause.name : isError ? 'Error' : 'NonError';
  const rawCode = isError ? cause.code : undefined;
  const errorCode = rawCode !== undefined && CODE.test(String(rawCode)) ? String(rawCode) : null;
  let frames = isError ? appFrames(cause.stack, root) : [];
  if (!frames.length && err instanceof Error && err !== cause) frames = appFrames(err.stack, root);
  const where = String(location ?? 'unknown').replace(/[^\x20-\x7e]/g, '?').slice(0, 200) || 'unknown';
  const shape = frames.slice(0, 4).map((f) => f.replace(/:\d+/, ''));
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([service, kind, where, errorName, errorCode, shape]))
    .digest('hex');
  return { fingerprint, service, kind, location: where, errorName, errorCode, frames };
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Collects failures in memory and writes them every few seconds, so a burst
 * of the same failure is one write and never slows a request. Recording never
 * throws. If the database is unreachable, counts are kept (up to a limit) and
 * written later.
 *
 * @param {{ pool: import('pg').Pool, logger: object, service: 'api'|'worker', version?: string,
 *           flushIntervalMs?: number, maxPending?: number, root?: string }} opts
 */
export function createErrorReporter({ pool, logger, service, version = null, flushIntervalMs = 5_000, maxPending = 200, root = APP_ROOT }) {
  const pending = new Map();
  let dropped = 0;
  let flushing = null;
  let warned = false;
  const timer = setInterval(() => { flush(); }, flushIntervalMs);
  timer.unref();

  function report({ kind, location, err, requestId }) {
    try {
      const failure = describeFailure({ service, kind, location, err, root });
      const now = new Date();
      const entry = pending.get(failure.fingerprint);
      const rid = typeof requestId === 'string' && REQUEST_ID.test(requestId) ? requestId : null;
      if (entry) {
        entry.count++;
        entry.lastAt = now;
        entry.requestId = rid ?? entry.requestId;
        entry.frames = failure.frames;
      } else if (pending.size < maxPending) {
        pending.set(failure.fingerprint, { ...failure, count: 1, firstAt: now, lastAt: now, requestId: rid });
      } else {
        dropped++;
      }
    } catch (e) {
      logger.warn('could not record an error report', { err: { name: e?.name, message: e?.message } });
    }
  }

  /** Put back what could not be written, merged with anything recorded since. */
  function restore(entries) {
    for (const r of entries) {
      const e = pending.get(r.fingerprint);
      if (e) {
        e.count += r.count;
        if (r.firstAt < e.firstAt) e.firstAt = r.firstAt;
        e.requestId = e.requestId ?? r.requestId;
      } else if (pending.size < maxPending) pending.set(r.fingerprint, r);
      else dropped += r.count;
    }
  }

  async function write() {
    const batch = [...pending.values()];
    pending.clear();
    let i = 0;
    try {
      for (; i < batch.length; i++) await insert(batch[i]);
    } catch (e) {
      restore(batch.slice(i));
      throw e;
    }
    if (dropped) {
      logger.warn('error reports dropped: too many kinds of failure at once', { count: dropped });
      dropped = 0;
    }
    warned = false;
  }

  function insert(r) {
    return pool.query(
        `INSERT INTO platform.error_reports AS r
           (fingerprint, service, kind, location, error_name, error_code, frames, occurrences, first_seen_at, last_seen_at, last_request_id, last_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (fingerprint) DO UPDATE SET
           occurrences     = r.occurrences + EXCLUDED.occurrences,
           last_seen_at    = greatest(r.last_seen_at, EXCLUDED.last_seen_at),
           frames          = EXCLUDED.frames,
           last_request_id = coalesce(EXCLUDED.last_request_id, r.last_request_id),
           last_version    = coalesce(EXCLUDED.last_version, r.last_version),
           reopened_at     = CASE WHEN r.resolved_at IS NOT NULL THEN now() ELSE r.reopened_at END,
           resolved_at     = NULL,
           resolved_by     = NULL`,
        [r.fingerprint, r.service, r.kind, r.location, r.errorName, r.errorCode, r.frames, r.count, r.firstAt, r.lastAt, r.requestId, version],
    );
  }

  /** Write what has been collected. Never throws. */
  function flush() {
    if (flushing) return flushing;
    if (!pending.size && !dropped) return Promise.resolve();
    flushing = write()
      .catch((e) => {
        if (!warned) logger.warn('could not write error reports; keeping them for later', { err: { name: e?.name, code: e?.code } });
        warned = true;
      })
      .finally(() => { flushing = null; });
    return flushing;
  }

  return {
    report,
    flush,
    pendingCount: () => pending.size,
    /** Stop the timer and write what is left, waiting at most `timeoutMs`. */
    async stop(timeoutMs = 2_000) {
      clearInterval(timer);
      let t;
      await Promise.race([flush(), new Promise((r) => { t = setTimeout(r, timeoutMs); })]);
      clearTimeout(t);
    },
  };
}

export async function recordHeartbeat(pool, { workerId, queues, version = null }) {
  await pool.query(
    `INSERT INTO platform.worker_heartbeats (worker_id, queues, version) VALUES ($1, $2, $3)
     ON CONFLICT (worker_id) DO UPDATE SET queues = EXCLUDED.queues, version = EXCLUDED.version, seen_at = now()`,
    [workerId, queues, version],
  );
  // Rows of workers that stopped without removing theirs.
  await pool.query("DELETE FROM platform.worker_heartbeats WHERE seen_at < now() - interval '7 days'");
}

export async function removeHeartbeat(pool, workerId) {
  await pool.query('DELETE FROM platform.worker_heartbeats WHERE worker_id = $1', [workerId]);
}

export function monitorThresholds(config) {
  return {
    workerStaleSeconds: config.MONITOR_WORKER_STALE_SECONDS ?? 120,
    queueDelayMinutes: config.MONITOR_QUEUE_DELAY_MINUTES ?? 15,
    errorWindowHours: config.MONITOR_ERROR_WINDOW_HOURS ?? 24,
  };
}

/**
 * The state of the worker, the queue and recent failures.
 * `checks` is what an external monitor sees; the rest is for staff.
 */
export async function operationalStatus(db, config) {
  const t = monitorThresholds(config);
  const workers = (await db.query(
    `SELECT worker_id, queues, version, started_at, seen_at,
            seen_at >= now() - make_interval(secs => $1) AS current
       FROM platform.worker_heartbeats ORDER BY seen_at DESC LIMIT 100`,
    [t.workerStaleSeconds],
  )).rows;
  const served = [...new Set(workers.filter((w) => w.current).flatMap((w) => w.queues))];
  const queues = (await db.query(
    `SELECT queue,
            count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'running')::int AS running,
            count(*) FILTER (WHERE status = 'pending' AND run_at < now() - make_interval(mins => $1))::int AS overdue,
            extract(epoch FROM now() - min(run_at) FILTER (WHERE status = 'pending' AND run_at <= now()))::int AS oldest_waiting_seconds
       FROM platform.jobs WHERE status IN ('pending', 'running') GROUP BY queue ORDER BY queue`,
    [t.queueDelayMinutes],
  )).rows.map((q) => ({ ...q, served: served.includes(q.queue) }));
  const outbox = (await db.query(
    `SELECT count(*)::int AS undispatched,
            count(*) FILTER (WHERE occurred_at < now() - make_interval(mins => $1))::int AS overdue,
            extract(epoch FROM now() - min(occurred_at))::int AS oldest_seconds
       FROM platform.outbox_events WHERE dispatched_at IS NULL`,
    [t.queueDelayMinutes],
  )).rows[0];
  const failedJobs = (await db.query(
    `SELECT job_type, count(*)::int AS count, max(completed_at) AS last_at
       FROM platform.jobs WHERE status = 'dead' AND completed_at >= now() - interval '7 days'
      GROUP BY job_type ORDER BY max(completed_at) DESC`,
  )).rows;
  const errors = (await db.query(
    `SELECT count(*)::int AS open,
            count(*) FILTER (WHERE last_seen_at >= now() - make_interval(hours => $1))::int AS recent
       FROM platform.error_reports WHERE resolved_at IS NULL`,
    [t.errorWindowHours],
  )).rows[0];

  const checks = {
    worker: served.length ? 'ok' : 'problem',
    queue: queues.some((q) => q.served && q.overdue > 0) || outbox.overdue > 0 ? 'problem' : 'ok',
    errors: errors.recent > 0 ? 'problem' : 'ok',
  };
  return { checks, thresholds: t, workers, queues, outbox, failedJobs, errors };
}
