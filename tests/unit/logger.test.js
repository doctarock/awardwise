import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact } from '#platform/logger.js';

function capture(level = 'trace') {
  const lines = [];
  const logger = createLogger({ level, stream: { write: (s) => lines.push(JSON.parse(s)) }, clock: () => new Date('2026-01-01T00:00:00Z') });
  return { logger, lines };
}

test('writes one JSON object per entry with time, level and message', () => {
  const { logger, lines } = capture();
  logger.info('hello', { a: 1 });
  assert.deepEqual(lines, [{ time: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'hello', a: 1 }]);
});

test('respects the level threshold', () => {
  const { logger, lines } = capture('warn');
  logger.info('ignored');
  logger.warn('kept');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].msg, 'kept');
  assert.equal(logger.isLevelEnabled('debug'), false);
});

test('silent suppresses everything', () => {
  const { logger, lines } = capture('silent');
  logger.fatal('nope');
  assert.equal(lines.length, 0);
});

test('redacts sensitive keys recursively, including in child bindings', () => {
  const { logger, lines } = capture();
  logger.child({ sessionToken: 'abc' }).info('login', {
    user: { email: 'x@example.com', password: 'hunter2' },
    headers: { authorization: 'Bearer t', cookie: 'sid=1', 'x-request-id': 'r1' },
    employee: { tfn: '123456782', bankAccountNumber: '1', hourlyPayRate: '30.00', grossPay: '900.00' },
  });
  const e = lines[0];
  assert.equal(e.sessionToken, '[REDACTED]');
  assert.equal(e.user.password, '[REDACTED]');
  assert.equal(e.user.email, 'x@example.com');
  assert.equal(e.headers.authorization, '[REDACTED]');
  assert.equal(e.headers.cookie, '[REDACTED]');
  assert.equal(e.headers['x-request-id'], 'r1');
  for (const k of ['tfn', 'bankAccountNumber', 'hourlyPayRate', 'grossPay']) assert.equal(e.employee[k], '[REDACTED]', k);
});

test('serialises errors and handles cycles and depth', () => {
  const a = { name: 'a' };
  a.self = a;
  const out = redact({ err: new Error('boom'), a, deep: { l1: { l2: { l3: { l4: { l5: { l6: { l7: 1 } } } } } } } });
  assert.equal(out.err.message, 'boom');
  assert.equal(out.a.self, '[Circular]');
  assert.equal(out.deep.l1.l2.l3.l4.l5, '[Truncated]');
});

test('rejects unknown levels', () => {
  assert.throws(() => createLogger({ level: 'verbose' }), /Unknown log level/);
});
