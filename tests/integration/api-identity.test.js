import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase, truncateAll } from '../helpers/db.js';
import { mintRegistrationToken, startApi } from '../helpers/api.js';

let pool;
let api;
const PASSWORD = 'synthetic-password-123';

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  api = await startApi(pool);
});
beforeEach(truncateAll);
after(async () => {
  await api.stop();
  await pool.end();
});

async function ownerQuery(sql, params) {
  const owner = ownerPool();
  try {
    return (await owner.query(sql, params)).rows;
  } finally {
    await owner.end();
  }
}

test('signing up gives no account or session; the emailed link creates both, with the address verified', async () => {
  const c = api.client();
  const r = await c.post('/api/v1/identity/register', { email: 'New.User@Example.TEST', password: PASSWORD, displayName: 'New User' });
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.data, { email: 'new.user@example.test', linkExpiresInHours: 24 });
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal((await c.get('/api/v1/identity/me')).status, 401);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.users WHERE email = 'new.user@example.test'"))[0].n, 0);
  const [pending] = await ownerQuery("SELECT id, password_hash, token_hash, extract(epoch FROM expires_at - created_at)::int AS ttl FROM identity.registrations WHERE email = 'new.user@example.test'");
  assert.match(pending.password_hash, /^scrypt\$/);
  assert.equal(pending.token_hash, null, 'no token until the sender mints it');
  assert.equal(pending.ttl, 24 * 3600);
  const [job] = await ownerQuery("SELECT queue, payload FROM platform.jobs WHERE job_type = 'notify.send_registration'");
  assert.deepEqual(job, { queue: 'notify', payload: { registrationId: pending.id } });
  // A password login does nothing before the link is opened.
  assert.equal((await api.client().post('/api/v1/identity/login', { email: 'new.user@example.test', password: PASSWORD })).status, 401);

  const token = await mintRegistrationToken('new.user@example.test');
  const done = await c.post('/api/v1/identity/register/complete', { token });
  assert.equal(done.status, 201);
  assert.equal(done.body.data.user.email, 'new.user@example.test');
  assert.equal(done.body.data.user.emailVerified, true);
  assert.ok(done.body.data.csrfToken);
  assert.match(done.headers.get('set-cookie'), /^aw_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  const me = await c.get('/api/v1/identity/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.displayName, 'New User');
  assert.deepEqual(me.body.data.organisations, []);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.registrations"))[0].n, 0, 'the pending registration is gone');
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM audit.events WHERE action = 'identity.registered'"))[0].n, 1);

  const again = await api.client().post('/api/v1/identity/register/complete', { token });
  assert.equal(again.status, 400);
  assert.match(again.body.error.message, /invalid, has already been used, or has expired/);
  for (const bad of ['not-a-token', 'A'.repeat(43)]) {
    assert.equal((await api.client().post('/api/v1/identity/register/complete', { token: bad })).status, 400);
  }
});

test('signing up with an address that has an account answers exactly as for a new one, and changes nothing', async () => {
  const c = api.client();
  const weak = await c.post('/api/v1/identity/register', { email: 'a@example.test', password: 'short', displayName: 'A' });
  assert.equal(weak.status, 400);
  assert.deepEqual(weak.body.error.details, [{ field: 'password', message: 'must be at least 12 characters' }]);
  const extra = await c.post('/api/v1/identity/register', { email: 'a@example.test', password: PASSWORD, displayName: 'A', role: 'admin' });
  assert.equal(extra.status, 400);

  await api.client().register('dup@example.test', 'Original Name');
  const fresh = await api.client().post('/api/v1/identity/register', { email: 'fresh@example.test', password: 'another-password-456', displayName: 'B' });
  const dup = await api.client().post('/api/v1/identity/register', { email: 'DUP@example.test', password: 'another-password-456', displayName: 'B' });
  assert.equal(dup.status, fresh.status);
  assert.deepEqual(Object.keys(dup.body.data), Object.keys(fresh.body.data));
  assert.equal(dup.body.data.linkExpiresInHours, fresh.body.data.linkExpiresInHours);
  assert.equal(dup.headers.get('set-cookie'), null);
  assert.equal(dup.headers.get('content-length'), String(Number(fresh.headers.get('content-length')) - 'fresh'.length + 'dup'.length));

  // The account is untouched: the old password works, the new one does not, the name is unchanged.
  const ok = api.client();
  assert.equal((await ok.post('/api/v1/identity/login', { email: 'dup@example.test', password: PASSWORD })).status, 200);
  assert.equal((await ok.get('/api/v1/identity/me')).body.data.user.displayName, 'Original Name');
  assert.equal((await api.client().post('/api/v1/identity/login', { email: 'dup@example.test', password: 'another-password-456' })).status, 401);

  // Even a link for that registration creates nothing, and clears the pending sign-ups for the address.
  const token = await mintRegistrationToken('dup@example.test');
  assert.equal((await api.client().post('/api/v1/identity/register/complete', { token })).status, 400);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.users WHERE email = 'dup@example.test'"))[0].n, 1);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.registrations WHERE email = 'dup@example.test'"))[0].n, 0);
});

