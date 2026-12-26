import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig, redactUrl } from '#platform/config.js';

const BASE = { DATABASE_URL: 'postgres://app:s3cret@localhost:5432/awardwise' };

test('applies defaults when only required values are supplied', () => {
  const c = loadConfig(BASE);
  assert.equal(c.NODE_ENV, 'development');
  assert.equal(c.PORT, 3000);
  assert.equal(c.DATABASE_SSL, 'disable');
  assert.deepEqual(c.WORKER_QUEUES, ['default', 'notify', 'investigate', 'compliance', 'rules']);
  assert.equal(c.TRUST_PROXY, false);
  assert.ok(Object.isFrozen(c));
});

test('parses typed values', () => {
  const c = loadConfig({ ...BASE, PORT: '8080', TRUST_PROXY: 'true', WORKER_QUEUES: 'a, b,,c', LOG_LEVEL: 'debug' });
  assert.equal(c.PORT, 8080);
  assert.equal(c.TRUST_PROXY, true);
  assert.deepEqual(c.WORKER_QUEUES, ['a', 'b', 'c']);
  assert.equal(c.LOG_LEVEL, 'debug');
});

test('reports every problem at once', () => {
  assert.throws(
    () => loadConfig({ PORT: 'eighty', LOG_LEVEL: 'loud', DATABASE_POOL_MAX: '0' }),
    (err) => {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.problems.length, 4);
      assert.match(err.message, /DATABASE_URL is required/);
      assert.match(err.message, /PORT must be an integer/);
      assert.match(err.message, /LOG_LEVEL must be one of/);
      assert.match(err.message, /DATABASE_POOL_MAX must be >= 1/);
      return true;
    },
  );
});

test('rejects non-postgres database URLs without echoing the secret', () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: 'mysql://u:topsecret@h/db' }),
    (err) => {
      assert.match(err.message, /DATABASE_URL \(secret\) must use one of/);
      assert.doesNotMatch(err.message, /topsecret/);
      return true;
    },
  );
});

test('two-step verification settings (ADR-0032)', () => {
  const key = Buffer.alloc(32, 9).toString('base64');
  assert.equal(loadConfig({ ...BASE, MFA_ENCRYPTION_KEY: key }).MFA_REQUIRE_STAFF, true);
  for (const bad of ['short', Buffer.alloc(16, 1).toString('base64'), Buffer.alloc(33, 1).toString('base64')]) {
    assert.throws(() => loadConfig({ ...BASE, MFA_ENCRYPTION_KEY: bad }), /MFA_ENCRYPTION_KEY must be 32 random bytes/);
  }
  const prod = { ...BASE, NODE_ENV: 'production', DATABASE_SSL: 'require', PUBLIC_BASE_URL: 'https://app.example.com', KB_ALLOW_SYNTHETIC: 'false', MFA_ENCRYPTION_KEY: key, DATA_ENCRYPTION_KEY: 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=' };
  assert.ok(loadConfig(prod));
  assert.throws(() => loadConfig({ ...prod, MFA_REQUIRE_STAFF: 'false' }), /MFA_REQUIRE_STAFF must be true/);
});

test('production requires database TLS, an https public URL and no synthetic legal data', () => {
  assert.throws(
    () => loadConfig({ ...BASE, NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://example.com' }),
    (err) => {
      assert.equal(err.problems.length, 5);
      assert.ok(err.problems.some((p) => p.startsWith('MFA_ENCRYPTION_KEY')));
      assert.ok(err.problems.some((p) => p.startsWith('DATA_ENCRYPTION_KEY')));
      assert.ok(err.problems.some((p) => p.startsWith('DATABASE_SSL')));
      assert.ok(err.problems.some((p) => p.startsWith('PUBLIC_BASE_URL')));
      assert.ok(err.problems.some((p) => p.startsWith('KB_ALLOW_SYNTHETIC')));
      return true;
    },
  );
  const c = loadConfig({ ...BASE, NODE_ENV: 'production', DATABASE_SSL: 'verify-full', PUBLIC_BASE_URL: 'https://app.example.com', KB_ALLOW_SYNTHETIC: 'false', MFA_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', DATA_ENCRYPTION_KEY: 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=' });
  assert.equal(c.NODE_ENV, 'production');
});

test('require and optional options adjust required keys', () => {
  assert.throws(() => loadConfig(BASE, { require: ['MIGRATION_DATABASE_URL'] }), /MIGRATION_DATABASE_URL is required/);
  const c = loadConfig({ MIGRATION_DATABASE_URL: 'postgres://o:p@h/db' }, { require: ['MIGRATION_DATABASE_URL'], optional: ['DATABASE_URL'] });
  assert.equal(c.DATABASE_URL, undefined);
});

test('redactUrl hides passwords', () => {
  assert.equal(redactUrl('postgres://user:pw@host:5432/db'), 'postgres://user:***@host:5432/db');
  assert.equal(redactUrl('not a url'), '[invalid url]');
});
