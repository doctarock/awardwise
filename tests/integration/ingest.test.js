/**
 * Ingestion runner against a real PostgreSQL and a local fixture HTTP server.
 * No live network. All documents are SYNTHETIC.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '#platform/config.js';
import { claimJobs, enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { createIngestModule } from '#ingest/module.js';
import { CHECK_FEED_JOB, readObject, RetryableIngestError, scheduleDueFeeds } from '#ingest/runner.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

let app;
let owner;
let server;
let storageDir;
let storage;
let config;
let sourceId;
const silent = createLogger({ level: 'silent' });
const signal = new AbortController().signal;

function makeConfig(over = {}) {
  return loadConfig({
    DATABASE_URL: 'postgres://u:p@localhost/x_test', NODE_ENV: 'test', STORAGE_PATH: storageDir,
    INGEST_ALLOWED_HOSTS: server.host, INGEST_ALLOW_INSECURE_HTTP: 'true', INGEST_FETCH_TIMEOUT_MS: '5000',
    SOURCE_DOCUMENT_MAX_BYTES: '4096', FWC_MAPD_BASE_URL: `http://${server.host}/mapd`, MAPD_REQUEST_INTERVAL_MS: '0', ...over,
  });
}

function handler(cfg = config) {
  return createIngestModule({ config: cfg, storage, version: 'test' }).jobHandlers[CHECK_FEED_JOB];
}

async function createFeed({ path: p = `/doc-${randomUUID()}.txt`, connector = 'http_document', enabled = true, accept = [], url } = {}) {
  const { rows } = await owner.query(
    `INSERT INTO ingest.feeds (key, name, source_id, connector, target_url, accept_media_types, enabled, next_check_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 THEN now() END) RETURNING *`,
    [`feed-${randomUUID().slice(0, 8)}`, 'SYNTHETIC feed', sourceId, connector, url ?? server.url(p), accept, enabled],
  );
  return { feed: rows[0], path: p };
}

/** Enqueue and claim a job for the feed, as the worker would. */
async function claim(feedId, trigger = 'manual') {
  await enqueueJob(app, { type: CHECK_FEED_JOB, payload: { feedId, trigger }, maxAttempts: 4 });
  const [job] = await claimJobs(app, { workerId: 'test-worker' });
  assert.ok(job, 'a job was claimed');
  return job;
}

async function check(feedId, { cfg, job } = {}) {
  const j = job ?? (await claim(feedId));
  return { job: j, result: await handler(cfg)({ job: j, pool: app, log: silent, signal }) };
}

async function checkFails(feedId, opts = {}) {
  const j = opts.job ?? (await claim(feedId));
  try {
    await handler(opts.cfg)({ job: j, pool: app, log: silent, signal });
  } catch (err) {
    return { job: j, err };
  }
  assert.fail('expected the check to fail');
}

const q = async (sql, params) => (await owner.query(sql, params)).rows;
const feedRow = async (id) => (await q('SELECT * FROM ingest.feeds WHERE id = $1', [id]))[0];
const retrievals = (runId) => q('SELECT * FROM ingest.retrievals WHERE run_id = $1 ORDER BY id', [runId]);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(6);
  server = await startFixtureServer();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-ingest-'));
  storage = createFilesystemStorage(storageDir);
  config = makeConfig();
  const { rows } = await owner.query(
    `INSERT INTO kb.sources (key, name, authority, kind, licence, terms_reviewed_on, is_synthetic)
     VALUES ('synthetic-feed-source', 'SYNTHETIC source', 'Nobody', 'website', 'SYNTHETIC', '2026-11-24', true) RETURNING id`,
  );
  sourceId = rows[0].id;
});

beforeEach(async () => {
  await owner.query('TRUNCATE platform.jobs, platform.outbox_events');
});

