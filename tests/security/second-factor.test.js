/**
 * What the database allows around two-step verification (ADR-0032). SYNTHETIC data.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const codeOf = (p) => p.then(() => null, (e) => e.code);
const CIPHERTEXT = Buffer.alloc(49, 1);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  await owner.query("INSERT INTO identity.mfa_factors (user_id, secret_ciphertext, key_id, confirmed_at) VALUES ($1, $2, '0123456789abcdef', now())", [IDS.userA, CIPHERTEXT]);
  await owner.query("INSERT INTO identity.mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)", [IDS.userA, Buffer.alloc(32, 2)]);
  await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'platform_admin')", [IDS.userB]);
});
after(async () => {
  await app.end();
  await owner.end();
});

test('a person sees and changes only their own authenticator and recovery codes', async () => {
  const as = (userId, sql, params) => asContext(app, { userId }, (c) => c.query(sql, params));
  assert.equal((await as(IDS.userA, 'SELECT * FROM identity.mfa_factors')).rows.length, 1);
  assert.equal((await as(IDS.userB, 'SELECT * FROM identity.mfa_factors')).rows.length, 0, 'not someone else\'s, staff included');
  assert.equal((await as(IDS.userB, 'SELECT * FROM identity.mfa_recovery_codes')).rows.length, 0);
  assert.equal((await as(IDS.userB, 'DELETE FROM identity.mfa_factors')).rowCount, 0);
  assert.equal((await as(IDS.userB, 'UPDATE identity.mfa_recovery_codes SET used_at = now()')).rowCount, 0);
  assert.equal(await codeOf(as(IDS.userB, "INSERT INTO identity.mfa_factors (user_id, secret_ciphertext, key_id) VALUES ($1, $2, '0123456789abcdef')", [IDS.userA, CIPHERTEXT])), '42501');
  assert.equal((await app.query('SELECT * FROM identity.mfa_factors')).rows.length, 0, 'nothing without a user context');
  assert.equal(await codeOf(as(IDS.userA, 'UPDATE identity.mfa_factors SET user_id = $1', [IDS.userB])), '42501', 'cannot be moved to another person');
});

test('the application cannot mark a session verified after the fact', async () => {
  const sessionUpdate = await asContext(app, { userId: IDS.userA }, (c) => codeOf(c.query('UPDATE identity.sessions SET mfa_verified_at = now()')));
  assert.equal(sessionUpdate, '42501');
  assert.equal(await codeOf(owner.query("INSERT INTO identity.sessions (user_id, token_hash, idle_expires_at, absolute_expires_at, mfa_pending, mfa_verified_at) VALUES ($1, $2, now() + interval '1 minute', now() + interval '1 minute', true, now())", [IDS.userA, Buffer.alloc(32, 5)])), '23514', 'pending and verified at once is refused');
});

test('staff powers need app.staff_verified, in functions and row policies alike', async () => {
  await owner.query("INSERT INTO audit.events (actor_type, action) VALUES ('system', 'synthetic.staff_only')");
  const probe = (staffVerified) => asContext(app, { userId: IDS.userB, staffVerified }, (c) => c.query(
    "SELECT app.current_platform_role() AS role, app.is_platform_admin() AS admin, (SELECT count(*)::int FROM audit.events WHERE action = 'synthetic.staff_only') AS seen",
  ));
  assert.deepEqual((await probe(true)).rows[0], { role: 'platform_admin', admin: true, seen: 1 });
  assert.deepEqual((await probe(false)).rows[0], { role: null, admin: false, seen: 0 });
  const other = await withSetting('yes');
  assert.equal(other, null, 'only the exact value "on" counts');
});

async function withSetting(value) {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.user_id', $1, true), set_config('app.staff_verified', $2, true)", [IDS.userB, value]);
    return (await c.query('SELECT app.current_platform_role() AS role')).rows[0].role;
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}
