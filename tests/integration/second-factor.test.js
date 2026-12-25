/**
 * Two-step verification (ADR-0032): setting up an authenticator, signing in
 * with a code, recovery codes, sensitive actions, turning it off, and staff
 * who must use it. All data is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, hotp, stepAt } from '#identity/totp.js';
import { decryptSecret, mfaKey } from '#identity/mfa.js';
import { LOGIN_LIMITS } from '../../apps/api/src/routes/identity.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi, TEST_MFA_KEY } from '../helpers/api.js';

const PASSWORD = 'synthetic-password-123';
const S = '/api/v1/identity/second-factor';

let pool;
let owner;
let api;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  owner = ownerPool();
  api = await startApi(pool, { MFA_REQUIRE_STAFF: 'true' });
});
after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
});

/** Codes from the "app": each one newer than the last, as a person would type them. */
function authenticator(secret) {
  let last = -Infinity;
  return {
    next() {
      const step = Math.max(last + 1, stepAt(Date.now()) - 1);
      if (step > stepAt(Date.now()) + 1) throw new Error('test used more than three codes in 30 seconds');
      last = step;
      return hotp(secret, step);
    },
  };
}

async function signUp(label) {
  const email = `mfa-${label}-${Math.random().toString(36).slice(2)}@example.test`;
  const client = api.client();
  const user = await client.register(email);
  return { client, user, email };
}

/** A person with two-step verification on. */
async function withSecondFactor(label) {
  const p = await signUp(label);
  const setup = await p.client.post(`${S}/setup`, { password: PASSWORD });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  p.secret = base32Decode(setup.body.data.secret);
  p.app = authenticator(p.secret);
  const confirm = await p.client.post(`${S}/confirm`, { code: p.app.next() });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  p.recoveryCodes = confirm.body.data.recoveryCodes;
  return p;
}

const login = (email) => {
  const c = api.client();
  return c.post('/api/v1/identity/login', { email, password: PASSWORD }).then((r) => ({ c, r }));
};

test('setting up: needs the password, shows the secret once, stores it encrypted', async () => {
  const p = await signUp('setup');
  assert.equal((await p.client.post(`${S}/setup`, { password: 'wrong-password-123' })).status, 401);
  const setup = await p.client.post(`${S}/setup`, { password: PASSWORD });
  assert.equal(setup.status, 200);
  assert.match(setup.body.data.otpauthUri, /^otpauth:\/\/totp\/AwardWise:.+\?secret=[A-Z2-7]+&issuer=AwardWise/);
  const secret = base32Decode(setup.body.data.secret);
  assert.equal(secret.length, 20);

  const { rows: [row] } = await owner.query('SELECT secret_ciphertext, key_id, confirmed_at FROM identity.mfa_factors WHERE user_id = $1', [p.user.id]);
  assert.equal(row.confirmed_at, null, 'not on until a code is entered');
  assert.ok(!row.secret_ciphertext.includes(secret), 'the secret is not stored as it is');
  assert.deepEqual(decryptSecret(row.secret_ciphertext, p.user.id, mfaKey({ MFA_ENCRYPTION_KEY: TEST_MFA_KEY })), secret);
  assert.throws(() => decryptSecret(row.secret_ciphertext, '00000000-0000-4000-8000-000000000000', mfaKey({ MFA_ENCRYPTION_KEY: TEST_MFA_KEY })), 'bound to the person');

  // Still off: signing in needs only the password.
  assert.equal((await login(p.email)).r.body.data.secondFactorRequired, undefined);
  assert.equal((await p.client.post(`${S}/confirm`, { code: '000000' })).status, 400);
  const app = authenticator(secret);
  const confirm = await p.client.post(`${S}/confirm`, { code: app.next() });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.data.recoveryCodes.length, 10);
  assert.equal(new Set(confirm.body.data.recoveryCodes).size, 10);
  const status = await p.client.get(S);
  assert.deepEqual({ enabled: status.body.data.enabled, left: status.body.data.recoveryCodesLeft }, { enabled: true, left: 10 });
  assert.equal((await p.client.post(`${S}/setup`, { password: PASSWORD })).status, 409, 'turn it off before using another app');
});

