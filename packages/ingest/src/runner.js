/**
 * Ingestion runner: the `ingest.check_feed` job and the feed scheduler.
 *
 * Runs in the worker as the system actor: every database transaction here
 * starts with SET LOCAL ROLE awardwise_ingest (ADR-0010). No transaction is
 * held open across the network request.
 *
 * One check:
 *   1. (tx) Lock the feed, refuse if another live run for the feed exists,
 *      mark abandoned runs failed, start or resume this job's run.
 *   2. Request the target (conditional on the last ETag/Last-Modified). A
 *      connector with a pager (fwc_mapd) follows the API's pages and preserves
 *      them as one document; each page is logged as its own retrieval.
 *   3. (tx) Record the retrieval and the outcome:
 *        304                    → not_modified
 *        200, same SHA-256      → unchanged (nothing new stored)
 *        200, different bytes   → preserve as a kb.source_documents row (content-
 *                                 addressed, deduplicated), record an ingest.changes
 *                                 row and an `ingest.change_detected` outbox event.
 *        anything else          → failure; retryable (network, 408/425/429/5xx)
 *                                 or permanent (other 4xx, policy, type, size).
 *
 * Re-running the same job is safe: a succeeded run is not repeated, documents
 * are deduplicated by hash, and a run has at most one change row.
 */
import { withTransaction } from '#platform/db.js';
import { describeError, enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { recordEvent } from '#platform/outbox.js';
import { sha256Hex } from '#platform/storage.js';
import { checkDocumentBytes, parseMediaType } from '#knowledgebase/documents.js';
import { registerDocument } from '#knowledgebase/service.js';
import { summariseChange } from './change-summary.js';
import { acceptedMediaTypes, getConnector, PagingError } from './connectors.js';
import { fetchDocument, FetchFailure } from './fetcher.js';
import { UrlPolicyError } from './url-policy.js';

export const CHECK_FEED_JOB = 'ingest.check_feed';
export const CHANGE_DETECTED_EVENT = 'ingest.change_detected';
const BUSY_RETRY_MS = 60_000;

/** Retry later (transient failure). */
export class RetryableIngestError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = 'RetryableIngestError';
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/** Run `fn` in a transaction as the ingest system actor. */
export function withIngestRole(pool, fn) {
  return withTransaction(pool, async (client) => {
    await client.query('SET LOCAL ROLE awardwise_ingest');
    return fn(client);
  });
}

/** Retry-After header: delay-seconds or an HTTP date. Returns ms or undefined. */
export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function filenameFrom(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    return last ? last.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 255) : null;
  } catch {
    return null;
  }
}