test('of two links for one address, only the first opened creates the account', async () => {
  await api.client().post('/api/v1/identity/register', { email: 'twice@example.test', password: PASSWORD, displayName: 'First' });
  const first = await mintRegistrationToken('twice@example.test');
  await api.client().post('/api/v1/identity/register', { email: 'twice@example.test', password: 'second-password-789', displayName: 'Second' });
  const second = await mintRegistrationToken('twice@example.test');
  assert.equal((await api.client().post('/api/v1/identity/register/complete', { token: second })).status, 201);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.registrations WHERE email = 'twice@example.test'"))[0].n, 0, 'the other sign-up is withdrawn');
  assert.equal((await api.client().post('/api/v1/identity/register/complete', { token: first })).status, 400);
  const [u] = await ownerQuery("SELECT display_name FROM identity.users WHERE email = 'twice@example.test'");
  assert.equal(u.display_name, 'Second');
});

test('an expired registration link creates nothing', async () => {
  await api.client().post('/api/v1/identity/register', { email: 'late@example.test', password: PASSWORD, displayName: 'Late' });
  const token = await mintRegistrationToken('late@example.test');
  await ownerQuery("UPDATE identity.registrations SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE email = 'late@example.test'");
  assert.equal((await api.client().post('/api/v1/identity/register/complete', { token })).status, 400);
  assert.equal((await ownerQuery("SELECT count(*)::int AS n FROM identity.users WHERE email = 'late@example.test'"))[0].n, 0);
});

test('sign-ups are limited per address, whether or not it has an account', async () => {
  await api.client().register('limited@example.test');
  for (const email of ['limited@example.test', 'unused@example.test']) {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await api.client().post('/api/v1/identity/register', { email, password: PASSWORD, displayName: 'L' })).status);
    }
    // limited@ already used one sign-up of its 5 when its account was made.
    assert.deepEqual(statuses, email === 'unused@example.test' ? [202, 202, 202, 202, 202, 429] : [202, 202, 202, 202, 429, 429]);
  }
});

test('without email, signing up is refused rather than creating an account it cannot confirm', async () => {
  const noMail = await startApi(pool, { MAIL_DRIVER: 'disabled' });
  try {
    const r = await noMail.client().post('/api/v1/identity/register', { email: 'nomail@example.test', password: PASSWORD, displayName: 'N' });
    assert.equal(r.status, 503);
    assert.equal((await ownerQuery('SELECT count(*)::int AS n FROM identity.registrations'))[0].n, 0);
  } finally {
    await noMail.stop();
  }
});

test('passwords are stored as scrypt hashes, never plaintext', async () => {
  await api.client().register('hash@example.test');
  const owner = ownerPool();
  try {
    const { rows } = await owner.query("SELECT password_hash FROM identity.users WHERE email = 'hash@example.test'");
    assert.match(rows[0].password_hash, /^scrypt\$/);
    assert.ok(!rows[0].password_hash.includes(PASSWORD));
  } finally {
    await owner.end();
  }
});

