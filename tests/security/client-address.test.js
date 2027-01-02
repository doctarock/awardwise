/**
 * Behind a trusted proxy, the client address comes only from the part of
 * X-Forwarded-For the proxy wrote (security review, 2026-12-20). SYNTHETIC data.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { mintRegistrationToken, startApi } from '../helpers/api.js';
import { LOGIN_LIMITS } from '../../apps/api/src/routes/identity.js';

let pool;
let owner;
let api;

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  pool = appPool(4);
  api = await startApi(pool, { TRUST_PROXY: 'true' });
});
after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
});

test('a client cannot get round the per-address limit by inventing addresses', async () => {
  const client = api.client();
  const max = LOGIN_LIMITS.resetPerIp.max;
  const statuses = [];
  for (let i = 0; i <= max; i++) {
    // The client puts a new address first each time; the proxy appends the real one.
    const r = await client.post('/api/v1/identity/password-reset', { email: `nobody-${i}@example.test` }, {
      headers: { 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.9` },
    });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses.slice(0, max), Array(max).fill(202));
  assert.equal(statuses[max], 429, 'the limit applies to the address the proxy saw');
  const { rows } = await owner.query("SELECT DISTINCT host(ip_address) AS ip FROM audit.events WHERE action = 'identity.password_reset_requested'");
  assert.deepEqual(rows.map((r) => r.ip), ['203.0.113.9'], 'the audit log records the real address');
});

test('a malformed forwarded address does not break signing in', async () => {
  const client = api.client();
  const headers = { 'x-forwarded-for': 'not-an-address' };
  const reg = await client.post('/api/v1/identity/register', { email: 'xff@example.test', password: 'synthetic-password-123', displayName: 'Synthetic' }, { headers });
  assert.equal(reg.status, 202);
  const done = await client.post('/api/v1/identity/register/complete', { token: await mintRegistrationToken('xff@example.test') }, { headers });
  assert.equal(done.status, 201);
  const login = await api.client().post('/api/v1/identity/login', { email: 'xff@example.test', password: 'synthetic-password-123' }, { headers });
  assert.equal(login.status, 200);
  const { rows } = await owner.query('SELECT host(ip_address) AS ip FROM identity.sessions');
  assert.ok(rows.every((r) => r.ip === '127.0.0.1'), 'the connection address is used instead');
});
