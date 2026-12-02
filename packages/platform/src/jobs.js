/**
 * PostgreSQL-backed job queue.
 *
 * Semantics:
 * - At-least-once execution. Handlers MUST be idempotent.
 * - Enqueue is idempotent when an idempotency key is supplied: a second
 *   enqueue with the same (job_type, idempotency_key) returns the existing job
 *   regardless of its state. This is how ingestion avoids duplicate work.
 * - Claiming uses FOR UPDATE SKIP LOCKED, so many workers can poll safely.
 * - Failed jobs retry with exponential backoff until max_attempts, then become
 *   'dead' for operator review. A PermanentJobError skips remaining retries.
 *   An error carrying `retryAfterMs` (e.g. from an HTTP Retry-After header)
 *   delays the retry by at least that long, capped at 24 hours.
 * - A job whose lock expires (worker crashed) is returned to 'pending' by
 *   recoverStaleJobs, or marked 'dead' if it has no attempts left.
 *
 * Payloads should carry identifiers, not sensitive data. Error messages
 * stored in last_error are truncated and must not include payload contents.
 */

const MAX_RETRY_AFTER_MS = 86_400_000;

export class PermanentJobError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'PermanentJobError';
  }
}

const JOB_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const MAX_ERROR_LENGTH = 2000;

/** Queryable: a pg Pool or a PoolClient (so enqueue can join a caller's transaction). */

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {{ type: string, payload?: object, queue?: string, organisationId?: string|null,
 *           idempotencyKey?: string|null, runAt?: Date, priority?: number, maxAttempts?: number }} job
 * @returns {Promise<{ job: object, created: boolean }>}
 */
export async function enqueueJob(db, job) {
  if (!JOB_TYPE.test(job.type ?? '')) throw new Error(`Invalid job type: ${job.type}`);
  const params = [
    job.queue ?? 'default',
    job.type,
    JSON.stringify(job.payload ?? {}),
    job.organisationId ?? null,
    job.idempotencyKey ?? null,
    job.runAt ?? new Date(),
    job.priority ?? 0,
    job.maxAttempts ?? 5,
  ];
  const { rows } = await db.query(
    `INSERT INTO platform.jobs (queue, job_type, payload, organisation_id, idempotency_key, run_at, priority, max_attempts)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)
     ON CONFLICT (job_type, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING *`,
    params,
  );
  if (rows.length) return { job: rows[0], created: true };
  const existing = await db.query('SELECT * FROM platform.jobs WHERE job_type = $1 AND idempotency_key = $2', [
    job.type,
    job.idempotencyKey,
  ]);
  return { job: existing.rows[0], created: false };
}

/**
 * Atomically claim up to `limit` runnable jobs for this worker.
 * @param {import('pg').Pool} pool
 */
export async function claimJobs(pool, { workerId, queues = ['default'], limit = 1, lockTimeoutMs = 300_000 }) {
  const { rows } = await pool.query(
    `WITH next AS (
       SELECT id FROM platform.jobs
        WHERE status = 'pending' AND queue = ANY($1::text[]) AND run_at <= now()
        ORDER BY priority DESC, run_at, created_at
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE platform.jobs j
        SET status = 'running',
            attempts = j.attempts + 1,
            locked_by = $3,
            locked_at = now(),
            lock_expires_at = now() + ($4::double precision * interval '1 millisecond'),
            updated_at = now()
       FROM next
      WHERE j.id = next.id
     RETURNING j.*`,
    [queues, limit, workerId, lockTimeoutMs],
  );
  return rows;
}

export async function completeJob(pool, job, workerId, result = null) {
  const { rowCount } = await pool.query(
    `UPDATE platform.jobs
        SET status = 'succeeded', result = $3::jsonb, completed_at = now(), updated_at = now(),
            locked_by = NULL, locked_at = NULL, lock_expires_at = NULL, last_error = NULL
      WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [job.id, workerId, result === null ? null : JSON.stringify(result)],
  );
  return rowCount === 1;
}

/** Exponential backoff with jitter: base * 2^(attempt-1), capped, ±20%. */
export function backoffMs(attempt, { baseMs = 5_000, maxMs = 3_600_000, random = Math.random } = {}) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = raw * 0.2 * (random() * 2 - 1);
  return Math.max(0, Math.round(raw + jitter));
}

export function describeError(err) {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) + '…' : text;
}

/**
 * Record a failed attempt. Returns the new status ('pending' for retry, or 'dead').
 */
export async function failJob(pool, job, workerId, err, { backoff = backoffMs } = {}) {
  const permanent = err instanceof PermanentJobError;
  const exhausted = job.attempts >= job.max_attempts;
  const status = permanent || exhausted ? 'dead' : 'pending';
  const requested = Number.isFinite(err?.retryAfterMs) ? Math.min(Math.max(0, err.retryAfterMs), MAX_RETRY_AFTER_MS) : 0;
  const delay = status === 'pending' ? Math.max(backoff(job.attempts), requested) : 0;
  await pool.query(
    `UPDATE platform.jobs
        SET status = $3, last_error = $4, updated_at = now(),
            run_at = CASE WHEN $3 = 'pending' THEN now() + ($5::double precision * interval '1 millisecond') ELSE run_at END,
            completed_at = CASE WHEN $3 = 'dead' THEN now() ELSE NULL END,
            locked_by = NULL, locked_at = NULL, lock_expires_at = NULL
      WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [job.id, workerId, status, describeError(err), delay],
  );
  return status;
}

/** Release jobs whose worker lock expired. Returns the number of jobs recovered. */
export async function recoverStaleJobs(pool) {
  const { rowCount } = await pool.query(
    `UPDATE platform.jobs
        SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
            completed_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
            last_error = 'Worker lock expired before the job completed',
            locked_by = NULL, locked_at = NULL, lock_expires_at = NULL, updated_at = now()
      WHERE status = 'running' AND lock_expires_at < now()`,
  );
  return rowCount;
}
