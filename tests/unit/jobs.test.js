import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, describeError } from '#platform/jobs.js';
import { createSubscriptions } from '#platform/outbox.js';
import { buildRegistry } from '../../apps/worker/src/registry.js';

test('backoff grows exponentially, is capped and jittered within ±20%', () => {
  const mid = () => 0.5; // zero jitter
  assert.equal(backoffMs(1, { random: mid }), 5_000);
  assert.equal(backoffMs(2, { random: mid }), 10_000);
  assert.equal(backoffMs(4, { random: mid }), 40_000);
  assert.equal(backoffMs(30, { random: mid }), 3_600_000);
  assert.equal(backoffMs(1, { random: () => 1 }), 6_000);
  assert.equal(backoffMs(1, { random: () => 0 }), 4_000);
});

test('describeError truncates long messages', () => {
  assert.equal(describeError(new TypeError('x')), 'TypeError: x');
  assert.equal(describeError('plain'), 'plain');
  const long = describeError(new Error('y'.repeat(5000)));
  assert.ok(long.length <= 2001 + 'Error: '.length);
  assert.ok(long.endsWith('…'));
});

test('subscriptions de-duplicate job types', () => {
  const s = createSubscriptions({ 'a.created': ['x.run'] });
  s.subscribe('a.created', 'x.run');
  s.subscribe('a.created', 'y.run');
  assert.deepEqual(s.jobTypesFor('a.created'), ['x.run', 'y.run']);
  assert.deepEqual(s.jobTypesFor('unknown.event'), []);
});

test('worker registry merges modules and rejects duplicate handlers', () => {
  const { handlers, subscriptions } = buildRegistry([
    { jobHandlers: { 'a.one': async () => 1 }, subscriptions: { 'a.happened': ['a.one'] } },
    { jobHandlers: { 'b.two': async () => 2 } },
  ]);
  assert.deepEqual(Object.keys(handlers).sort(), ['a.one', 'b.two']);
  assert.deepEqual(subscriptions.jobTypesFor('a.happened'), ['a.one']);
  assert.throws(() => buildRegistry([{ jobHandlers: { x: async () => 1 } }, { jobHandlers: { x: async () => 2 } }]), /Duplicate job handler/);
  assert.ok(buildRegistry().handlers['platform.noop'], 'default registry includes platform.noop');
});