after(async () => {
  await server.close();
  await app.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('retrieval outcomes', () => {
  test('first retrieval preserves the document and opens an initial change', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC award text\nclause 1', etag: '"v1"', lastModified: 'Mon, 02 Nov 2026 00:00:00 GMT' });
    const { result } = await check(feed.id);
    assert.equal(result.outcome, 'new_document');
    assert.equal(result.documentCreated, true);
    assert.equal(result.significance, 'initial');

    const [doc] = await q('SELECT * FROM kb.source_documents WHERE id = $1', [result.documentId]);
    assert.equal(doc.retrieval_method, 'http');
    assert.equal(doc.created_by, null);
    assert.equal(doc.http_etag, '"v1"');
    assert.equal(doc.source_uri, server.url(p));
    assert.equal(doc.metadata.ingest.feedId, feed.id);
    assert.ok(await storage.headObject(doc.storage_key));

    const f = await feedRow(feed.id);
    assert.equal(f.last_document_id, doc.id);
    assert.equal(f.last_outcome, 'new_document');
    assert.equal(f.last_etag, '"v1"');
    const [change] = await q('SELECT * FROM ingest.changes WHERE run_id = $1', [result.runId]);
    assert.equal(change.significance, 'initial');
    assert.equal(change.status, 'open');
    const events = await q("SELECT * FROM platform.outbox_events WHERE event_type = 'ingest.change_detected'");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.changeId, change.id);
    const [r] = await retrievals(result.runId);
    assert.equal(r.outcome, 'stored');
    assert.equal(r.http_status, 200);
    assert.deepEqual(r.request_headers, {});
    assert.match(server.lastRequest().headers['user-agent'], /^AwardWise-Ingest\/test \(\+http:\/\/localhost:3000\)$/);
  });

  test('a conditional request answered 304 is not_modified and stores nothing', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC v1', etag: '"e1"' });
    await check(feed.id);
    const { result } = await check(feed.id);
    assert.equal(result.outcome, 'not_modified');
    assert.equal(server.lastRequest().headers['if-none-match'], '"e1"');
    const [r] = await retrievals(result.runId);
    assert.equal(r.outcome, 'not_modified');
    assert.equal(r.http_status, 304);
    assert.equal(r.request_headers['if-none-match'], '"e1"');
    assert.equal((await q('SELECT count(*)::int AS n FROM ingest.changes WHERE feed_id = $1', [feed.id]))[0].n, 1);
  });

  test('identical bytes without validators are unchanged (hash dedupe)', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC same' });
    const first = await check(feed.id);
    const { result } = await check(feed.id);
    assert.equal(result.outcome, 'unchanged');
    const [r] = await retrievals(result.runId);
    assert.equal(r.outcome, 'duplicate');
    assert.equal(r.document_id, first.result.documentId);
    assert.equal((await feedRow(feed.id)).last_outcome, 'unchanged');
  });

  test('changed content is preserved as a new document with a line summary; reverting reuses the old document', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'line a\nrate 1000.00\nline c' });
    const a = await check(feed.id);
    server.serve(p, { body: 'line a\nrate 1030.00\nline c' });
    const b = await check(feed.id);
    assert.equal(b.result.significance, 'content');
    assert.notEqual(b.result.documentId, a.result.documentId);
    const [change] = await q('SELECT * FROM ingest.changes WHERE id = $1', [b.result.changeId]);
    assert.equal(change.previous_document_id, a.result.documentId);
    assert.deepEqual(change.summary.addedSample, ['rate 1030.00']);
    assert.deepEqual(change.summary.removedSample, ['rate 1000.00']);

    server.serve(p, { body: 'line a\nrate 1000.00\nline c' });
    const c = await check(feed.id);
    assert.equal(c.result.outcome, 'new_document');
    assert.equal(c.result.documentId, a.result.documentId, 'same bytes → same preserved document');
    assert.equal(c.result.documentCreated, false);
    const [r] = await retrievals(c.result.runId);
    assert.equal(r.outcome, 'duplicate');
    assert.equal((await feedRow(feed.id)).last_document_id, a.result.documentId);
  });

  test('JSON that differs only in key order is recorded as format_only and dismissed automatically', async () => {
    const { feed, path: p } = await createFeed({ path: '/rates.json' });
    server.serve(p, { body: '{"award":"SYNTHETIC","rate":"10.00"}', type: 'application/json' });
    await check(feed.id);
    await owner.query('TRUNCATE platform.outbox_events');
    server.serve(p, { body: '{ "rate": "10.00", "award": "SYNTHETIC" }', type: 'application/json; charset=utf-8' });
    const { result } = await check(feed.id);
    assert.equal(result.significance, 'format_only');
    const [change] = await q('SELECT * FROM ingest.changes WHERE id = $1', [result.changeId]);
    assert.equal(change.status, 'dismissed');
    assert.match(change.review_note, /canonical form/);
    assert.equal((await q('SELECT count(*)::int AS n FROM platform.outbox_events'))[0].n, 0, 'no event for format-only changes');
  });
});

