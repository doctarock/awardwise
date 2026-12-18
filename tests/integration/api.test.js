import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { loadConfig } from '#platform/config.js';
import { createLogger } from '#platform/logger.js';
import { createApp } from '../../apps/api/src/app.js';
import { appPool, resetTestDatabase, testUrls } from '../helpers/db.js';

const logger = createLogger({ level: 'silent' });
let pool;
const servers = [];

async function start({ expectedSchemaVersion = 1, env = {} } = {}) {
  const config = loadConfig({ DATABASE_URL: testUrls().appUrl, NODE_ENV: 'test', ...env });
  const app = await createApp({ config, logger, pool, expectedSchemaVersion, version: '9.9.9' });
  const server = createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push({ server, app });
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, init) => fetch(base + path, init);
}

let get;
before(async () => {
  await resetTestDatabase();
  pool = appPool();
  get = await start();
});
after(async () => {
  for (const { server, app } of servers) {
    await app.close();
    await new Promise((r) => server.close(r));
  }
  await pool.end();
});

test('GET /health/live', async () => {
  const res = await get('/health/live');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: { status: 'ok' } });
});

test('GET /health/ready reports database and schema checks', async () => {
  const res = await get('/health/ready');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: { status: 'ok', checks: { database: 'ok', schema: 'ok' } } });
});

test('GET /health/ready is 503 when migrations are pending', async () => {
  const behind = await start({ expectedSchemaVersion: 9999 });
  const res = await behind('/health/ready');
  assert.equal(res.status, 503);
  assert.equal((await res.json()).data.checks.schema, 'pending_migrations');
});

test('GET /api/v1 returns version info in the data envelope', async () => {
  const res = await get('/api/v1');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.apiVersion, 'v1');
  assert.equal(body.data.version, '9.9.9');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('GET /api/v1/openapi.json serves a valid OpenAPI document covering all routes', async () => {
  const res = await get('/api/v1/openapi.json');
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.openapi, '3.1.0');
  const toOpenApi = (p) => p.replace(/:([a-zA-Z]+)/g, '{$1}');
  const { app } = servers[0];
  const routes = new Set(app.router.routes.map((r) => `${r.method.toLowerCase()} ${toOpenApi(r.pattern)}`));
  for (const key of routes) {
    const [method, path] = key.split(' ');
    assert.ok(doc.paths[path]?.[method], `OpenAPI documents ${key}`);
  }
  // No phantom operations: everything documented exists.
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const method of Object.keys(ops).filter((k) => k !== 'parameters')) {
      assert.ok(routes.has(`${method} ${path}`), `documented operation exists: ${method} ${path}`);
    }
  }
  // Authenticated operations declare the session security scheme.
  for (const r of app.router.routes.filter((x) => x.options.auth !== 'public')) {
    const op = doc.paths[toOpenApi(r.pattern)][r.method.toLowerCase()];
    assert.ok(op.security?.some((s) => 'session' in s), `${r.method} ${r.pattern} declares security`);
  }
});

test('every response carries security headers and a request id', async () => {
  const res = await get('/health/live', { headers: { 'x-request-id': 'upstream-req-0001' } });
  assert.equal(res.headers.get('x-request-id'), 'upstream-req-0001');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('strict-transport-security'), null, 'HSTS only in production');
});

test('unknown API routes return the standard error envelope', async () => {
  const res = await get('/api/v1/does-not-exist');
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, 'not_found');
  assert.equal(body.error.requestId, res.headers.get('x-request-id'));
});

test('wrong method returns 405 with an Allow header', async () => {
  const res = await get('/api/v1', { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');
  assert.equal((await res.json()).error.code, 'method_not_allowed');
});

test('HEAD requests return headers without a body', async () => {
  const res = await get('/api/v1', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
});

test('serves the public site with strict CSP and no inline script', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /Know your award/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline scripts');
  const css = await get('/assets/site.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
});

test('static serving refuses traversal and dotfiles', async () => {
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/%2e%2e/package.json', '/..%5c..%5cpackage.json', '/.env']) {
    const res = await get(p);
    assert.equal(res.status, 404, p);
    assert.doesNotMatch(await res.text(), /"name": "awardwise"/);
  }
});

test('rate limiting returns 429 with Retry-After, but never limits health probes', async () => {
  const limited = await start({ env: { RATE_LIMIT_MAX: '2' } });
  assert.equal((await limited('/api/v1')).status, 200);
  assert.equal((await limited('/api/v1')).status, 200);
  const res = await limited('/api/v1');
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
  assert.equal((await res.json()).error.code, 'rate_limited');
  assert.equal((await limited('/health/live')).status, 200);
});

test('unexpected errors are reported generically without internals', async () => {
  const { createRouter } = await import('#platform/http/router.js');
  const { createHttpHandler } = await import('#platform/http/handler.js');
  const router = createRouter();
  router.get('/api/v1/explode', () => {
    throw new Error('secret internal detail: password=hunter2');
  });
  const config = loadConfig({ DATABASE_URL: testUrls().appUrl, NODE_ENV: 'test' });
  const server = createServer(createHttpHandler({ router, logger, config }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/explode`);
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.doesNotMatch(text, /secret internal detail|hunter2/);
    assert.equal(JSON.parse(text).error.code, 'internal_error');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
