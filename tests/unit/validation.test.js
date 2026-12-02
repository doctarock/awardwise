import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUuid, isValidDate, validate } from '#platform/validation.js';
import { parseCookies, serializeCookie } from '#platform/http/cookies.js';
import { loadConfig } from '#platform/config.js';
import { mapDatabaseError } from '#platform/db.js';

const SHAPE = {
  name: { type: 'string', required: true, max: 10 },
  email: { type: 'email' },
  kind: { type: 'enum', values: ['a', 'b'] },
  start: { type: 'date' },
  ref: { type: 'uuid', nullable: true },
  flag: { type: 'boolean' },
  count: { type: 'integer', min: 0, max: 5 },
  note: { type: 'string', nullable: true },
};

test('valid input is normalised', () => {
  const out = validate(
    { name: '  Ann ', email: ' A@Example.COM ', kind: 'a', start: '2024-02-29', ref: null, flag: false, count: 0, note: '  ' },
    SHAPE,
  );
  assert.deepEqual(out, { name: 'Ann', email: 'a@example.com', kind: 'a', start: '2024-02-29', ref: null, flag: false, count: 0, note: null });
});

test('reports every problem with field names', () => {
  try {
    validate({ email: 'nope', kind: 'c', start: '2023-02-29', ref: 'x', flag: 'yes', count: 9, extra: 1 }, SHAPE);
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'validation_failed');
    const fields = err.details.map((d) => d.field).sort();
    assert.deepEqual(fields, ['count', 'email', 'extra', 'flag', 'kind', 'name', 'ref', 'start']);
  }
});

test('partial mode makes fields optional but requires at least one', () => {
  assert.deepEqual(validate({ kind: 'b' }, SHAPE, { partial: true }), { kind: 'b' });
  assert.throws(() => validate({}, SHAPE, { partial: true }), (e) => e.details[0].message.includes('at least one'));
});

test('rejects non-objects and over-long strings', () => {
  for (const bad of [null, [], 'str', 5]) assert.throws(() => validate(bad, SHAPE), { code: 'validation_failed' });
  assert.throws(() => validate({ name: 'x'.repeat(11) }, SHAPE), (e) => e.details[0].message.includes('at most 10'));
  assert.throws(() => validate({ name: null }, SHAPE), (e) => e.details[0].message === 'must not be null');
});

test('date and uuid helpers', () => {
  assert.ok(isValidDate('2024-12-31'));
  assert.ok(!isValidDate('2024-13-01'));
  assert.ok(!isValidDate('2024-1-01'));
  assert.ok(isUuid('6f1c2b8e-1d2a-4c3b-9a8e-0f1e2d3c4b5a'));
  assert.ok(!isUuid('6f1c2b8e1d2a4c3b9a8e0f1e2d3c4b5a'));
});

test('cookie parsing and serialisation', () => {
  assert.deepEqual(parseCookies('a=1; b="two"; a=3; bad name=x; =y'), { a: '1', b: 'two' });
  assert.deepEqual(parseCookies(undefined), {});
  assert.equal(
    serializeCookie('aw_session', 'abc-_123', { httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 60 }),
    'aw_session=abc-_123; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax',
  );
  assert.throws(() => serializeCookie('x', 'has;semicolon'), /Invalid cookie value/);
  assert.throws(() => serializeCookie('bad name', 'v'), /Invalid cookie name/);
});

test('scrypt cost must be a power of two and strong in production', () => {
  const base = { DATABASE_URL: 'postgres://u:p@h/db' };
  assert.throws(() => loadConfig({ ...base, PASSWORD_SCRYPT_N: '3000' }), /power of two/);
  assert.throws(
    () => loadConfig({ ...base, NODE_ENV: 'production', DATABASE_SSL: 'require', PUBLIC_BASE_URL: 'https://x.example', PASSWORD_SCRYPT_N: '16384' }),
    /PASSWORD_SCRYPT_N must be >= 32768/,
  );
});

test('database errors map to client errors without leaking details', () => {
  assert.equal(mapDatabaseError({ code: '23505', detail: 'Key (email)=(x@y.z) exists' }).code, 'conflict');
  assert.equal(mapDatabaseError({ code: '23503' }).code, 'validation_failed');
  assert.equal(mapDatabaseError({ code: '23514' }).code, 'validation_failed');
  assert.equal(mapDatabaseError({ code: '42501' }).code, 'forbidden');
  const other = new Error('x');
  assert.equal(mapDatabaseError(other), other);
});