export async function readObject(storage, key) {
  const stream = await storage.getObjectStream(key);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// ------------------------------------------------------------------ phase 1

async function startRun(pool, job) {
  const { feedId, trigger = 'schedule', requestedBy = null } = job.payload ?? {};
  return withIngestRole(pool, async (c) => {
    const feed = (await c.query('SELECT * FROM ingest.feeds WHERE id = $1 FOR UPDATE', [feedId])).rows[0];
    if (!feed) throw new PermanentJobError('The feed does not exist.');

    const existing = (await c.query('SELECT * FROM ingest.runs WHERE job_id = $1', [job.id])).rows[0];
    if (existing?.status === 'succeeded') return { done: existing };
    if (!existing && trigger === 'schedule' && !feed.enabled) return { skipped: 'feed disabled' };

    const { rows: others } = await c.query(
      `SELECT r.id, (j.status = 'running' AND j.lock_expires_at > now()) AS live
         FROM ingest.runs r LEFT JOIN platform.jobs j ON j.id = r.job_id
        WHERE r.feed_id = $1 AND r.status = 'running' AND r.job_id <> $2`,
      [feedId, job.id],
    );
    if (others.some((r) => r.live)) throw new RetryableIngestError('Another check of this feed is in progress.', BUSY_RETRY_MS);
    for (const r of others) {
      await c.query(
        "UPDATE ingest.runs SET status = 'failed', error = 'Abandoned: the worker stopped before the run finished.', finished_at = now() WHERE id = $1",
        [r.id],
      );
    }

    const run = existing
      ? (await c.query(
          "UPDATE ingest.runs SET status = 'running', attempts = attempts + 1, error = NULL, finished_at = NULL WHERE id = $1 RETURNING *",
          [existing.id],
        )).rows[0]
      : (await c.query(
          'INSERT INTO ingest.runs (feed_id, job_id, trigger, requested_by) VALUES ($1, $2, $3, $4) RETURNING *',
          [feedId, job.id, trigger === 'manual' ? 'manual' : 'schedule', requestedBy],
        )).rows[0];

    const previous = feed.last_document_id
      ? (await c.query('SELECT * FROM kb.source_documents WHERE id = $1', [feed.last_document_id])).rows[0] ?? null
      : null;
    return { feed, run, previous };
  });
}

// ------------------------------------------------------------------ phase 2

/**
 * Request the feed's target. Without a pager, or when the first response is
 * not a paged result, this is one request. With paging, every page is
 * requested and checked, and the result's body is the combined document.
 * Returns { res, pages }: `pages` lists each page's request (null if unpaged).
 * A non-200 page is returned as `res` so the caller classifies it.
 */
async function retrieve(connector, targetUrl, args) {
  if (!connector.pager) return { res: await fetchDocument({ ...args, url: targetUrl }), pages: null };
  const pacer = createPacer(connector.requestIntervalMs?.(args.config) ?? 0, args.signal, connector.maxRequests?.(args.config) ?? Infinity);

  // A bundle connector (fwc_mapd_award) retrieves several paged parts.
  if (connector.parts) {
    const all = [];
    const bodies = [];
    let budget = args.maxBytes;
    for (const part of connector.parts(targetUrl)) {
      const got = await retrievePaged(connector, part.url, { ...args, maxBytes: budget, conditional: null }, pacer, part.name);
      if (got.failed) return { res: got.failed, pages: null };
      if (!got.pages) throw new PagingError(`The ${part.name} response is not a paged MAPD result.`);
      all.push(...got.pages);
      bodies.push({ name: part.name, body: got.body });
      budget -= got.pages.reduce((n, p) => n + p.raw.length, 0);
    }
    const body = connector.combineParts(bodies);
    if (body.length > args.maxBytes) throw new PagingError(`The combined document is larger than the limit of ${args.maxBytes} bytes.`);
    return { res: combinedResult(all, body), pages: all };
  }

  const firstUrl = connector.pager.firstUrl(targetUrl);
  if (!firstUrl) return { res: await fetchDocument({ ...args, url: targetUrl }), pages: null };
  const got = await retrievePaged(connector, targetUrl, args, pacer);
  if (got.failed) return { res: got.failed, pages: null };
  if (!got.pages) return { res: got.single, pages: null };
  return { res: combinedResult(got.pages, got.body), pages: got.pages };
}

/**
 * Request every page of one paged resource. Returns { pages, body } (combined),
 * { single } when the first response is not a paged result, or { failed } with
 * a non-200 response.
 */
async function retrievePaged(connector, targetUrl, args, pacer, partName = null) {
  const { pager } = connector;
  const firstUrl = pager.firstUrl(targetUrl) ?? targetUrl;
  const pages = [];
  let budget = args.maxBytes;
  for (let n = 1; ; n += 1) {
    const url = n === 1 ? firstUrl : pager.urlForPage(firstUrl, n);
    await pacer();
    const startedAt = new Date();
    const res = await fetchDocument({ ...args, url, maxBytes: budget, conditional: n === 1 ? args.conditional : null });
    if (res.status !== 200) return { failed: res };
    const page = pager.readPage(res.body);
    if (n === 1 && !page) return { single: res };
    try {
      pager.checkPage(n, page, pages[0]?.page);
    } catch (err) {
      if (partName && err instanceof PagingError) err.message = `${partName}: ${err.message}`;
      throw err;
    }
    budget -= res.body.length;
    pages.push({ url, res, page, raw: res.body, startedAt, sha256: sha256Hex(res.body) });
    if (!page.meta.has_more_results) break;
    if (n >= connector.maxPages) throw new PagingError(`More than ${connector.maxPages} pages; narrow the feed's request.`);
  }
  try {
    return { pages, body: pager.combine(pages) };
  } catch (err) {
    if (partName && err instanceof PagingError) err.message = `${partName}: ${err.message}`;
    throw err;
  }
}

function combinedResult(pages, body) {
  const first = pages[0].res;
  return {
    ...first,
    headers: { ...first.headers, 'content-type': 'application/json' },
    body,
    durationMs: pages.reduce((t, p) => t + (p.res.durationMs ?? 0), 0),
  };
}

/** Waits so that consecutive requests start at least `intervalMs` apart. */
/**
 * Waits so that consecutive requests start at least `intervalMs` apart, and
 * stops a check before it makes more than `maxRequests` (the MAPD API blocked
 * a key after about 160 requests; ADR-0015).
 */
function createPacer(intervalMs, signal, maxRequests = Infinity) {
  let last = 0;
  let count = 0;
  return async () => {
    if (count >= maxRequests) {
      throw new PagingError(`Stopped after ${count} requests (MAPD_MAX_REQUESTS_PER_CHECK): the API blocks heavy use, so this check was not completed and nothing was stored. Narrow the feed or raise the limit knowingly.`);
    }
    count += 1;
    const wait = last + intervalMs - Date.now();
    if (last && wait > 0) {
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(t);
          reject(new RetryableIngestError('The worker is shutting down.'));
        };
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, wait);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    last = Date.now();
  };
}