describe('failures', () => {
  test('503 with Retry-After is retryable; the run, retrieval and feed record it; a retry then succeeds', async () => {
    const { feed, path: p } = await createFeed();
    server.route(p, (req, res) => res.writeHead(503, { 'retry-after': '120', 'content-type': 'text/plain' }).end('busy'));
    const { job, err } = await checkFails(feed.id);
    assert.ok(err instanceof RetryableIngestError);
    assert.equal(err.retryAfterMs, 120_000);
    const [run] = await q('SELECT * FROM ingest.runs WHERE job_id = $1', [job.id]);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /HTTP 503/);
    const [r] = await retrievals(run.id);
    assert.equal(r.outcome, 'http_error');
    assert.equal(r.response_headers['retry-after'], '120');
    assert.equal((await feedRow(feed.id)).consecutive_failures, 1);

    // The queue retries the same job: the run is resumed, not duplicated.
    server.serve(p, { body: 'SYNTHETIC recovered' });
    const { result } = await check(feed.id, { job: { ...job, attempts: job.attempts + 1 } });
    assert.equal(result.runId, run.id);
    const [resumed] = await q('SELECT * FROM ingest.runs WHERE id = $1', [run.id]);
    assert.equal(resumed.status, 'succeeded');
    assert.equal(resumed.attempts, 2);
    assert.equal((await retrievals(run.id)).length, 2);
    assert.equal((await feedRow(feed.id)).consecutive_failures, 0);
  });

  test('404 is permanent', async () => {
    const { feed } = await createFeed({ path: '/missing.txt' });
    const { err } = await checkFails(feed.id);
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /HTTP 404/);
  });

  test('an unexpected content type, invalid bytes or an oversized body is rejected and nothing is stored', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM kb.source_documents'))[0].n;
    const html = await createFeed({ accept: ['application/pdf'] });
    server.serve(html.path, { body: '<html>SYNTHETIC</html>', type: 'text/html' });
    const e1 = await checkFails(html.feed.id);
    assert.ok(e1.err instanceof PermanentJobError);
    assert.match(e1.err.message, /Unexpected content type "text\/html"/);

    const fakePdf = await createFeed();
    server.serve(fakePdf.path, { body: 'not really a pdf', type: 'application/pdf' });
    assert.match((await checkFails(fakePdf.feed.id)).err.message, /not a PDF/);

    const big = await createFeed();
    server.serve(big.path, { body: 'x'.repeat(5000) });
    const e3 = await checkFails(big.feed.id);
    assert.ok(e3.err instanceof PermanentJobError);
    const [run] = await q('SELECT * FROM ingest.runs WHERE job_id = $1', [e3.job.id]);
    assert.equal((await retrievals(run.id))[0].outcome, 'rejected');
    assert.equal((await q('SELECT count(*)::int AS n FROM kb.source_documents'))[0].n, before);
  });

  test('redirects are followed within the allowed hosts and refused elsewhere', async () => {
    const ok = await createFeed({ path: '/old-location' });
    server.route('/old-location', (req, res) => res.writeHead(301, { location: '/new-location.txt' }).end());
    server.serve('/new-location.txt', { body: 'SYNTHETIC moved' });
    const { result } = await check(ok.feed.id);
    const [r] = await retrievals(result.runId);
    assert.equal(r.final_url, server.url('/new-location.txt'));
    assert.equal((await q('SELECT source_uri FROM kb.source_documents WHERE id = $1', [result.documentId]))[0].source_uri, server.url('/new-location.txt'));

    const off = await createFeed({ path: '/to-elsewhere' });
    server.route('/to-elsewhere', (req, res) => res.writeHead(302, { location: 'http://elsewhere.invalid/x' }).end());
    const { err, job } = await checkFails(off.feed.id);
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /Redirect refused/);
    const [run] = await q('SELECT * FROM ingest.runs WHERE job_id = $1', [job.id]);
    assert.equal((await retrievals(run.id))[0].outcome, 'rejected');
  });

  test('a host removed from the allowed list is refused before any request is made', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC' });
    const count = server.requests.length;
    const { err } = await checkFails(feed.id, { cfg: makeConfig({ INGEST_ALLOWED_HOSTS: 'www.example.gov.au' }) });
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /not in the allowed list/);
    assert.equal(server.requests.length, count);
  });

  test('a connection failure is retryable', async () => {
    const { feed } = await createFeed({ url: 'http://127.0.0.1:1/unreachable' });
    const { err } = await checkFails(feed.id, { cfg: makeConfig({ INGEST_ALLOWED_HOSTS: '127.0.0.1:1' }) });
    assert.ok(err instanceof RetryableIngestError);
    assert.match(err.message, /Network error/);
  });
});

