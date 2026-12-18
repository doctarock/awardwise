import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { appFrames, createErrorReporter, describeFailure } from '#platform/monitoring.js';
import { loadConfig } from '#platform/config.js';
import { createLogger } from '#platform/logger.js';

const root = path.resolve('/srv/awardwise');
const at = (...p) => path.join(root, ...p);
const silent = createLogger({ level: 'silent' });

function stackFor(lines) {
  return ['Error: something about person@example.test', ...lines.map((l) => `    at ${l}`)].join('\n');
}

test('appFrames keeps AwardWise frames only, relative, newest first', () => {
  const stack = stackFor([
    `listThings (${at('packages', 'x', 'src', 'things.js')}:12:5)`,
    `${pathToFileURL(at('apps', 'api', 'src', 'routes', 'things.js')).href}:40:9`,
    `async Promise.all (index 0)`,
    `Client.query (${at('node_modules', 'pg', 'lib', 'client.js')}:526:17)`,
    `process.processTicksAndRejections (node:internal/process/task_queues:105:5)`,
    `elsewhere (${path.resolve('/tmp/other.js')}:1:1)`,
    `async withTransaction (${at('packages', 'platform', 'src', 'db.js')}:77:20)`,
  ]);
  assert.deepEqual(appFrames(stack, root), [
    'packages/x/src/things.js:12 listThings',
    'apps/api/src/routes/things.js:40',
    'packages/platform/src/db.js:77 withTransaction',
  ]);
  assert.deepEqual(appFrames(undefined, root), []);
});

test('appFrames keeps at most eight frames and drops odd function names', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `f${i} (${at('packages', 'a.js')}:${i + 1}:1)`);
  lines[0] = `"weird"name (${at('packages', 'a.js')}:1:1)`;
  const frames = appFrames(stackFor(lines), root);
  assert.equal(frames.length, 8);
  assert.equal(frames[0], 'packages/a.js:1');
});

test('a failure is described by where it happened, never by its message', () => {
  const err = new Error('duplicate key value: (email)=(person@example.test)');
  err.code = '23505';
  err.stack = stackFor([`insert (${at('packages', 'identity', 'src', 'service.js')}:10:1)`]);
  const d = describeFailure({ service: 'api', kind: 'request', location: 'POST /api/v1/identity/register', err, root });
  assert.equal(d.errorName, 'Error');
  assert.equal(d.errorCode, '23505');
  assert.deepEqual(d.frames, ['packages/identity/src/service.js:10 insert']);
  assert.match(d.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(d).includes('person@example.test'));
  assert.ok(!JSON.stringify(d).includes('duplicate key'));
});

test('the fingerprint ignores messages and moved lines but not location or kind', () => {
  const make = (message, line, location = 'GET /a', kind = 'request') => {
    const err = new TypeError(message);
    err.stack = stackFor([`f (${at('packages', 'a.js')}:${line}:1)`]);
    return describeFailure({ service: 'api', kind, location, err, root }).fingerprint;
  };
  assert.equal(make('one', 10), make('two', 99));
  assert.notEqual(make('one', 10), make('one', 10, 'GET /b'));
  assert.notEqual(make('one', 10), make('one', 10, 'GET /a', 'job'));
});

test('the innermost cause is described, and odd names and codes are not stored', () => {
  const inner = new Error('connection refused to 10.0.0.5');
  inner.code = 'ECONNREFUSED';
  const outer = new Error('wrapped', { cause: inner });
  assert.equal(describeFailure({ service: 'worker', kind: 'job', location: 'a.b', err: outer, root }).errorCode, 'ECONNREFUSED');
  const odd = new Error('x');
  odd.name = 'Bad Name <script>';
  odd.code = 'has spaces and person@example.test';
  const d = describeFailure({ service: 'api', kind: 'request', location: 'GET /a', err: odd, root });
  assert.equal(d.errorName, 'Error');
  assert.equal(d.errorCode, null);
  assert.equal(describeFailure({ service: 'api', kind: 'process', location: 'x', err: 'a string', root }).errorName, 'NonError');
  assert.throws(() => describeFailure({ service: 'api', kind: 'made-up', location: 'x', err: odd, root }));
});

function fakePool({ fail = false } = {}) {
  const writes = [];
  return {
    writes,
    fail,
    async query(sql, params) {
      if (this.fail) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
      writes.push(params);
      return { rows: [] };
    },
  };
}

test('the reporter writes one row per kind of failure with its count', async () => {
  const pool = fakePool();
  const r = createErrorReporter({ pool, logger: silent, service: 'api', version: '1.2.3', flushIntervalMs: 60_000, root });
  const err = new Error('x');
  for (let i = 0; i < 5; i++) r.report({ kind: 'request', location: 'GET /a', err, requestId: `req-${i}` });
  r.report({ kind: 'request', location: 'GET /b', err, requestId: 'not a valid id!' });
  await r.stop();
  assert.equal(pool.writes.length, 2);
  const a = pool.writes.find((p) => p[3] === 'GET /a');
  assert.equal(a[7], 5);
  assert.equal(a[10], 'req-4');
  assert.equal(a[11], '1.2.3');
  assert.equal(pool.writes.find((p) => p[3] === 'GET /b')[10], null);
});

test('when the database is down, counts are kept and written later', async () => {
  const pool = fakePool({ fail: true });
  const r = createErrorReporter({ pool, logger: silent, service: 'worker', flushIntervalMs: 60_000, root });
  r.report({ kind: 'job', location: 'a.b', err: new Error('x') });
  await r.flush();
  r.report({ kind: 'job', location: 'a.b', err: new Error('y') });
  assert.equal(r.pendingCount(), 1);
  pool.fail = false;
  await r.flush();
  assert.equal(pool.writes.length, 1);
  assert.equal(pool.writes[0][7], 2);
  assert.equal(r.pendingCount(), 0);
  await r.stop();
});

test('the reporter holds a bounded number of kinds of failure', async () => {
  const pool = fakePool({ fail: true });
  const r = createErrorReporter({ pool, logger: silent, service: 'api', flushIntervalMs: 60_000, maxPending: 3, root });
  for (let i = 0; i < 10; i++) r.report({ kind: 'request', location: `GET /${i}`, err: new Error('x') });
  assert.equal(r.pendingCount(), 3);
  pool.fail = false;
  await r.stop();
});

test('MONITOR_TOKEN must be long enough', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost/db' };
  assert.throws(() => loadConfig({ ...base, MONITOR_TOKEN: 'short' }), /MONITOR_TOKEN must be at least 32 characters/);
  assert.equal(loadConfig({ ...base, MONITOR_TOKEN: 'x'.repeat(32) }).MONITOR_TOKEN, 'x'.repeat(32));
  assert.equal(loadConfig(base).MONITOR_WORKER_STALE_SECONDS, 120);
});
