/**
 * Retention limits (ADR-0033): what is past its period goes, what is inside
 * it stays, and employee records are not touched. All data is SYNTHETIC.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '#platform/logger.js';
import { applyRetention, RETENTION_TASK } from '#platform/retention.js';
import { createSubscriptions } from '#platform/outbox.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';

let pool;
let owner;
let userId;

const ago = (days) => `now() - interval '${days} days'`;
const count = async (sql, params = []) => Number((await owner.query(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0].n);
const hash = () => `decode(md5(random()::text) || md5(random()::text), 'hex')`;

async function session(endedDaysAgo, { revoked = false } = {}) {
  const end = ago(endedDaysAgo);
  const { rows } = await owner.query(
    `INSERT INTO identity.sessions (user_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at, revoked_reason, ip_address, user_agent)
     VALUES ($1, ${hash()}, ${end} - interval '1 day', ${end}, ${revoked ? `${end} + interval '1 day'` : end}, ${end} + interval '2 days',
             ${revoked ? end : 'NULL'}, ${revoked ? "'logout'" : 'NULL'}, '203.0.113.7', 'Synthetic browser')
     RETURNING id`,
    [userId],
  );
  return rows[0].id;
}

async function token(expiredDaysAgo) {
  const { rows } = await owner.query(
    `INSERT INTO identity.email_tokens (user_id, purpose, email, token_hash, created_at, expires_at)
     VALUES ($1, 'verify_email', 'retention@example.test', ${hash()}, ${ago(expiredDaysAgo)} - interval '1 day', ${ago(expiredDaysAgo)})
     RETURNING id`,
    [userId],
  );
  return rows[0].id;
}

async function message(daysAgo, status = 'sent', tokenId = null) {
  const { rows } = await owner.query(
    `INSERT INTO notify.email_messages (user_id, to_address, kind, subject, status, created_at, sent_at, email_token_id)
     VALUES ($1, 'retention@example.test', 'identity.verify_email', 'Synthetic subject', $2, ${ago(daysAgo)},
             CASE WHEN $2 = 'sent' THEN ${ago(daysAgo)} END, $3)
     RETURNING id`,
    [userId, status, tokenId],
  );
  return rows[0].id;
}

async function job(status, finishedDaysAgo) {
  const { rows } = await owner.query(
    `INSERT INTO platform.jobs (job_type, status, completed_at, created_at) VALUES ('platform.noop', $1, ${status === 'pending' ? 'NULL' : ago(finishedDaysAgo)}, ${ago(finishedDaysAgo)})
     RETURNING id`,
    [status],
  );
  return rows[0].id;
}

async function auditEvent(daysAgo, ip) {
  const { rows } = await owner.query(
    `INSERT INTO audit.events (occurred_at, actor_type, action, ip_address) VALUES (${ago(daysAgo)}, 'anonymous', 'identity.login', $1) RETURNING id`,
    [ip],
  );
  return rows[0].id;
}

const exists = async (table, id) => (await count(`${table} WHERE id = $1`, [id])) === 1;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  owner = ownerPool();
  const { rows } = await owner.query(
    "INSERT INTO identity.users (email, display_name, password_hash) VALUES ('retention@example.test', 'Synthetic Person', 'scrypt$synthetic') RETURNING id",
  );
  userId = rows[0].id;
});
after(async () => {
  await owner.end();
  await pool.end();
});
beforeEach(async () => {
  await owner.query(`TRUNCATE identity.sessions, notify.email_messages, identity.email_tokens, identity.auth_throttle,
                              platform.jobs, platform.outbox_events, audit.events RESTART IDENTITY CASCADE`);
});

test('sessions go 90 days after they ended, whether they expired or were ended', async () => {
  const oldExpired = await session(91);
  const oldRevoked = await session(91, { revoked: true });
  const recent = await session(89);
  const recentRevoked = await session(89, { revoked: true });
  const result = await applyRetention(pool);
  assert.equal(result.sessions, 2);
  assert.equal(await exists('identity.sessions', oldExpired), false);
  assert.equal(await exists('identity.sessions', oldRevoked), false);
  assert.equal(await exists('identity.sessions', recent), true);
  assert.equal(await exists('identity.sessions', recentRevoked), true);
});

test('a session in use is kept however old it is', async () => {
  const { rows } = await owner.query(
    `INSERT INTO identity.sessions (user_id, token_hash, created_at, idle_expires_at, absolute_expires_at)
     VALUES ($1, ${hash()}, ${ago(400)}, now() + interval '1 hour', now() + interval '1 day') RETURNING id`,
    [userId],
  );
  await applyRetention(pool);
  assert.equal(await exists('identity.sessions', rows[0].id), true);
});

test('sent-email records go after 90 days; ones waiting to be sent stay', async () => {
  const oldSent = await message(91);
  const oldFailed = await message(91, 'failed');
  const oldPending = await message(91, 'pending');
  const recent = await message(89);
  const result = await applyRetention(pool);
  assert.equal(result.emailMessages, 2);
  assert.equal(await exists('notify.email_messages', oldSent), false);
  assert.equal(await exists('notify.email_messages', oldFailed), false);
  assert.equal(await exists('notify.email_messages', oldPending), true);
  assert.equal(await exists('notify.email_messages', recent), true);
});

test('email links go 90 days after they expired, with their email record', async () => {
  const old = await token(91);
  const recent = await token(89);
  const withMessage = await token(91);
  const msg = await message(91, 'sent', withMessage);
  const kept = await token(91);
  const recentMsg = await message(10, 'sent', kept);
  const result = await applyRetention(pool);
  assert.equal(await exists('identity.email_tokens', old), false);
  assert.equal(await exists('identity.email_tokens', recent), true);
  // The record is deleted first, so the link it names goes in the same sweep.
  assert.equal(await exists('notify.email_messages', msg), false);
  assert.equal(await exists('identity.email_tokens', withMessage), false);
  assert.equal(result.emailTokens, 2);
  // A link still named by a recent record waits for it.
  assert.equal(await exists('identity.email_tokens', kept), true);
  assert.equal(await exists('notify.email_messages', recentMsg), true);
});

test('pending registrations go a day after they expire; current ones stay (ADR-0036)', async () => {
  const add = (label, expiredDaysAgo) => owner.query(
    `INSERT INTO identity.registrations (id, email, display_name, password_hash, created_at, expires_at, sent_at)
     VALUES (gen_random_uuid(), $1, 'Synthetic', 'scrypt$synthetic', ${ago(expiredDaysAgo)} - interval '1 day', ${ago(expiredDaysAgo)}, ${ago(expiredDaysAgo)} - interval '1 day')`,
    [`${label}@example.test`],
  );
  await add('long-gone', 3);
  await add('just-expired', 0.5);
  await owner.query(`INSERT INTO identity.registrations (id, email, display_name, password_hash, expires_at)
    VALUES (gen_random_uuid(), 'pending@example.test', 'Synthetic', 'scrypt$synthetic', now() + interval '1 day')`);
  const result = await applyRetention(pool);
  assert.equal(result.registrations, 1);
  assert.deepEqual((await owner.query('SELECT email FROM identity.registrations ORDER BY email')).rows.map((r) => r.email), ['just-expired@example.test', 'pending@example.test']);
});

test('throttle counters go a day after their window', async () => {
  await owner.query(`INSERT INTO identity.auth_throttle (key, window_start, attempts) VALUES ('old', now() - interval '25 hours', 3), ('current', now() - interval '10 minutes', 3)`);
  const result = await applyRetention(pool);
  assert.equal(result.throttleCounters, 1);
  assert.deepEqual((await owner.query('SELECT key FROM identity.auth_throttle')).rows.map((r) => r.key), ['current']);
});

test('finished jobs go after 30 days; waiting ones stay; delivered outbox events go after 30 days', async () => {
  const done = await job('succeeded', 31);
  const dead = await job('dead', 31);
  const cancelled = await job('cancelled', 31);
  const recent = await job('succeeded', 29);
  const pending = await job('pending', 400);
  await owner.query(
    `INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, occurred_at, dispatched_at) VALUES
       ('test', 'old', 'test.happened', ${ago(31)}, ${ago(31)}),
       ('test', 'recent', 'test.happened', ${ago(29)}, ${ago(29)}),
       ('test', 'waiting', 'test.happened', ${ago(400)}, NULL)`,
  );
  const result = await applyRetention(pool);
  assert.equal(result.jobs, 3);
  assert.equal(result.outboxEvents, 1);
  for (const id of [done, dead, cancelled]) assert.equal(await exists('platform.jobs', id), false);
  assert.equal(await exists('platform.jobs', recent), true);
  assert.equal(await exists('platform.jobs', pending), true);
  assert.deepEqual((await owner.query('SELECT aggregate_id FROM platform.outbox_events ORDER BY id')).rows.map((r) => r.aggregate_id), ['recent', 'waiting']);
});

test('audit addresses are shortened to the network after 90 days; the event stays', async () => {
  const v4 = await auditEvent(91, '203.0.113.77');
  const v6 = await auditEvent(91, '2001:db8:1234:5678::9');
  const recent = await auditEvent(89, '198.51.100.23');
  const result = await applyRetention(pool);
  assert.equal(result.auditAddressesShortened, 2);
  const ip = async (id) => (await owner.query('SELECT host(ip_address) AS h, masklen(ip_address) AS m FROM audit.events WHERE id = $1', [id])).rows[0];
  assert.deepEqual(await ip(v4), { h: '203.0.113.0', m: 24 });
  assert.deepEqual(await ip(v6), { h: '2001:db8:1234::', m: 48 });
  assert.deepEqual(await ip(recent), { h: '198.51.100.23', m: 32 });
  // Already shortened: left alone.
  const again = await applyRetention(pool);
  assert.equal(again.auditAddressesShortened, 0);
});

test('a sweep that changed something is recorded, with counts only', async () => {
  await session(91);
  await applyRetention(pool);
  const { rows } = await owner.query("SELECT actor_type, details FROM audit.events WHERE action = 'platform.retention_applied'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_type, 'system');
  assert.equal(rows[0].details.sessions, 1);
  assert.equal(rows[0].details.more, false);
  // Nothing to do: nothing recorded.
  await applyRetention(pool);
  assert.equal(await count("audit.events WHERE action = 'platform.retention_applied'"), 1);
});

test('large backlogs are worked through in batches', async () => {
  for (let i = 0; i < 7; i += 1) await session(100 + i);
  const first = await applyRetention(pool, { batchSize: 3, maxBatches: 2 });
  assert.equal(first.sessions, 6);
  assert.equal(first.more, true);
  const rest = await applyRetention(pool, { batchSize: 3 });
  assert.equal(rest.sessions, 1);
  assert.equal(rest.more, false);
});

test('only one sweep runs at a time', async () => {
  await session(91);
  const holder = await owner.connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('awardwise.apply_retention'))");
    const result = await applyRetention(pool);
    assert.equal(result.skipped, true);
    assert.equal(await count('identity.sessions'), 1);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
});

test('employee, employment and pay records are not touched', async () => {
  const tables = ['workforce.employee_records', 'workforce.employments', 'payroll.pay_runs', 'payroll.pay_lines', 'payroll.raw_payloads', 'audit.row_changes'];
  const { rows } = await owner.query("SELECT pg_get_functiondef('platform.apply_retention(integer)'::regprocedure) AS def");
  for (const t of tables) assert.ok(!rows[0].def.includes(t), `${t} must not be swept`);
});

test('the worker runs the sweep as a periodic task', async () => {
  const { periodicTasks } = buildRegistry(defaultModules());
  assert.ok(periodicTasks.some((t) => t.name === RETENTION_TASK));
  await session(91);
  const worker = createWorker({
    pool, logger: createLogger({ level: 'silent' }), handlers: {}, subscriptions: createSubscriptions(),
    periodicTasks: periodicTasks.filter((t) => t.name === RETENTION_TASK), workerId: 'retention-test',
  });
  await worker.tick();
  assert.equal(await count('identity.sessions'), 0);
});
