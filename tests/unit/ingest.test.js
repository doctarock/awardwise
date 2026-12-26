/**
 * Ingestion units: URL policy, connectors, fetcher (with a fake fetch),
 * change summaries, Retry-After handling, configuration and log redaction.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '#platform/config.js';
import { failJob, PermanentJobError } from '#platform/jobs.js';
import { redact } from '#platform/logger.js';
import { canonicalJson, lineDiff, summariseChange } from '#ingest/change-summary.js';
import { acceptedMediaTypes, CONNECTORS, getConnector, mapdPager, PagingError } from '#ingest/connectors.js';
import { fetchDocument, FetchFailure } from '#ingest/fetcher.js';
import { parseRetryAfter } from '#ingest/runner.js';
import { checkUrl, UrlPolicyError } from '#ingest/url-policy.js';

const policy = { allowedHosts: ['www.example.gov.au', 'localhost:8080'], allowInsecureHttp: false };
const baseEnv = { DATABASE_URL: 'postgres://u:p@localhost/db_test' };

// ------------------------------------------------------------------ URL policy

test('URL policy: https to an exactly allowed host passes; the fragment is dropped', () => {
  assert.equal(checkUrl('https://www.example.gov.au/a/b.pdf#x', policy).toString(), 'https://www.example.gov.au/a/b.pdf');
  assert.equal(checkUrl('https://WWW.EXAMPLE.GOV.AU/a', policy).hostname, 'www.example.gov.au');
});

test('URL policy: rejects other hosts, suffix tricks, http, credentials and secret query parameters', () => {
  const bad = [
    'https://evil.example/a',
    'https://www.example.gov.au.evil.example/a',
    'https://sub.www.example.gov.au/a',
    'http://www.example.gov.au/a',
    'ftp://www.example.gov.au/a',
    'https://user:pw@www.example.gov.au/a',
    'https://www.example.gov.au/a?subscription-key=abc',
    'https://www.example.gov.au/a?API_KEY=abc',
    'https://www.example.gov.au/a?token=abc',
    'https://localhost/a', // port must match when the allowed entry has one
    'not a url',
  ];
  for (const u of bad) assert.throws(() => checkUrl(u, policy), UrlPolicyError, u);
});

test('URL policy: http only when explicitly allowed; empty allow-list allows nothing', () => {
  assert.equal(checkUrl('http://localhost:8080/x', { ...policy, allowInsecureHttp: true }).port, '8080');
  assert.throws(() => checkUrl('https://www.example.gov.au/a', { allowedHosts: [], allowInsecureHttp: false }), /not in the allowed list/);
});

// ------------------------------------------------------------------ connectors

const cfg = (over = {}) => loadConfig({ ...baseEnv, INGEST_ALLOWED_HOSTS: 'www.example.gov.au', ...over });

test('http_document connector: uses the allow-list, sends no credentials, accepts document types', () => {
  const c = getConnector('http_document');
  assert.deepEqual(c.secretHeaders(cfg()), {});
  assert.doesNotThrow(() => c.checkTarget('https://www.example.gov.au/award.pdf', cfg()));
  assert.throws(() => c.checkTarget('https://api.fwc.gov.au/x', cfg()), UrlPolicyError);
  assert.ok(acceptedMediaTypes({ connector: 'http_document', accept_media_types: [] }).includes('application/pdf'));
  assert.deepEqual(acceptedMediaTypes({ connector: 'http_document', accept_media_types: ['text/html'] }), ['text/html']);
});

test('fwc_mapd connector: needs a configured key, sends it only as a header, never follows redirects', () => {
  const c = getConnector('fwc_mapd');
  assert.throws(() => c.secretHeaders(cfg()), PermanentJobError);
  assert.deepEqual(c.secretHeaders(cfg({ FWC_MAPD_SUBSCRIPTION_KEY: 'k-123' })), { 'ocp-apim-subscription-key': 'k-123' });
  assert.equal(c.maxRedirects(cfg()), 0);
  assert.equal(c.retrievalMethod, 'api');
  assert.deepEqual(c.defaultMediaTypes, ['application/json']);
});

test('fwc_mapd connector: targets must be on the configured API origin and carry no key in the URL', () => {
  const c = CONNECTORS.fwc_mapd;
  assert.doesNotThrow(() => c.checkTarget('https://api.fwc.gov.au/some/path?x=1', cfg()));
  assert.throws(() => c.checkTarget('https://www.example.gov.au/some/path', cfg()), UrlPolicyError);
  assert.throws(() => c.checkTarget('https://api.fwc.gov.au/p?subscription-key=abc', cfg()), UrlPolicyError);
  assert.throws(() => c.checkTarget('http://api.fwc.gov.au/p', cfg()), UrlPolicyError);
  const based = cfg({ FWC_MAPD_BASE_URL: 'https://api.example.test/mapd' });
  assert.doesNotThrow(() => c.checkTarget('https://api.example.test/mapd/awards', based));
  assert.throws(() => c.checkTarget('https://api.example.test/other', based), UrlPolicyError);
  assert.throws(() => c.checkTarget('https://api.example.test/mapdx', based), UrlPolicyError);
});

// ------------------------------------------------------------------ fetcher

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return new Response(next.body ?? null, { status: next.status ?? 200, headers: next.headers ?? {} });
  };
  return { impl, calls };
}

const req = (fetchImpl, over = {}) => ({
  url: 'https://www.example.gov.au/doc', policy, maxRedirects: 2, maxBytes: 100, timeoutMs: 5000, userAgent: 'test-agent', fetchImpl, ...over,
});

test('fetcher: sends conditional headers and the user agent; returns the body and kept headers only', async () => {
  const { impl, calls } = fakeFetch([{ body: 'hello', headers: { 'content-type': 'text/plain', etag: '"a"', 'set-cookie': 'x=1' } }]);
  const res = await fetchDocument(req(impl, { conditional: { etag: '"a0"', lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' } }));
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), 'hello');
  assert.equal(res.headers.etag, '"a"');
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal(calls[0].headers['if-none-match'], '"a0"');
  assert.equal(calls[0].headers['if-modified-since'], 'Mon, 01 Jan 2024 00:00:00 GMT');
  assert.equal(calls[0].headers['user-agent'], 'test-agent');
  assert.deepEqual(res.requestHeaders, { 'if-none-match': '"a0"', 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT' });
});

test('fetcher: follows allowed redirects, re-checks each target, and never forwards secret headers', async () => {
  const { impl, calls } = fakeFetch([
    { status: 302, headers: { location: '/moved' } },
    { body: 'ok', headers: { 'content-type': 'text/plain' } },
  ]);
  const res = await fetchDocument(req(impl, { headers: { 'x-secret': 's' } }));
  assert.equal(res.finalUrl, 'https://www.example.gov.au/moved');
  assert.equal(calls[0].headers['x-secret'], 's');
  assert.equal(calls[1].headers['x-secret'], undefined);

  const off = fakeFetch([{ status: 301, headers: { location: 'https://evil.example/x' } }]);
  await assert.rejects(fetchDocument(req(off.impl)), (e) => e instanceof FetchFailure && e.kind === 'rejected' && /Redirect refused/.test(e.message));
  assert.equal(off.calls.length, 1);

  const loop = fakeFetch([{ status: 302, headers: { location: '/a' } }, { status: 302, headers: { location: '/b' } }, { status: 302, headers: { location: '/c' } }]);
  await assert.rejects(fetchDocument(req(loop.impl)), /Too many redirects/);
});

test('fetcher: enforces the size limit from the header and while streaming', async () => {
  const declared = fakeFetch([{ body: 'x'.repeat(10), headers: { 'content-length': '1000' } }]);
  await assert.rejects(fetchDocument(req(declared.impl)), (e) => e.kind === 'rejected' && /larger than the limit/.test(e.message));
  const streamed = fakeFetch([{ body: 'x'.repeat(101) }]);
  await assert.rejects(fetchDocument(req(streamed.impl)), (e) => e.kind === 'rejected');
});

test('fetcher: network errors and timeouts are network_error; non-200 responses are returned without a body', async () => {
  const broken = fakeFetch([Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })]);
  await assert.rejects(fetchDocument(req(broken.impl)), (e) => e.kind === 'network_error' && /ECONNREFUSED/.test(e.message));
  const slow = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const keepAlive = setInterval(() => {}, 100); // AbortSignal.timeout's timer does not keep the process alive
  try {
    await assert.rejects(fetchDocument(req(slow, { timeoutMs: 1000 })), (e) => e.kind === 'network_error' && /No response within/.test(e.message));
  } finally {
    clearInterval(keepAlive);
  }
  const missing = fakeFetch([{ status: 404, body: 'nope' }]);
  const res = await fetchDocument(req(missing.impl));
  assert.equal(res.status, 404);
  assert.equal(res.body, null);
  await assert.rejects(fetchDocument(req(missing.impl, { url: 'https://evil.example/' })), UrlPolicyError);
});

// ------------------------------------------------------------------ change summaries

test('change summary: first document is initial; identical canonical JSON is format_only', () => {
  const doc = (text, mediaType = 'application/json') => ({ mediaType, buffer: Buffer.from(text), sha256: 'x'.repeat(64) });
  assert.equal(summariseChange(null, doc('{}')).significance, 'initial');
  const r = summariseChange(doc('{"a":1,"b":[1,2]}'), doc('{\n  "b": [1, 2],\n  "a": 1\n}'));
  assert.equal(r.significance, 'format_only');
  assert.equal(canonicalJson({ b: 1, a: { d: 1, c: 2 } }), '{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": 1\n}');
  const changed = summariseChange(doc('{"rate":"1000.00"}'), doc('{"rate":"1030.00"}'));
  assert.equal(changed.significance, 'content');
  assert.equal(changed.summary.comparison, 'canonical_json_lines');
  assert.deepEqual(changed.summary.addedSample, ['  "rate": "1030.00"']);
});

test('change summary: text line statistics; binary and type changes report sizes only', () => {
  const d = lineDiff('a\nb\nc', 'a\nc\nd\ne');
  assert.equal(d.addedLines, 2);
  assert.equal(d.removedLines, 1);
  assert.deepEqual(d.removedSample, ['b']);
  assert.equal(lineDiff('a\nb', 'b\na').addedLines, 0, 'reordering alone adds nothing');
  const pdf = (n) => ({ mediaType: 'application/pdf', buffer: Buffer.alloc(n), sha256: 'y'.repeat(64) });
  const bin = summariseChange(pdf(10), pdf(12));
  assert.equal(bin.summary.comparison, 'binary');
  assert.equal(bin.summary.oldBytes, 10);
  const moved = summariseChange(pdf(10), { mediaType: 'text/plain', buffer: Buffer.from('x'), sha256: 'z'.repeat(64) });
  assert.equal(moved.summary.comparison, 'media_type_changed');
});

// ------------------------------------------------------------------ retry-after, config, redaction

test('Retry-After: seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('120'), 120_000);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:01:00 GMT', now), 60_000);
  assert.equal(parseRetryAfter('garbage'), undefined);
  assert.equal(parseRetryAfter(undefined), undefined);
});

test('failJob honours retryAfterMs (at least the backoff, at most 24 hours)', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => calls.push(params) };
  const job = { id: 'j', attempts: 1, max_attempts: 3 };
  await failJob(pool, job, 'w', Object.assign(new Error('x'), { retryAfterMs: 120_000 }), { backoff: () => 5_000 });
  await failJob(pool, job, 'w', Object.assign(new Error('x'), { retryAfterMs: 1 }), { backoff: () => 5_000 });
  await failJob(pool, job, 'w', Object.assign(new Error('x'), { retryAfterMs: 1e12 }), { backoff: () => 5_000 });
  assert.deepEqual(calls.map((p) => p[4]), [120_000, 5_000, 86_400_000]);
});

test('config: ingestion defaults are closed, and production forbids insecure retrieval', () => {
  const c = loadConfig(baseEnv);
  assert.deepEqual(c.INGEST_ALLOWED_HOSTS, []);
  assert.equal(c.INGEST_ALLOW_INSECURE_HTTP, false);
  assert.equal(c.FWC_MAPD_BASE_URL, 'https://api.fwc.gov.au');
  assert.equal(c.FWC_MAPD_SUBSCRIPTION_KEY, undefined);
  assert.throws(
    () => loadConfig({
      ...baseEnv, NODE_ENV: 'production', DATABASE_SSL: 'require', PUBLIC_BASE_URL: 'https://awardwise.example', KB_ALLOW_SYNTHETIC: 'false', MFA_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', DATA_ENCRYPTION_KEY: 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=',
      INGEST_ALLOW_INSECURE_HTTP: 'true', FWC_MAPD_BASE_URL: 'http://api.fwc.gov.au',
    }),
    (err) => err.problems.length === 2 && err.problems.every((p) => /INGEST_ALLOW_INSECURE_HTTP|FWC_MAPD_BASE_URL/.test(p)),
  );
});

test('logs redact the MAPD subscription key header', () => {
  const out = redact({ headers: { 'Ocp-Apim-Subscription-Key': 'k', 'subscription-key': 'k', accept: 'application/json' } });
  assert.equal(out.headers['Ocp-Apim-Subscription-Key'], '[REDACTED]');
  assert.equal(out.headers['subscription-key'], '[REDACTED]');
  assert.equal(out.headers.accept, 'application/json');
});

test('MAPD pager: first URL asks for page 1 at the maximum size; a named page turns paging off', () => {
  assert.equal(mapdPager.firstUrl('https://api.fwc.gov.au/api/v1/awards?name=mining'), 'https://api.fwc.gov.au/api/v1/awards?name=mining&page=1&limit=100');
  assert.equal(mapdPager.firstUrl('https://api.fwc.gov.au/api/v1/awards?limit=5'), 'https://api.fwc.gov.au/api/v1/awards?limit=5&page=1');
  assert.equal(mapdPager.firstUrl('https://api.fwc.gov.au/api/v1/awards?page=3'), null);
  assert.equal(mapdPager.urlForPage('https://api.fwc.gov.au/api/v1/awards?limit=5&page=1', 4), 'https://api.fwc.gov.au/api/v1/awards?limit=5&page=4');
});

test('MAPD pager: only responses with the verified _meta fields and a results array are paged', () => {
  const meta = { current_page: 1, page_count: 1, result_count: 0, has_more_results: false };
  const buf = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v));
  assert.ok(mapdPager.readPage(buf({ _meta: meta, results: [] })));
  assert.equal(mapdPager.readPage(buf('not json')), null);
  assert.equal(mapdPager.readPage(buf({ results: [] })), null);
  assert.equal(mapdPager.readPage(buf({ _meta: meta })), null);
  assert.equal(mapdPager.readPage(buf({ _meta: { ...meta, has_more_results: 'yes' }, results: [] })), null);
  assert.equal(mapdPager.readPage(buf({ _meta: { ...meta, page_count: -1 }, results: [] })), null);
});

test('MAPD pager: page checks and combination refuse inconsistent harvests', () => {
  const page = (n, over = {}, results = [{}]) => ({ doc: { results }, meta: { current_page: n, page_count: 2, result_count: 2, has_more_results: n < 2, ...over } });
  const first = page(1);
  assert.doesNotThrow(() => mapdPager.checkPage(2, page(2), first));
  assert.throws(() => mapdPager.checkPage(2, null, first), (e) => e instanceof PagingError && !e.retryable);
  assert.throws(() => mapdPager.checkPage(2, page(3), first), /reported itself as page 3/);
  assert.throws(() => mapdPager.checkPage(2, page(2, { result_count: 3 }), first), (e) => e.retryable);
  assert.throws(() => mapdPager.checkPage(2, page(2, { has_more_results: true }), first), /claims more results/);
  const raw = Buffer.from('{"results":[{"rate":162.640,"big":12345678901234567890}]}');
  const ok = mapdPager.combine([{ url: 'u1', sha256: 'a', page: first, raw }, { url: 'u2', sha256: 'b', page: page(2), raw: Buffer.from('{"x":1}') }]);
  assert.deepEqual(JSON.parse(ok).pages.map((p) => p.url), ['u1', 'u2']);
  assert.ok(ok.toString().includes('{"results":[{"rate":162.640,"big":12345678901234567890}]}'), 'page bodies are embedded verbatim');
  assert.throws(() => mapdPager.combine([{ url: 'u1', sha256: 'a', page: first, raw }]), (e) => e.retryable && /Retrieved 1 results but the API reported 2/.test(e.message));
});

test('MAPD pager: a preserved page body hashes to its recorded sha256', async () => {
  const { createHash } = await import('node:crypto');
  const body = Buffer.from('{"_meta":{"current_page":1,"page_count":1,"result_count":1,"has_more_results":false},"results":[{"rate":47.90}]}');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const page = mapdPager.readPage(body);
  const out = mapdPager.combine([{ url: 'u', sha256, page, raw: body }]).toString();
  const start = out.indexOf('"body":\n') + '"body":\n'.length;
  const embedded = out.slice(start, out.indexOf('\n}', start));
  assert.equal(createHash('sha256').update(embedded).digest('hex'), sha256);
});

test('fwc_mapd_award connector: targets one award on the API origin, with no query; lists the six operations', () => {
  const c = getConnector('fwc_mapd_award');
  const conf = cfg({ FWC_MAPD_SUBSCRIPTION_KEY: 'k-123' });
  assert.doesNotThrow(() => c.checkTarget('https://api.fwc.gov.au/api/v1/awards/MA000001', conf));
  for (const bad of [
    'https://api.fwc.gov.au/api/v1/awards/MA000001/penalties',
    'https://api.fwc.gov.au/api/v1/awards/MA000001?page=2',
    'https://api.fwc.gov.au/api/v1/awards/',
    'https://api.fwc.gov.au/api/v1/awards/MA000001%2F..',
    'https://evil.example/api/v1/awards/MA000001',
  ]) assert.throws(() => c.checkTarget(bad, conf), UrlPolicyError, bad);
  assert.deepEqual(c.parts('https://api.fwc.gov.au/api/v1/awards/MA000001').map((p) => p.url.replace('https://api.fwc.gov.au/api/v1/awards/MA000001', '')),
    ['', '/classifications', '/pay-rates', '/wage-allowances', '/expense-allowances', '/penalties']);
  assert.equal(c.maxRedirects(conf), 0);
  assert.deepEqual(c.secretHeaders(conf), { 'ocp-apim-subscription-key': 'k-123' });
  assert.equal(c.needsKey(cfg()), true);
  assert.equal(c.needsKey(conf), false);
  assert.equal(getConnector('http_document').needsKey(conf), false);
  assert.equal(cfg().MAPD_REQUEST_INTERVAL_MS, 1000, 'requests are paced by default');
});