describe('run bookkeeping', () => {
  test('re-running a succeeded job does not request again', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC once' });
    const { job } = await check(feed.id);
    const count = server.requests.length;
    const again = await handler()({ job, pool: app, log: silent, signal });
    assert.equal(again.repeated, true);
    assert.equal(server.requests.length, count);
  });

  test('a scheduled job for a disabled feed is skipped', async () => {
    const { feed } = await createFeed({ enabled: false });
    await enqueueJob(app, { type: CHECK_FEED_JOB, payload: { feedId: feed.id, trigger: 'schedule' } });
    const [job] = await claimJobs(app, { workerId: 'w' });
    assert.deepEqual(await handler()({ job, pool: app, log: silent, signal }), { skipped: 'feed disabled' });
    assert.equal((await q('SELECT count(*)::int AS n FROM ingest.runs WHERE feed_id = $1', [feed.id]))[0].n, 0);
  });

  test('a live run blocks a concurrent check; an abandoned run is closed', async () => {
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC concurrency' });
    // Simulate another worker holding a live run.
    const other = await claim(feed.id);
    await owner.query("INSERT INTO ingest.runs (feed_id, job_id, trigger) VALUES ($1, $2, 'manual')", [feed.id, other.id]);
    await enqueueJob(app, { type: CHECK_FEED_JOB, payload: { feedId: feed.id, trigger: 'manual' } });
    const [second] = await claimJobs(app, { workerId: 'w2' });
    await assert.rejects(handler()({ job: second, pool: app, log: silent, signal }), (e) => e instanceof RetryableIngestError && e.retryAfterMs === 60_000);

    // The other worker dies: its job lock expires.
    await owner.query("UPDATE platform.jobs SET lock_expires_at = now() - interval '1 second' WHERE id = $1", [other.id]);
    const { result } = await check(feed.id, { job: second });
    assert.equal(result.outcome, 'new_document');
    const [abandoned] = await q('SELECT * FROM ingest.runs WHERE job_id = $1', [other.id]);
    assert.equal(abandoned.status, 'failed');
    assert.match(abandoned.error, /Abandoned/);
  });
});