test('login succeeds with correct credentials and fails generically otherwise', async () => {
  await api.client().register('login@example.test');
  const good = await api.client().post('/api/v1/identity/login', { email: 'LOGIN@example.test', password: PASSWORD });
  assert.equal(good.status, 200);
  assert.ok(good.headers.get('set-cookie'));
  const wrong = await api.client().post('/api/v1/identity/login', { email: 'login@example.test', password: 'wrong-password-123' });
  const unknown = await api.client().post('/api/v1/identity/login', { email: 'nobody@example.test', password: 'wrong-password-123' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error.message, unknown.body.error.message, 'no account enumeration via messages');
  assert.equal(wrong.headers.get('set-cookie'), null);
});

test('login attempts are throttled per email address', async () => {
  await api.client().register('throttle@example.test');
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await api.client().post('/api/v1/identity/login', { email: 'throttle@example.test', password: 'wrong-password-123' })).status);
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.equal(statuses[10], 429);
  const blocked = await api.client().post('/api/v1/identity/login', { email: 'throttle@example.test', password: PASSWORD });
  assert.equal(blocked.status, 429, 'even the right password is refused while throttled');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

test('failed logins are audited without the attempted password', async () => {
  await api.client().register('audit@example.test');
  await api.client().post('/api/v1/identity/login', { email: 'audit@example.test', password: 'wrong-password-123' });
  const owner = ownerPool();
  try {
    const { rows } = await owner.query("SELECT outcome, details::text AS d FROM audit.events WHERE action = 'identity.login'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'failure');
    assert.ok(!rows[0].d.includes('wrong-password'));
  } finally {
    await owner.end();
  }
});

test('protected routes require a session; garbage cookies are rejected', async () => {
  assert.equal((await api.client().get('/api/v1/identity/me')).status, 401);
  const r = await api.client().get('/api/v1/identity/me', { headers: { cookie: 'aw_session=not-a-real-token' } });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'authentication_required');
});

test('unsafe requests require the CSRF token and a same-origin Origin', async () => {
  const c = api.client();
  await c.register('csrf@example.test');
  const noToken = await c.patch('/api/v1/identity/me', { displayName: 'X' }, { csrf: false });
  assert.equal(noToken.status, 403);
  const badToken = await c.patch('/api/v1/identity/me', { displayName: 'X' }, { csrf: false, headers: { 'x-csrf-token': 'forged' } });
  assert.equal(badToken.status, 403);
  const crossOrigin = await c.patch('/api/v1/identity/me', { displayName: 'X' }, { headers: { origin: 'https://evil.example' } });
  assert.equal(crossOrigin.status, 403);
  const crossOriginLogin = await api.client().post('/api/v1/identity/login', { email: 'csrf@example.test', password: PASSWORD }, { headers: { origin: 'https://evil.example' } });
  assert.equal(crossOriginLogin.status, 403, 'login CSRF is blocked too');
  const good = await c.patch('/api/v1/identity/me', { displayName: 'Renamed' }, { headers: { origin: api.config.PUBLIC_BASE_URL } });
  assert.equal(good.status, 200);
  assert.equal(good.body.data.user.displayName, 'Renamed');
});

test('logout revokes the session immediately', async () => {
  const c = api.client();
  await c.register('logout@example.test');
  const cookie = c.cookie;
  const r = await c.post('/api/v1/identity/logout');
  assert.equal(r.status, 204);
  assert.match(r.headers.get('set-cookie'), /Max-Age=0/);
  const reuse = await api.client().get('/api/v1/identity/me', { headers: { cookie } });
  assert.equal(reuse.status, 401, 'old cookie no longer works');
});

test('users can list and revoke their own sessions only', async () => {
  const c1 = api.client();
  await c1.register('sessions@example.test');
  const c2 = api.client();
  await c2.post('/api/v1/identity/login', { email: 'sessions@example.test', password: PASSWORD });
  const list = await c1.get('/api/v1/identity/sessions');
  assert.equal(list.body.data.length, 2);
  assert.equal(list.body.data.filter((s) => s.current).length, 1);
  const other = list.body.data.find((s) => !s.current);
  assert.equal((await c1.delete(`/api/v1/identity/sessions/${other.id}`)).status, 204);
  assert.equal((await c2.get('/api/v1/identity/me')).status, 401);

  const stranger = api.client();
  await stranger.register('stranger@example.test');
  const mine = (await c1.get('/api/v1/identity/sessions')).body.data[0];
  assert.equal((await stranger.delete(`/api/v1/identity/sessions/${mine.id}`)).status, 404);
  assert.equal((await c1.get('/api/v1/identity/me')).status, 200);
});

test('changing password revokes other sessions and requires the current password', async () => {
  const c1 = api.client();
  await c1.register('pw@example.test');
  const c2 = api.client();
  await c2.post('/api/v1/identity/login', { email: 'pw@example.test', password: PASSWORD });
  const wrong = await c1.post('/api/v1/identity/password', { currentPassword: 'not-the-password', newPassword: 'brand-new-password-456' });
  assert.equal(wrong.status, 401);
  const r = await c1.post('/api/v1/identity/password', { currentPassword: PASSWORD, newPassword: 'brand-new-password-456' });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.revokedSessions, 1);
  assert.equal((await c1.get('/api/v1/identity/me')).status, 200, 'current session survives');
  assert.equal((await c2.get('/api/v1/identity/me')).status, 401, 'other sessions revoked');
  assert.equal((await api.client().post('/api/v1/identity/login', { email: 'pw@example.test', password: PASSWORD })).status, 401);
  assert.equal((await api.client().post('/api/v1/identity/login', { email: 'pw@example.test', password: 'brand-new-password-456' })).status, 200);
});

test('expired and deactivated sessions are rejected', async () => {
  const c = api.client();
  const user = await c.register('expiry@example.test');
  const owner = ownerPool();
  try {
    await owner.query("UPDATE identity.sessions SET idle_expires_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
    assert.equal((await c.get('/api/v1/identity/me')).status, 401);
    const c2 = api.client();
    await c2.post('/api/v1/identity/login', { email: 'expiry@example.test', password: PASSWORD });
    await owner.query("UPDATE identity.users SET status = 'deactivated' WHERE id = $1", [user.id]);
    assert.equal((await c2.get('/api/v1/identity/me')).status, 401);
    assert.equal((await api.client().post('/api/v1/identity/login', { email: 'expiry@example.test', password: PASSWORD })).status, 401);
  } finally {
    await owner.end();
  }
});

test('weak password hashes are upgraded on login', async () => {
  // Register with a deliberately low cost, then log in through an API configured with a higher cost.
  await api.client().register('rehash@example.test');
  const stronger = await startApi(pool, { PASSWORD_SCRYPT_N: '2048' });
  const owner = ownerPool();
  try {
    assert.equal((await stronger.client().post('/api/v1/identity/login', { email: 'rehash@example.test', password: PASSWORD })).status, 200);
    const { rows } = await owner.query("SELECT password_hash FROM identity.users WHERE email = 'rehash@example.test'");
    assert.match(rows[0].password_hash, /^scrypt\$2048\$/);
  } finally {
    await owner.end();
    await stronger.stop();
  }
});