test('turning it on ends the other sessions', async () => {
  const p = await signUp('others');
  const other = (await login(p.email)).c;
  assert.equal((await other.get('/api/v1/identity/me')).status, 200);
  const setup = await p.client.post(`${S}/setup`, { password: PASSWORD });
  const app = authenticator(base32Decode(setup.body.data.secret));
  assert.equal((await p.client.post(`${S}/confirm`, { code: app.next() })).status, 200);
  assert.equal((await other.get('/api/v1/identity/me')).status, 401, 'the other device is signed out');
  const me = await p.client.get('/api/v1/identity/me');
  assert.equal(me.status, 200, 'this device carries on with a new, verified session');
  assert.equal(me.body.data.secondFactor.sessionVerified, true);
});

test('signing in: the password alone gives a session that can only finish signing in', async () => {
  const p = await withSecondFactor('signin');
  const { c, r } = await login(p.email);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.secondFactorRequired, true);
  assert.equal(r.body.data.user, undefined, 'nothing about the account yet');
  const minutes = (new Date(r.body.data.sessionExpiresAt) - Date.now()) / 60000;
  assert.ok(minutes > 9 && minutes <= 10, `pending session lasts 10 minutes (${minutes})`);

  for (const [method, path] of [['GET', '/api/v1/identity/me'], ['GET', '/api/v1/identity/sessions'], ['GET', '/api/v1/me/employments'], ['POST', `${S}/setup`]]) {
    const res = await c.request(method, path, method === 'POST' ? { password: PASSWORD } : undefined);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.body.error.code, 'second_factor_required');
  }

  const wrong = await c.post(`${S}/verify`, { code: '123456' });
  assert.equal(wrong.status, 400);
  const { rows: failed } = await owner.query("SELECT 1 FROM audit.events WHERE action = 'identity.second_factor_failed' AND actor_user_id = $1", [p.user.id]);
  assert.equal(failed.length, 1, 'failed codes are recorded');

  const code = p.app.next();
  const ok = await c.post(`${S}/verify`, { code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.method, 'totp');
  assert.equal(ok.body.data.user.id, p.user.id);
  const me = await c.get('/api/v1/identity/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.data.secondFactor.sessionVerified, true);

  // The same code cannot be used twice.
  const again = await login(p.email);
  assert.equal((await again.c.post(`${S}/verify`, { code })).status, 400);
  // The pending session was replaced, not upgraded.
  const { rows } = await owner.query("SELECT count(*)::int AS n FROM identity.sessions WHERE user_id = $1 AND revoked_reason = 'second_factor'", [p.user.id]);
  assert.equal(rows[0].n, 1);
});

test('one code cannot finish two sign-ins, even at the same moment', async () => {
  const p = await withSecondFactor('race');
  const sessions = await Promise.all([login(p.email), login(p.email), login(p.email)]);
  const code = p.app.next();
  const results = await Promise.all(sessions.map(({ c }) => c.post(`${S}/verify`, { code })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400]);
});

test('a pending session can sign out, and cannot verify twice', async () => {
  const p = await withSecondFactor('logout');
  const { c } = await login(p.email);
  assert.equal((await c.post('/api/v1/identity/logout')).status, 204);
  assert.equal((await c.post(`${S}/verify`, { code: p.app.next() })).status, 401, 'signed out');
  const full = await p.client.post(`${S}/verify`, { code: p.recoveryCodes[0] });
  assert.equal(full.status, 409, 'an already verified session has nothing to finish');
});

test('recovery codes work once, and can be replaced', async () => {
  const p = await withSecondFactor('recovery');
  const first = await login(p.email);
  const used = await first.c.post(`${S}/verify`, { code: p.recoveryCodes[0].toUpperCase().replace(/-/g, ' ') });
  assert.equal(used.status, 200);
  assert.equal(used.body.data.method, 'recovery');
  assert.equal(used.body.data.recoveryCodesLeft, 9);
  const second = await login(p.email);
  assert.equal((await second.c.post(`${S}/verify`, { code: p.recoveryCodes[0] })).status, 400, 'used up');

  const replaced = await p.client.post(`${S}/recovery-codes`, { code: p.recoveryCodes[1] });
  assert.equal(replaced.status, 200);
  assert.equal((await second.c.post(`${S}/verify`, { code: p.recoveryCodes[2] })).status, 400, 'old codes stop working');
  assert.equal((await second.c.post(`${S}/verify`, { code: replaced.body.data.recoveryCodes[0] })).status, 200);
});