/** One retrieval row per page (each with its own hash), or one for the request. */
async function insertRetrievals(c, run, retrieval, pages, extra) {
  if (!pages) return insertRetrieval(c, run, { ...retrieval, ...extra });
  for (const p of pages) {
    await insertRetrieval(c, run, {
      ...p.res, startedAt: p.startedAt, mediaType: parseMediaType(p.res.headers['content-type']),
      byteSize: p.res.body.length, sha256: p.sha256, ...extra,
    });
  }
}

// ------------------------------------------------------------------ phase 3

async function insertRetrieval(c, run, r) {
  await c.query(
    `INSERT INTO ingest.retrievals
       (run_id, attempt, requested_url, final_url, request_headers, http_status, response_headers, media_type, byte_size, sha256,
        outcome, document_id, document_created, error, duration_ms, started_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      run.id, run.attempts, r.requestedUrl, r.finalUrl ?? null, JSON.stringify(r.requestHeaders ?? {}), r.status ?? null,
      JSON.stringify(r.headers ?? {}), r.mediaType ?? null, r.byteSize ?? null, r.sha256 ?? null, r.outcome,
      r.documentId ?? null, r.documentCreated ?? null, r.error ? String(r.error).slice(0, 2000) : null, r.durationMs ?? null, r.startedAt,
    ],
  );
}

async function recordFailure(pool, { feed, run }, retrieval, err) {
  await withIngestRole(pool, async (c) => {
    if (retrieval) await insertRetrieval(c, run, retrieval);
    await c.query("UPDATE ingest.runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [run.id, describeError(err)]);
    await c.query(
      "UPDATE ingest.feeds SET last_checked_at = now(), last_outcome = 'failed', consecutive_failures = consecutive_failures + 1 WHERE id = $1",
      [feed.id],
    );
  });
}

async function recordSuccess(c, { feed, run }, outcome, { documentId = feed.last_document_id, etag, lastModified }) {
  await c.query(
    "UPDATE ingest.runs SET status = 'succeeded', outcome = $2, document_id = $3, finished_at = now() WHERE id = $1",
    [run.id, outcome, documentId],
  );
  await c.query(
    `UPDATE ingest.feeds
        SET last_checked_at = now(), last_outcome = $2, last_document_id = $3, consecutive_failures = 0,
            last_etag = $4, last_modified = $5
      WHERE id = $1`,
    [feed.id, outcome, documentId, etag?.slice(0, 500) ?? null, lastModified?.slice(0, 100) ?? null],
  );
}

// ------------------------------------------------------------------ the job

/**
 * @param {{ config: object, storage: object, fetchImpl?: typeof fetch, userAgent: string }} deps
 */
export function createCheckFeedHandler(deps) {
  const { config, storage, fetchImpl, userAgent } = deps;

  return async function checkFeed({ job, pool, log, signal }) {
    const started = await startRun(pool, job);
    if (started.done) return { runId: started.done.id, outcome: started.done.outcome, repeated: true };
    if (started.skipped) return { skipped: started.skipped };
    const { feed, run, previous } = started;
    const startedAt = new Date();

    // Request.
    let res;
    let pages = null;
    let retrieval = null;
    try {
      const connector = getConnector(feed.connector);
      try {
        connector.checkTarget(feed.target_url, config);
      } catch (err) {
        if (err instanceof UrlPolicyError) throw new PermanentJobError(err.message);
        throw err;
      }
      const accept = acceptedMediaTypes(feed);
      ({ res, pages } = await retrieve(connector, feed.target_url, {
        headers: connector.secretHeaders(config),
        conditional: previous ? { etag: feed.last_etag, lastModified: feed.last_modified } : null,
        policy: connector.policy(config),
        maxRedirects: connector.maxRedirects(config),
        maxBytes: config.SOURCE_DOCUMENT_MAX_BYTES,
        timeoutMs: config.INGEST_FETCH_TIMEOUT_MS,
        userAgent,
        accept: accept.join(', '),
        signal,
        fetchImpl,
        config,
      }));
      retrieval = { ...res, startedAt };

      if (res.status === 304 && previous) {
        await withIngestRole(pool, async (c) => {
          await insertRetrieval(c, run, { ...retrieval, outcome: 'not_modified', documentId: previous.id });
          await recordSuccess(c, { feed, run }, 'not_modified', {
            etag: res.headers.etag ?? feed.last_etag, lastModified: res.headers['last-modified'] ?? feed.last_modified,
          });
        });
        log.info('feed not modified', { feedId: feed.id, runId: run.id });
        return { runId: run.id, outcome: 'not_modified' };
      }
      if (res.status !== 200) {
        retrieval.outcome = 'http_error';
        const message = `The server responded with HTTP ${res.status}.`;
        if (RETRYABLE_STATUS.has(res.status)) throw new RetryableIngestError(message, parseRetryAfter(res.headers['retry-after']));
        throw new PermanentJobError(message);
      }

      const mediaType = parseMediaType(res.headers['content-type']);
      Object.assign(retrieval, { mediaType, byteSize: res.body.length, sha256: sha256Hex(res.body) });
      if (!accept.includes(mediaType)) {
        retrieval.outcome = 'rejected';
        throw new PermanentJobError(`Unexpected content type "${mediaType || 'none'}" (accepted: ${accept.join(', ')}).`);
      }
      const problem = checkDocumentBytes(mediaType, res.body);
      if (problem) {
        retrieval.outcome = 'rejected';
        throw new PermanentJobError(problem);
      }
    } catch (err) {
      if (err instanceof PagingError) {
        const wrapped = err.retryable ? new RetryableIngestError(err.message) : new PermanentJobError(err.message);
        await recordFailure(pool, { feed, run }, null, wrapped);
        throw wrapped;
      }
      if (err instanceof FetchFailure) {
        retrieval = {
          requestedUrl: err.requestedUrl ?? feed.target_url, finalUrl: err.finalUrl, requestHeaders: err.requestHeaders, status: err.status,
          headers: err.headers, durationMs: err.durationMs, startedAt, outcome: err.kind, error: err.message,
        };
        const wrapped = err.kind === 'network_error' ? new RetryableIngestError(err.message) : new PermanentJobError(err.message);
        await recordFailure(pool, { feed, run }, retrieval, wrapped);
        throw wrapped;
      }
      if (retrieval) {
        retrieval.outcome ??= 'rejected';
        retrieval.error = err.message;
      }
      await recordFailure(pool, { feed, run }, retrieval, err);
      throw err;
    }

    const sha256 = retrieval.sha256;
    const etag = res.headers.etag ?? null;
    const lastModified = res.headers['last-modified'] ?? null;

    // Same bytes as last time: nothing new to preserve.
    if (previous && previous.sha256 === sha256) {
      await withIngestRole(pool, async (c) => {
        await insertRetrievals(c, run, retrieval, pages, { outcome: 'duplicate', documentId: previous.id, documentCreated: false });
        await recordSuccess(c, { feed, run }, 'unchanged', { etag, lastModified });
      });
      log.info('feed unchanged', { feedId: feed.id, runId: run.id });
      return { runId: run.id, outcome: 'unchanged' };
    }

    // New content. Read the previous document before opening the transaction.
    const previousBytes = previous ? await readObject(storage, previous.storage_key).catch(() => null) : null;
    const change = summariseChange(
      previous && previousBytes ? { mediaType: previous.media_type, buffer: previousBytes, sha256: previous.sha256 } : null,
      { mediaType: retrieval.mediaType, buffer: res.body, sha256 },
    );
    if (previous && !previousBytes) {
      change.significance = 'content';
      change.summary = { ...change.summary, comparison: 'previous_document_unavailable' };
    }
    const connector = getConnector(feed.connector);

    const result = await withIngestRole(pool, async (c) => {
      const { document, created } = await registerDocument(c, storage, {
        sourceId: feed.source_id,
        buffer: res.body,
        mediaType: retrieval.mediaType,
        sourceUri: res.finalUrl,
        title: feed.name.slice(0, 500),
        filename: filenameFrom(res.finalUrl),
        retrievalMethod: connector.retrievalMethod,
        httpEtag: etag?.slice(0, 500),
        httpLastModified: lastModified?.slice(0, 100),
        metadata: { ingest: { feedId: feed.id, feedKey: feed.key, runId: run.id, connector: feed.connector } },
      });
      await insertRetrievals(c, run, retrieval, pages, { outcome: created ? 'stored' : 'duplicate', documentId: document.id, documentCreated: created });
      const formatOnly = change.significance === 'format_only';
      const { rows } = await c.query(
        `INSERT INTO ingest.changes (feed_id, run_id, previous_document_id, new_document_id, significance, summary, status, review_note)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         ON CONFLICT (run_id) DO NOTHING
         RETURNING id`,
        [
          feed.id, run.id, previous?.id ?? null, document.id, change.significance, JSON.stringify(change.summary),
          formatOnly ? 'dismissed' : 'open', formatOnly ? 'Automatically dismissed: the content is identical in canonical form.' : null,
        ],
      );
      const changeId = rows[0]?.id ?? null;
      if (changeId && !formatOnly) {
        await recordEvent(c, {
          aggregateType: 'ingest_change', aggregateId: changeId, eventType: CHANGE_DETECTED_EVENT,
          payload: { changeId, feedId: feed.id, sourceId: feed.source_id, documentId: document.id, significance: change.significance },
        });
      }
      await recordSuccess(c, { feed, run }, 'new_document', { documentId: document.id, etag, lastModified });
      return { documentId: document.id, documentCreated: created, changeId, significance: change.significance };
    });
    log.info('feed retrieved new content', { feedId: feed.id, runId: run.id, ...result });
    return { runId: run.id, outcome: 'new_document', ...result };
  };
}

// ------------------------------------------------------------------ scheduler

/**
 * Enqueue checks for feeds that are due. Safe to run from several workers at
 * once: rows are claimed with SKIP LOCKED, and the idempotency key ties each
 * job to the feed's scheduled time.
 */
export async function scheduleDueFeeds(pool, { limit = 100 } = {}) {
  return withIngestRole(pool, async (c) => {
    const { rows } = await c.query(
      `SELECT id, next_check_at, check_interval_minutes FROM ingest.feeds
        WHERE enabled AND next_check_at <= now()
        ORDER BY next_check_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    let enqueued = 0;
    for (const f of rows) {
      const { created } = await enqueueJob(c, {
        type: CHECK_FEED_JOB,
        payload: { feedId: f.id, trigger: 'schedule' },
        idempotencyKey: `schedule:${f.id}:${f.next_check_at.toISOString()}`,
        maxAttempts: 4,
      });
      if (created) enqueued += 1;
      await c.query(
        "UPDATE ingest.feeds SET next_check_at = now() + make_interval(mins => check_interval_minutes) WHERE id = $1",
        [f.id],
      );
    }
    return enqueued;
  });
}
