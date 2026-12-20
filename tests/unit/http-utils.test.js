import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { isJsonContentType, readJson } from '#platform/http/body.js';
import { decodeCursor, encodeCursor, pageResult, parsePagination } from '#platform/http/pagination.js';
import { createRateLimiter } from '#platform/http/rate-limit.js';
import { clientIp, resolveRequestId, securityHeaders } from '#platform/http/security.js';
import { resolveStaticPath, serveStatic } from '#platform/http/static.js';

function fakeReq(body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.headers = { 'content-type': 'application/json', ...headers };
  return req;
}

test('content type detection', () => {
  assert.ok(isJsonContentType('application/json; charset=utf-8'));
  assert.ok(isJsonContentType('application/merge-patch+json'));
  assert.ok(!isJsonContentType('text/plain'));
  assert.ok(!isJsonContentType(undefined));
});

test('readJson parses, enforces limits and reports errors with stable codes', async () => {
  assert.deepEqual(await readJson(fakeReq('{"a":1}'), 100), { a: 1 });
  await assert.rejects(readJson(fakeReq('{"a":1}', { 'content-type': 'text/plain' }), 100), { code: 'unsupported_media_type' });
  await assert.rejects(readJson(fakeReq('x'.repeat(200)), 100), { code: 'payload_too_large' });
  await assert.rejects(readJson(fakeReq('{}', { 'content-length': '5000' }), 100), { code: 'payload_too_large' });
  await assert.rejects(readJson(fakeReq('{bad'), 100), { code: 'validation_failed' });
  await assert.rejects(readJson(fakeReq(''), 100), { code: 'validation_failed' });
});

test('pagination: defaults, bounds and cursor round trip', () => {
  assert.deepEqual(parsePagination(new URLSearchParams()), { limit: 50, cursor: null });
  assert.equal(parsePagination(new URLSearchParams('limit=200')).limit, 200);
  for (const bad of ['0', '201', '-1', '1.5', 'abc']) {
    assert.throws(() => parsePagination(new URLSearchParams(`limit=${bad}`)), { code: 'validation_failed' }, bad);
  }
  const c = encodeCursor({ id: 'x', t: 1 });
  assert.deepEqual(parsePagination(new URLSearchParams(`cursor=${c}`)).cursor, { id: 'x', t: 1 });
  assert.throws(() => decodeCursor('!!!'), { code: 'validation_failed' });
  assert.throws(() => decodeCursor(Buffer.from('42').toString('base64url')), { code: 'validation_failed' });
});

test('pageResult trims the look-ahead row and emits a cursor', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const r = pageResult(rows, 2, (row) => ({ id: row.id }));
  assert.deepEqual(r.items, [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(decodeCursor(r.meta.page.nextCursor), { id: 2 });
  assert.equal(pageResult(rows, 5, (x) => x).meta.page.nextCursor, null);
});

test('rate limiter: fixed window per key', () => {
  let t = 0;
  const rl = createRateLimiter({ windowMs: 1000, max: 2, now: () => t });
  assert.ok(rl.hit('a').allowed);
  assert.ok(rl.hit('a').allowed);
  const third = rl.hit('a');
  assert.equal(third.allowed, false);
  assert.equal(third.retryAfterSeconds, 1);
  assert.ok(rl.hit('b').allowed, 'keys are independent');
  t = 1000;
  assert.ok(rl.hit('a').allowed, 'window resets');
  t = 5000;
  rl.sweep();
  assert.equal(rl.size(), 0);
  rl.stop();
});

test('request ids: accept well-formed inbound ids, otherwise generate', () => {
  assert.equal(resolveRequestId('lb-1234abcd'), 'lb-1234abcd');
  assert.match(resolveRequestId('bad id with spaces'), /^[0-9a-f-]{36}$/);
  assert.match(resolveRequestId(undefined), /^[0-9a-f-]{36}$/);
  assert.match(resolveRequestId('x'.repeat(500)), /^[0-9a-f-]{36}$/);
});

test('client IP honours X-Forwarded-For only when trusted', () => {
  const req = { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientIp(req, false), '10.0.0.1');
  assert.equal(clientIp(req, true), '203.0.113.9');
});

test('client IP uses only the X-Forwarded-For entries the trusted proxies wrote', () => {
  const at = (xff, hops) => clientIp({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '10.0.0.1' } }, true, hops);
  // The client sent "198.51.100.7"; the one proxy appended the real address.
  assert.equal(at('198.51.100.7, 203.0.113.9', 1), '203.0.113.9');
  // Two proxies: a CDN appended the client, the load balancer appended the CDN.
  assert.equal(at('198.51.100.7, 203.0.113.9, 192.0.2.44', 2), '203.0.113.9');
  assert.equal(at(['198.51.100.7, 203.0.113.9', '192.0.2.44'], 2), '203.0.113.9');
  // Too few entries, or something that is not an address: the connection's address.
  assert.equal(at('203.0.113.9', 2), '10.0.0.1');
  assert.equal(at('not-an-address', 1), '10.0.0.1');
  assert.equal(at('', 1), '10.0.0.1');
  assert.equal(at('2001:db8::1', 1), '2001:db8::1');
});

test('HSTS only in production; CSP forbids inline script and framing', () => {
  assert.equal(securityHeaders({ production: false })['strict-transport-security'], undefined);
  assert.ok(securityHeaders({ production: true })['strict-transport-security']);
  const csp = securityHeaders({ production: false })['content-security-policy'];
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test('static files: dotfiles are not served, even with the dot percent-encoded', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aw-static-'));
  await writeFile(path.join(root, 'app.js'), 'ok');
  await writeFile(path.join(root, '.env'), 'SYNTHETIC_SECRET=1');
  await mkdir(path.join(root, '.git'));
  await writeFile(path.join(root, '.git', 'config'), 'x');
  const server = http.createServer(async (req, res) => {
    if (!(await serveStatic(req, res, root, new URL(req.url, 'http://x').pathname))) { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`)).status;
  try {
    assert.equal(await get('/app.js'), 200);
    for (const p of ['/.env', '/%2eenv', '/%2Eenv', '/.git/config', '/%2egit/config', '/a/..%2f.env']) assert.equal(await get(p), 404, p);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('static path resolution cannot escape the root', () => {
  const root = path.resolve('some-root');
  assert.equal(resolveStaticPath(root, '/a/b.css'), path.join(root, 'a', 'b.css'));
  assert.equal(resolveStaticPath(root, '/'), root);
  // Traversal attempts either normalise inside the root or are rejected.
  for (const p of ['/../secret', '/%2e%2e/secret', '/a/../../secret', '/..%5c..%5csecret', '/%E0%A4%A', '/a%00b']) {
    const r = resolveStaticPath(root, p);
    assert.ok(r === null || r === root || r.startsWith(root + path.sep), `${p} -> ${r}`);
  }
});