describe('scheduling and the worker', () => {
  test('due feeds are enqueued exactly once and rescheduled', async () => {
    await owner.query('UPDATE ingest.feeds SET enabled = false, next_check_at = NULL');
    const { feed } = await createFeed();
    const { feed: later } = await createFeed();
    await owner.query("UPDATE ingest.feeds SET next_check_at = now() + interval '1 day' WHERE id = $1", [later.id]);
    await owner.query("UPDATE ingest.feeds SET next_check_at = now() - interval '1 minute' WHERE id = $1", [feed.id]);
    const counts = await Promise.all([scheduleDueFeeds(app), scheduleDueFeeds(app)]);
    assert.equal(counts[0] + counts[1], 1);
    assert.equal(await scheduleDueFeeds(app), 0);
    const jobs = await q('SELECT * FROM platform.jobs WHERE job_type = $1', [CHECK_FEED_JOB]);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].payload.feedId, feed.id);
    const f = await feedRow(feed.id);
    assert.ok(f.next_check_at > new Date(Date.now() + 23 * 3600_000), 'next check about one interval away');
  });

  test('the worker schedules and runs a check end to end', async () => {
    await owner.query('UPDATE ingest.feeds SET enabled = false, next_check_at = NULL');
    const { feed, path: p } = await createFeed();
    server.serve(p, { body: 'SYNTHETIC end to end' });
    const { handlers, subscriptions, periodicTasks } = buildRegistry(defaultModules({ config, storage, version: 'test' }));
    assert.ok(handlers[CHECK_FEED_JOB]);
    const worker = createWorker({ pool: app, logger: silent, handlers, subscriptions, periodicTasks, workerId: 'e2e', concurrency: 1 });
    await worker.tick(); // schedules and claims
    await worker.drain();
    const [job] = await q('SELECT * FROM platform.jobs WHERE job_type = $1', [CHECK_FEED_JOB]);
    assert.equal(job.status, 'succeeded', job.last_error ?? '');
    assert.equal(job.result.outcome, 'new_document');
    assert.equal((await feedRow(feed.id)).last_outcome, 'new_document');
  });
});

