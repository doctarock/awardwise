import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase, truncateAll } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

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

test('register creates an account and a session with a secure cookie', async () => {
  const c = api.client();
  const r = await c.post('/api/v1/identity/register', { email: 'New.User@Example.TEST', password: PASSWORD, displayName: 'New User' });
  assert.equal(r.status, 201);
  assert.equal(r.body.data.user.email, 'new.user@example.test');
  assert.ok(r.body.data.csrfToken);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /^aw_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  const me = await c.get('/api/v1/identity/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.displayName, 'New User');
  assert.deepEqual(me.body.data.organisations, []);
});

test('registration validates input and rejects duplicates', async () => {
  const c = api.client();
  const weak = await c.post('/api/v1/identity/register', { email: 'a@example.test', password: 'short', displayName: 'A' });
  assert.equal(weak.status, 400);
  assert.deepEqual(weak.body.error.details, [{ field: 'password', message: 'must be at least 12 characters' }]);
  const extra = await c.post('/api/v1/identity/register', { email: 'a@example.test', password: PASSWORD, displayName: 'A', role: 'admin' });
  assert.equal(extra.status, 400);
  await c.register('dup@example.test');
  const dup = await api.client().post('/api/v1/identity/register', { email: 'DUP@example.test', password: PASSWORD, displayName: 'B' });
  assert.equal(dup.status, 409);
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
