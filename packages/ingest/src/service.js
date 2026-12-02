/**
 * Staff-facing ingestion service (API). Runs as awardwise_app inside the
 * request transaction with the staff member's context; RLS limits everything
 * here to AwardWise staff.
 */
import { ConflictError, NotFoundError } from '#platform/errors.js';
import { enqueueJob } from '#platform/jobs.js';
import { updateRow } from '#organisations/service.js';
import { CHECK_FEED_JOB } from './runner.js';

const FEED_COLUMNS = {
  key: 'key', name: 'name', sourceId: 'source_id', connector: 'connector', targetUrl: 'target_url',
  acceptMediaTypes: 'accept_media_types', checkIntervalMinutes: 'check_interval_minutes', enabled: 'enabled',
  nextCheckAt: 'next_check_at', notes: 'notes', parser: 'parser',
};

export function toFeedDto(r) {
  return {
    id: r.id, key: r.key, name: r.name, sourceId: r.source_id, connector: r.connector, targetUrl: r.target_url,
    acceptMediaTypes: r.accept_media_types, checkIntervalMinutes: r.check_interval_minutes, enabled: r.enabled,
    nextCheckAt: r.next_check_at, lastCheckedAt: r.last_checked_at, lastOutcome: r.last_outcome,
    lastDocumentId: r.last_document_id, consecutiveFailures: r.consecutive_failures, notes: r.notes, parser: r.parser,
    openChanges: r.open_changes === undefined ? undefined : Number(r.open_changes),
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export function toRunDto(r) {
  return {
    id: r.id, feedId: r.feed_id, jobId: r.job_id, trigger: r.trigger, requestedBy: r.requested_by, status: r.status,
    outcome: r.outcome, documentId: r.document_id, attempts: r.attempts, error: r.error, startedAt: r.started_at, finishedAt: r.finished_at,
  };
}

export function toRetrievalDto(r) {
  return {
    id: Number(r.id), runId: r.run_id, attempt: r.attempt, requestedUrl: r.requested_url, finalUrl: r.final_url,
    requestHeaders: r.request_headers, httpStatus: r.http_status, responseHeaders: r.response_headers, mediaType: r.media_type,
    byteSize: r.byte_size === null ? null : Number(r.byte_size), sha256: r.sha256, outcome: r.outcome, documentId: r.document_id,
    documentCreated: r.document_created, error: r.error, durationMs: r.duration_ms, startedAt: r.started_at,
  };
}

export function toChangeDto(r) {
  return {
    id: r.id, feedId: r.feed_id, feedKey: r.feed_key, feedName: r.feed_name, runId: r.run_id,
    previousDocumentId: r.previous_document_id, newDocumentId: r.new_document_id, significance: r.significance,
    summary: r.summary, status: r.status, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at, reviewNote: r.review_note,
    detectedAt: r.detected_at,
  };
}

// ------------------------------------------------------------------ feeds

export async function listFeeds(client) {
  const { rows } = await client.query(
    `SELECT f.*, (SELECT count(*) FROM ingest.changes c WHERE c.feed_id = f.id AND c.status = 'open') AS open_changes
       FROM ingest.feeds f ORDER BY f.name, f.id`,
  );
  return rows;
}

export async function getFeed(client, id, { forUpdate = false } = {}) {
  return (await client.query(`SELECT * FROM ingest.feeds WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0] ?? null;
}

export async function createFeed(client, input) {
  const values = { ...input, nextCheckAt: input.enabled ? new Date() : null };
  const cols = Object.keys(values).filter((k) => FEED_COLUMNS[k] && values[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO ingest.feeds (${cols.map((k) => FEED_COLUMNS[k]).join(', ')}, created_by)
     VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, app.current_user_id()) RETURNING *`,
    cols.map((k) => values[k]),
  );
  return rows[0];
}

/** Enabling a disabled feed schedules its first check immediately. */
export async function updateFeed(client, id, changes) {
  const current = await getFeed(client, id, { forUpdate: true });
  if (!current) throw new NotFoundError();
  const c = { ...changes };
  if (c.enabled === true && !current.enabled) c.nextCheckAt = new Date();
  if (c.enabled === false) c.nextCheckAt = null;
  return updateRow(client, 'ingest.feeds', FEED_COLUMNS, c, 'id = $1', [id]);
}

/**
 * Queue a manual check. If a check of this feed is already queued or running,
 * that job is returned instead of adding another (created: false).
 */
export async function requestCheck(client, feed, userId) {
  const { rows } = await client.query(
    `SELECT * FROM platform.jobs
      WHERE job_type = $1 AND payload->>'feedId' = $2 AND status IN ('pending', 'running')
      ORDER BY created_at LIMIT 1`,
    [CHECK_FEED_JOB, feed.id],
  );
  if (rows[0]) return { job: rows[0], created: false };
  return enqueueJob(client, {
    type: CHECK_FEED_JOB,
    payload: { feedId: feed.id, trigger: 'manual', requestedBy: userId },
    maxAttempts: 4,
  });
}

// ------------------------------------------------------------------ runs

export async function listRuns(client, feedId, { limit, before }) {
  const params = [feedId, limit + 1];
  let where = 'feed_id = $1';
  if (before) {
    params.push(before.t, before.i);
    where += ' AND (started_at, id) < ($3::timestamptz, $4::uuid)';
  }
  // Cursor timestamps travel as text so microsecond precision survives the round trip.
  return (await client.query(`SELECT *, started_at::text AS cursor_ts FROM ingest.runs WHERE ${where} ORDER BY started_at DESC, id DESC LIMIT $2`, params)).rows;
}

export async function getRun(client, id) {
  return (await client.query('SELECT * FROM ingest.runs WHERE id = $1', [id])).rows[0] ?? null;
}

export async function listRetrievals(client, runId) {
  return (await client.query('SELECT * FROM ingest.retrievals WHERE run_id = $1 ORDER BY id', [runId])).rows;
}

// ------------------------------------------------------------------ changes

const CHANGE_SELECT = `SELECT c.*, c.detected_at::text AS cursor_ts, f.key AS feed_key, f.name AS feed_name FROM ingest.changes c JOIN ingest.feeds f ON f.id = c.feed_id`;

export async function listChanges(client, { status, feedId, limit, before }) {
  const params = [limit + 1];
  const where = [];
  if (status) {
    params.push(status);
    where.push(`c.status = $${params.length}`);
  }
  if (feedId) {
    params.push(feedId);
    where.push(`c.feed_id = $${params.length}`);
  }
  if (before) {
    params.push(before.t, before.i);
    where.push(`(c.detected_at, c.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  return (await client.query(
    `${CHANGE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.detected_at DESC, c.id DESC LIMIT $1`,
    params,
  )).rows;
}

export async function getChange(client, id) {
  return (await client.query(`${CHANGE_SELECT} WHERE c.id = $1`, [id])).rows[0] ?? null;
}

/** Record a review decision. The database stamps the reviewer and refuses a second review. */
export async function reviewChange(client, id, decision, note) {
  const current = await getChange(client, id);
  if (!current) throw new NotFoundError();
  if (current.status !== 'open') throw new ConflictError(`This change has already been reviewed (${current.status}).`);
  await client.query('UPDATE ingest.changes SET status = $2, review_note = $3 WHERE id = $1', [id, decision, note ?? null]);
  return getChange(client, id);
}