describe('FWC MAPD connector (against a local stand-in, not the real API)', () => {
  const KEY = 'test-subscription-key-not-real-0123456789';

  test('without a configured key the check fails permanently and nothing is requested', async () => {
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url('/mapd/awards') });
    const count = server.requests.length;
    const { err } = await checkFails(feed.id);
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /FWC_MAPD_SUBSCRIPTION_KEY is not configured/);
    assert.equal(server.requests.length, count);
  });

  test('the key is sent only as a header and is never stored', async () => {
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url('/mapd/awards?page=1') });
    server.serve('/mapd/awards', { body: '{"results":[{"name":"SYNTHETIC"}]}', type: 'application/json' });
    const { result } = await check(feed.id, { cfg: makeConfig({ FWC_MAPD_SUBSCRIPTION_KEY: KEY }) });
    assert.equal(result.outcome, 'new_document');
    const req = server.lastRequest();
    assert.equal(req.headers['ocp-apim-subscription-key'], KEY);
    assert.ok(!req.url.includes(KEY));
    assert.equal(req.headers.accept, 'application/json');
    const [doc] = await q('SELECT * FROM kb.source_documents WHERE id = $1', [result.documentId]);
    assert.equal(doc.retrieval_method, 'api');

    // Search every ingestion and knowledgebase row for the key.
    for (const table of ['ingest.feeds', 'ingest.runs', 'ingest.retrievals', 'ingest.changes', 'kb.source_documents', 'platform.jobs', 'platform.outbox_events']) {
      const rows = await q(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE $1`, [`%${KEY}%`]);
      assert.equal(rows[0].n, 0, `${table} must not contain the key`);
    }
  });
});

/**
 * A stand-in for a paged MAPD list. The shape (_meta fields, results, _links)
 * copies the live GET /api/v1/awards response seen on 2026-11-25; the records
 * are SYNTHETIC.
 */
function servePagedMapd(route, { total, tamper = () => {} }) {
  const records = Array.from({ length: total }, (_, i) => ({ award_fixed_id: i + 1, code: `SYN${String(i + 1).padStart(6, '0')}`, name: `SYNTHETIC Award ${i + 1}` }));
  server.route(route, (req, res) => {
    const url = new URL(req.url, 'http://x');
    const page = Number(url.searchParams.get('page') ?? 1);
    const limit = Number(url.searchParams.get('limit') ?? 10);
    const pageCount = Math.max(1, Math.ceil(total / limit));
    const doc = {
      _meta: {
        current_page: page, page_count: pageCount, limit, result_count: total,
        first_row_on_page: (page - 1) * limit + 1, last_row_on_page: Math.min(page * limit, total),
        has_more_results: page < pageCount, has_previous_results: page > 1,
      },
      results: records.slice((page - 1) * limit, page * limit),
      _links: [{ href: `${route}?page=${page + 1}&limit=${limit}`, rel: 'next', method: 'GET' }],
    };
    const override = tamper(page, doc);
    if (override?.status) {
      res.writeHead(override.status, { 'content-type': 'text/plain' }).end('unavailable');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, must-revalidate, no-cache' }).end(JSON.stringify(doc));
  });
}

describe('FWC MAPD paging (against a local stand-in, not the real API)', () => {
  const KEY = 'test-subscription-key-not-real-0123456789';
  const mapdConfig = () => makeConfig({ FWC_MAPD_SUBSCRIPTION_KEY: KEY });
  const route = () => `/mapd/api/v1/awards-${randomUUID().slice(0, 8)}`;
  const requestsTo = (r, from) => server.requests.slice(from).filter((x) => x.url.startsWith(r));

  test('every page is requested with the key, logged with its own hash, and preserved as one document', async () => {
    const r = route();
    servePagedMapd(r, { total: 5 });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?limit=2`) });
    const from = server.requests.length;
    const { result } = await check(feed.id, { cfg: mapdConfig() });
    assert.equal(result.outcome, 'new_document');

    const sent = requestsTo(r, from);
    assert.deepEqual(sent.map((x) => new URL(x.url, 'http://x').searchParams.get('page')), ['1', '2', '3']);
    assert.ok(sent.every((x) => x.headers['ocp-apim-subscription-key'] === KEY && new URL(x.url, 'http://x').searchParams.get('limit') === '2'));

    const [doc] = await q('SELECT * FROM kb.source_documents WHERE id = $1', [result.documentId]);
    const stored = JSON.parse((await readObject(storage, doc.storage_key)).toString('utf8'));
    assert.equal(stored.format, 'awardwise.paged-api-response/1');
    assert.equal(stored.pages.length, 3);
    assert.deepEqual(stored.pages.flatMap((p) => p.body.results.map((x) => x.award_fixed_id)), [1, 2, 3, 4, 5]);

    const rows = await retrievals(result.runId);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((x) => x.sha256), stored.pages.map((p) => p.sha256));
    assert.ok(rows.every((x) => x.outcome === 'stored' && x.document_id === result.documentId && x.http_status === 200 && x.media_type === 'application/json'));
    assert.deepEqual(rows.map((x) => new URL(x.requested_url).searchParams.get('page')), ['1', '2', '3']);
    for (const table of ['ingest.retrievals', 'kb.source_documents']) {
      assert.equal((await q(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE $1`, [`%${KEY}%`]))[0].n, 0);
    }

    // Same pages again: unchanged, nothing new preserved, every page logged.
    const again = await check(feed.id, { cfg: mapdConfig() });
    assert.equal(again.result.outcome, 'unchanged');
    const rows2 = await retrievals(again.result.runId);
    assert.equal(rows2.length, 3);
    assert.ok(rows2.every((x) => x.outcome === 'duplicate' && x.document_id === result.documentId));
  });

  test('without a limit the connector asks for the maximum page size', async () => {
    const r = route();
    servePagedMapd(r, { total: 3 });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(r) });
    const from = server.requests.length;
    const { result } = await check(feed.id, { cfg: mapdConfig() });
    const [sent] = requestsTo(r, from);
    const params = new URL(sent.url, 'http://x').searchParams;
    assert.equal(params.get('page'), '1');
    assert.equal(params.get('limit'), '100');
    assert.equal((await retrievals(result.runId)).length, 1);
  });

  test('a feed that names its page gets exactly that response, preserved as sent', async () => {
    const r = route();
    servePagedMapd(r, { total: 5 });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?page=2&limit=2`) });
    const from = server.requests.length;
    const { result } = await check(feed.id, { cfg: mapdConfig() });
    assert.equal(requestsTo(r, from).length, 1);
    const [doc] = await q('SELECT * FROM kb.source_documents WHERE id = $1', [result.documentId]);
    const stored = JSON.parse((await readObject(storage, doc.storage_key)).toString('utf8'));
    assert.equal(stored._meta.current_page, 2);
  });

  test('a result set that changes while paging is retried later and nothing is preserved', async () => {
    const r = route();
    servePagedMapd(r, { total: 5, tamper: (page, doc) => { if (page === 2) doc._meta.result_count = 6; } });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?limit=2`) });
    const { err } = await checkFails(feed.id, { cfg: mapdConfig() });
    assert.ok(err instanceof RetryableIngestError, err.message);
    assert.match(err.message, /changed while it was being retrieved/);
    assert.equal((await feedRow(feed.id)).last_document_id, null);
  });

  test('missing results are refused (retryable); a page that misreports its number is refused permanently', async () => {
    const r1 = route();
    servePagedMapd(r1, { total: 5, tamper: (page, doc) => { if (page === 3) doc.results = []; } });
    const a = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r1}?limit=2`) });
    const one = await checkFails(a.feed.id, { cfg: mapdConfig() });
    assert.ok(one.err instanceof RetryableIngestError);
    assert.match(one.err.message, /Retrieved 4 results but the API reported 5/);

    const r2 = route();
    servePagedMapd(r2, { total: 5, tamper: (page, doc) => { if (page === 2) doc._meta.current_page = 1; } });
    const b = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r2}?limit=2`) });
    const two = await checkFails(b.feed.id, { cfg: mapdConfig() });
    assert.ok(two.err instanceof PermanentJobError);
    assert.match(two.err.message, /Page 2 reported itself as page 1/);
  });

  test('a failing later page is retryable and its request is logged', async () => {
    const r = route();
    servePagedMapd(r, { total: 5, tamper: (page) => (page === 2 ? { status: 503 } : undefined) });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?limit=2`) });
    const { job, err } = await checkFails(feed.id, { cfg: mapdConfig() });
    assert.ok(err instanceof RetryableIngestError);
    const [run] = await q('SELECT * FROM ingest.runs WHERE job_id = $1', [job.id]);
    const [row] = await retrievals(run.id);
    assert.equal(row.http_status, 503);
    assert.equal(new URL(row.requested_url).searchParams.get('page'), '2');
  });

  test('a check stops at the request cap (the API blocks heavy use): nothing is stored', async () => {
    const r = route();
    servePagedMapd(r, { total: 5 });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?limit=2`) });
    const from = server.requests.length;
    const { err } = await checkFails(feed.id, { cfg: makeConfig({ FWC_MAPD_SUBSCRIPTION_KEY: KEY, MAPD_MAX_REQUESTS_PER_CHECK: '2' }) });
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /Stopped after 2 requests \(MAPD_MAX_REQUESTS_PER_CHECK\)/);
    assert.equal(requestsTo(r, from).length, 2, 'no third request was sent');
    assert.equal((await feedRow(feed.id)).last_document_id, null);
  });

  test('the pages together must fit the document size limit', async () => {
    const r = route();
    servePagedMapd(r, { total: 60 });
    const { feed } = await createFeed({ connector: 'fwc_mapd', url: server.url(`${r}?limit=20`) });
    const { err } = await checkFails(feed.id, { cfg: mapdConfig() });
    assert.ok(err instanceof PermanentJobError);
    assert.match(err.message, /larger than the limit/);
  });
});