test('changing the password and closing the account need a code too', async () => {
  const p = await withSecondFactor('stepup');
  const change = (code) => p.client.post('/api/v1/identity/password', { currentPassword: PASSWORD, newPassword: 'synthetic-password-456', ...(code ? { code } : {}) });
  const missing = await change();
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.details[0].field, 'code');
  assert.equal((await change('000000')).status, 400);
  assert.equal((await change(p.recoveryCodes[0])).status, 200);

  const close = (code) => p.client.post('/api/v1/identity/closure', { password: 'synthetic-password-456', ...(code ? { code } : {}) });
  assert.equal((await close()).status, 400);
  assert.equal((await close(p.recoveryCodes[1])).status, 200);
  const { rows } = await owner.query('SELECT (SELECT count(*) FROM identity.mfa_factors WHERE user_id = $1)::int AS f, (SELECT count(*) FROM identity.mfa_recovery_codes WHERE user_id = $1)::int AS c', [p.user.id]);
  assert.deepEqual(rows[0], { f: 0, c: 0 }, 'closing erases the authenticator and codes');
});

test('turning it off needs the password and a code', async () => {
  const p = await withSecondFactor('off');
  assert.equal((await p.client.post(`${S}/disable`, { password: 'wrong-password-123', code: p.recoveryCodes[0] })).status, 401);
  assert.equal((await p.client.post(`${S}/disable`, { password: PASSWORD, code: '000000' })).status, 400);
  const off = await p.client.post(`${S}/disable`, { password: PASSWORD, code: p.recoveryCodes[0] });
  assert.equal(off.status, 200);
  assert.equal((await login(p.email)).r.body.data.secondFactorRequired, undefined, 'the password is enough again');
  const { rows } = await owner.query("SELECT action FROM audit.events WHERE actor_user_id = $1 AND action LIKE 'identity.second_factor%' ORDER BY id", [p.user.id]);
  assert.deepEqual(rows.map((r) => r.action), ['identity.second_factor_setup_started', 'identity.second_factor_enabled', 'identity.second_factor_disabled']);
});

test('codes are limited per person', async () => {
  const p = await withSecondFactor('limit');
  const { c } = await login(p.email);
  const statuses = [];
  for (let i = 0; i <= LOGIN_LIMITS.secondFactorPerUser.max; i++) statuses.push((await c.post(`${S}/verify`, { code: '000000' })).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await c.post(`${S}/verify`, { code: p.app.next() })).status, 429, 'even the right code waits');
});

test('staff: no staff powers until signed in with a second factor', async () => {
  const p = await signUp('staff');
  await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'platform_admin')", [p.user.id]);
  await owner.query("INSERT INTO audit.events (actor_type, action) VALUES ('system', 'synthetic.platform_event')");

  const denied = await p.client.get('/api/v1/admin/operations');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'second_factor_required');
  const me = await p.client.get('/api/v1/identity/me');
  assert.equal(me.body.data.platformRole, 'platform_admin');
  assert.equal(me.body.data.staffNeedsSecondFactor, true);
  // Row policies that use the staff role are closed too, not only staff routes.
  const { rows } = await pool.connect().then(async (c) => {
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true), set_config('app.staff_verified', 'off', true)", [p.user.id]);
      return await c.query("SELECT app.current_platform_role() AS role, (SELECT count(*)::int FROM audit.events WHERE action = 'synthetic.platform_event') AS seen");
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
  assert.deepEqual(rows[0], { role: null, seen: 0 });

  // A user who is not staff still gets 404, as before.
  const plain = await signUp('notstaff');
  assert.equal((await plain.client.get('/api/v1/admin/operations')).status, 404);

  const setup = await p.client.post(`${S}/setup`, { password: PASSWORD });
  const app = authenticator(base32Decode(setup.body.data.secret));
  assert.equal((await p.client.post(`${S}/confirm`, { code: app.next() })).status, 200);
  assert.equal((await p.client.get('/api/v1/admin/operations')).status, 200, 'the new session is verified');
  assert.equal((await p.client.get('/api/v1/identity/me')).body.data.staffNeedsSecondFactor, false);

  const { c } = await login(p.email);
  assert.equal((await c.get('/api/v1/admin/operations')).status, 401, 'password only: finish signing in first');
  assert.equal((await c.post(`${S}/verify`, { code: app.next() })).status, 200);
  assert.equal((await c.get('/api/v1/admin/operations')).status, 200);
});
