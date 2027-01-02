/**
 * Email links (verification, password reset), the notification board and
 * email delivery, end to end: the real API and worker against PostgreSQL,
 * with the file mail driver (messages read back from disk). People and
 * addresses are SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createWorker } from '#platform/worker-runtime.js';
import { createMailer } from '#notify/mailer.js';
import { createNotifyModule } from '#notify/module.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

let pool;
let owner;
let api;
let mailDir;
let worker;

const q = async (sql, params) => (await owner.query(sql, params)).rows;
const uniqueEmail = (label) => `${label}-${randomUUID().slice(0, 8)}@example.test`;

function makeWorker(modules, id) {
  const { handlers, subscriptions } = buildRegistry(modules);
  return createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: id, queues: ['default', 'notify'], concurrency: 2 });
}

/** Run jobs until nothing is pending (retry delays are skipped). */
async function runWorker(w = worker) {
  for (let i = 0; i < 30; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await w.tick();
    await w.drain();
    const pending = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !pending && !undispatched) return;
  }
  throw new Error('the worker did not settle');
}

function parseEml(data) {
  const [head, body] = data.split('\r\n\r\n');
  const headers = {};
  for (const line of head.split('\r\n')) headers[line.slice(0, line.indexOf(':')).toLowerCase()] = line.slice(line.indexOf(':') + 1).trim();
  return { headers, to: headers.to, subject: headers.subject, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') };
}

async function mailTo(address) {
  const files = (await readdir(mailDir)).filter((f) => f.endsWith('.eml')).sort();
  const all = await Promise.all(files.map(async (f) => parseEml(await readFile(path.join(mailDir, f), 'utf8'))));
  return all.filter((m) => m.to === address);
}

const tokenIn = (text) => /[?&]token=([A-Za-z0-9_-]{43})(?:\s|$)/.exec(text)?.[1] ?? null;
const sha256 = (s) => createHash('sha256').update(s).digest();

/**
 * A new account. Signing up verifies the address (ADR-0036); `unverified`
 * gives an account like those made before that, which asks for a
 * verification link.
 */
async function signUp(label, { unverified = false } = {}) {
  const client = api.client();
  const email = uniqueEmail(label);
  const user = await client.register(email, `Synthetic ${label}`);
  if (unverified) {
    await owner.query('UPDATE identity.users SET email_verified_at = NULL WHERE id = $1', [user.id]);
    assert.equal((await client.post('/api/v1/identity/email-verification')).status, 202);
  }
  return { client, user, email };
}

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  mailDir = await mkdtemp(path.join(tmpdir(), 'aw-mail-'));
  api = await startApi(pool, { MAIL_DRIVER: 'file', MAIL_FROM: 'AwardWise <no-reply@example.test>', MAIL_FILE_PATH: mailDir, PUBLIC_BASE_URL: 'https://app.example.test' });
  worker = makeWorker(defaultModules({ config: api.config, version: 'test' }), 'notify-test');
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(mailDir, { recursive: true, force: true });
});

describe('email verification', () => {
  test('asking emails a single-use link; only the hash of its token is stored, nowhere else', async () => {
    const { client, user, email } = await signUp('verify', { unverified: true });
    const [row] = await q("SELECT id, token_hash, sent_at, expires_at - created_at AS ttl FROM identity.email_tokens WHERE user_id = $1 AND purpose = 'verify_email'", [user.id]);
    assert.equal(row.token_hash, null, 'no token until the sender mints it');
    assert.equal((await q("SELECT queue FROM platform.jobs WHERE job_type = 'notify.send_email_token' AND payload->>'tokenId' = $1", [row.id]))[0].queue, 'notify');

    await runWorker();
    const mail = await mailTo(email);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].subject, 'Confirm your email address for AwardWise');
    assert.match(mail[0].text, /https:\/\/app\.example\.test\/account\/#\/verify-email\?token=/);
    assert.match(mail[0].text, /expires in 24 hours/);
    const token = tokenIn(mail[0].text);
    assert.ok(token);
    const [stored] = await q('SELECT token_hash, sent_at FROM identity.email_tokens WHERE id = $1', [row.id]);
    assert.deepEqual(stored.token_hash, sha256(token));
    assert.ok(stored.sent_at);
    // The token itself appears in no table.
    const dump = JSON.stringify(await q(`SELECT
      (SELECT json_agg(j) FROM platform.jobs j) AS jobs, (SELECT json_agg(e) FROM platform.outbox_events e) AS events,
      (SELECT json_agg(m) FROM notify.email_messages m) AS messages, (SELECT json_agg(a) FROM audit.events a) AS audit`));
    assert.ok(!dump.includes(token));
    const [log] = await q('SELECT status, kind, subject, to_address FROM notify.email_messages WHERE email_token_id = $1', [row.id]);
    assert.deepEqual(log, { status: 'sent', kind: 'identity.verify_email', subject: 'Confirm your email address for AwardWise', to_address: email });

    assert.equal((await client.get('/api/v1/identity/me')).body.data.user.emailVerified, false);
    const anon = api.client();
    const ok = await anon.post('/api/v1/identity/email-verification/confirm', { token });
    assert.equal(ok.status, 200);
    assert.equal((await client.get('/api/v1/identity/me')).body.data.user.emailVerified, true);
    const again = await anon.post('/api/v1/identity/email-verification/confirm', { token });
    assert.equal(again.status, 400);
    assert.match(again.body.error.message, /invalid, has already been used, or has expired/);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit.events WHERE action = 'identity.email_verified' AND actor_user_id = $1", [user.id]))[0].n, 1);
    assert.deepEqual((await client.post('/api/v1/identity/email-verification')).body.data, { alreadyVerified: true });
  });

  test('asking again withdraws the earlier link; malformed, expired and unknown tokens fail alike', async () => {
    const { client, user, email } = await signUp('resend', { unverified: true });
    await runWorker();
    const first = tokenIn((await mailTo(email))[0].text);
    assert.equal((await client.post('/api/v1/identity/email-verification')).status, 202);
    await runWorker();
    const mails = await mailTo(email);
    assert.equal(mails.length, 2);
    const second = tokenIn(mails[1].text);
    assert.notEqual(first, second);
    const anon = api.client();
    for (const bad of [first, 'short', 'A'.repeat(43), `${second}x`]) {
      assert.equal((await anon.post('/api/v1/identity/email-verification/confirm', { token: bad })).status, 400, bad);
    }
    await owner.query("UPDATE identity.email_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE user_id = $1 AND revoked_at IS NULL", [user.id]);
    assert.equal((await anon.post('/api/v1/identity/email-verification/confirm', { token: second })).status, 400, 'expired');
    assert.equal((await client.get('/api/v1/identity/me')).body.data.user.emailVerified, false);
  });

  test('a link stops working if the account address no longer matches', async () => {
    const { user, email } = await signUp('moved', { unverified: true });
    await runWorker();
    const token = tokenIn((await mailTo(email))[0].text);
    await owner.query('UPDATE identity.users SET email = $2 WHERE id = $1', [user.id, uniqueEmail('moved-new')]);
    assert.equal((await api.client().post('/api/v1/identity/email-verification/confirm', { token })).status, 400);
    assert.equal((await q('SELECT email_verified_at FROM identity.users WHERE id = $1', [user.id]))[0].email_verified_at, null);
  });
});

describe('registration emails (ADR-0036)', () => {
  // Sign-ups from one address are limited (20 an hour); this suite makes many.
  after(() => owner.query('DELETE FROM identity.auth_throttle'));
  const PASSWORD = 'synthetic-password-123';
  const signUpRequest = (email, password = PASSWORD) => api.client().post('/api/v1/identity/register', { email, password, displayName: '<b>Spam me</b> https://evil.example' });

  test('a new address gets a link that creates the account; only the hash of its token is stored', async () => {
    const email = uniqueEmail('newcomer');
    assert.equal((await signUpRequest(email)).status, 202);
    await runWorker();
    const mail = await mailTo(email);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].subject, 'Finish creating your AwardWise account');
    assert.match(mail[0].text, /https:\/\/app\.example\.test\/account\/#\/finish-registration\?token=/);
    assert.match(mail[0].text, /expires in 24 hours/);
    assert.ok(!mail[0].text.includes('Spam me') && !mail[0].text.includes('evil.example'), 'the name typed in is not repeated');
    const token = tokenIn(mail[0].text);
    const [r] = await q('SELECT id, token_hash, sent_at FROM identity.registrations WHERE email = $1', [email]);
    assert.deepEqual(r.token_hash, sha256(token));
    assert.ok(r.sent_at);
    const [log] = await q('SELECT kind, status, user_id FROM notify.email_messages WHERE registration_id = $1', [r.id]);
    assert.deepEqual(log, { kind: 'identity.registration', status: 'sent', user_id: null });
    const dump = JSON.stringify(await q(`SELECT
      (SELECT json_agg(j) FROM platform.jobs j) AS jobs, (SELECT json_agg(m) FROM notify.email_messages m) AS messages,
      (SELECT json_agg(a) FROM audit.events a) AS audit`));
    assert.ok(!dump.includes(token));

    const c = api.client();
    const done = await c.post('/api/v1/identity/register/complete', { token });
    assert.equal(done.status, 201);
    assert.equal((await c.get('/api/v1/identity/me')).body.data.user.emailVerified, true);
    assert.equal((await q('SELECT registration_id FROM notify.email_messages WHERE id = (SELECT id FROM notify.email_messages WHERE to_address = $1)', [email]))[0].registration_id, null, 'the log outlives the registration');
  });

  test('an address with an account gets a notice with no link, and the account is unchanged', async () => {
    const { user, email } = await signUp('existing');
    const before = (await q('SELECT password_hash, display_name FROM identity.users WHERE id = $1', [user.id]))[0];
    assert.equal((await signUpRequest(email, 'another-password-456')).status, 202);
    await runWorker();
    const mail = await mailTo(email);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].subject, 'You already have an AwardWise account');
    assert.match(mail[0].text, /https:\/\/app\.example\.test\/account\/#\/sign-in/);
    assert.match(mail[0].text, /https:\/\/app\.example\.test\/account\/#\/forgot-password/);
    assert.equal(tokenIn(mail[0].text), null, 'no link to follow');
    assert.ok(!mail[0].text.includes('Spam me'));
    const [r] = await q('SELECT id, token_hash, sent_at FROM identity.registrations WHERE email = $1', [email]);
    assert.equal(r.token_hash, null, 'no token was minted');
    assert.ok(r.sent_at);
    const [log] = await q('SELECT kind, status, user_id FROM notify.email_messages WHERE registration_id = $1', [r.id]);
    assert.deepEqual(log, { kind: 'identity.registration_existing', status: 'sent', user_id: user.id });
    assert.deepEqual((await q('SELECT password_hash, display_name FROM identity.users WHERE id = $1', [user.id]))[0], before);
  });

  test('with mail disabled, no registration link is minted and the email is recorded as suppressed', async () => {
    const email = uniqueEmail('quiet');
    await signUpRequest(email);
    await runWorker(makeWorker([createNotifyModule({ config: api.config, mailer: createMailer({ ...api.config, MAIL_DRIVER: 'disabled' }) })], 'no-mail-reg'));
    const [r] = await q('SELECT id, token_hash, sent_at FROM identity.registrations WHERE email = $1', [email]);
    assert.deepEqual([r.token_hash, r.sent_at], [null, null]);
    assert.equal((await q('SELECT status FROM notify.email_messages WHERE registration_id = $1', [r.id]))[0].status, 'suppressed');
  });

  test('the app role cannot read pending registrations, mint a link, or create an account directly', async () => {
    const email = uniqueEmail('direct');
    await signUpRequest(email);
    const c = await pool.connect();
    try {
      for (const sql of [
        'SELECT email FROM identity.registrations',
        "UPDATE identity.registrations SET token_hash = '\\x00'",
        'DELETE FROM identity.registrations',
        `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES (gen_random_uuid(), '${uniqueEmail('x')}', 'X', 'scrypt$x')`,
      ]) {
        await assert.rejects(c.query(sql), /permission denied/, sql);
      }
    } finally {
      c.release();
    }
  });
});

describe('password reset', () => {
  test('the answer is the same whether or not the address has an account', async () => {
    const anon = api.client();
    const unknown = await anon.post('/api/v1/identity/password-reset', { email: uniqueEmail('nobody') });
    const { email } = await signUp('known');
    const known = await anon.post('/api/v1/identity/password-reset', { email });
    assert.equal(unknown.status, 202);
    assert.equal(known.status, 202);
    assert.deepEqual(unknown.body, known.body);
  });

  test('a reset link sets a new password, signs out everywhere, verifies the address and works once', async () => {
    const { client, user, email } = await signUp('reset');
    const other = api.client();
    assert.equal((await other.post('/api/v1/identity/login', { email, password: 'synthetic-password-123' })).status, 200);
    const anon = api.client();
    await anon.post('/api/v1/identity/password-reset', { email });
    await runWorker();
    const mail = (await mailTo(email)).find((m) => m.subject === 'Reset your AwardWise password');
    assert.ok(mail);
    assert.match(mail.text, /\/account\/#\/reset-password\?token=/);
    assert.match(mail.text, /expires in 1 hour/);
    const token = tokenIn(mail.text);

    const weak = await anon.post('/api/v1/identity/password-reset/confirm', { token, newPassword: 'short' });
    assert.equal(weak.status, 400);
    const done = await anon.post('/api/v1/identity/password-reset/confirm', { token, newPassword: 'a-new-synthetic-password-456' });
    assert.equal(done.status, 200);
    assert.equal((await client.get('/api/v1/identity/me')).status, 401, 'signed out');
    assert.equal((await other.get('/api/v1/identity/me')).status, 401, 'signed out everywhere');
    assert.equal((await anon.post('/api/v1/identity/login', { email, password: 'synthetic-password-123' })).status, 401);
    const fresh = api.client();
    const login = await fresh.post('/api/v1/identity/login', { email, password: 'a-new-synthetic-password-456' });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.user.emailVerified, true, 'the link proved control of the address');
    assert.equal((await anon.post('/api/v1/identity/password-reset/confirm', { token, newPassword: 'another-synthetic-pass-789' })).status, 400, 'single use');
    assert.equal((await q("SELECT count(*)::int AS n FROM audit.events WHERE action = 'identity.password_reset' AND actor_user_id = $1", [user.id]))[0].n, 1);
  });

  test('a verification token cannot reset a password, and a reset token cannot verify', async () => {
    const { email } = await signUp('cross', { unverified: true });
    await runWorker();
    const verifyToken = tokenIn((await mailTo(email))[0].text);
    const anon = api.client();
    assert.equal((await anon.post('/api/v1/identity/password-reset/confirm', { token: verifyToken, newPassword: 'a-new-synthetic-password-456' })).status, 400);
    await anon.post('/api/v1/identity/password-reset', { email });
    await runWorker();
    const resetToken = tokenIn((await mailTo(email)).find((m) => m.subject.startsWith('Reset')).text);
    assert.equal((await anon.post('/api/v1/identity/email-verification/confirm', { token: resetToken })).status, 400);
  });
});

describe('notification board', () => {
  let alice;
  let bob;
  const ids = [];

  before(async () => {
    alice = await signUp('alice');
    bob = await signUp('bob');
    // Five SYNTHETIC notifications for Alice, one for Bob, inserted as the owner.
    for (let i = 0; i < 5; i++) {
      const [n] = await q(
        `INSERT INTO notify.notifications (user_id, kind, title, body, link, source_event_id, created_at)
         VALUES ($1, 'ingest.change_detected', $2, 'Synthetic body', '/admin/#/ingest', gen_random_uuid(), now() - make_interval(mins => $3)) RETURNING id`,
        [alice.user.id, `Synthetic ${i}`, 10 - i],
      );
      ids.push(n.id);
    }
    await q("INSERT INTO notify.notifications (user_id, kind, title, body, source_event_id) VALUES ($1, 'ingest.change_detected', 'For Bob', 'x', gen_random_uuid())", [bob.user.id]);
  });

  test('lists your own notifications newest first, and pages through them exactly once', async () => {
    const seen = [];
    let cursor = null;
    do {
      const r = await alice.client.get(`/api/v1/notifications?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(r.status, 200);
      assert.equal(r.body.meta.unread, 5);
      seen.push(...r.body.data.map((n) => n.title));
      cursor = r.body.meta.page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, ['Synthetic 4', 'Synthetic 3', 'Synthetic 2', 'Synthetic 1', 'Synthetic 0']);
    assert.equal((await bob.client.get('/api/v1/notifications')).body.data.length, 1);
  });

  test('marks one read or unread, or all read; filters unread; never touches anyone else\'s', async () => {
    const c = alice.client;
    const read = await c.post(`/api/v1/notifications/${ids[0]}/read`);
    assert.ok(read.body.data.readAt);
    const firstReadAt = read.body.data.readAt;
    assert.equal((await c.post(`/api/v1/notifications/${ids[0]}/read`)).body.data.readAt, firstReadAt, 'reading again keeps the first time');
    assert.equal((await c.get('/api/v1/notifications/summary')).body.data.unread, 4);
    assert.equal((await c.get('/api/v1/notifications?unread=true')).body.data.length, 4);
    assert.equal((await c.post(`/api/v1/notifications/${ids[0]}/unread`)).body.data.readAt, null);
    assert.equal((await bob.client.post(`/api/v1/notifications/${ids[1]}/read`)).status, 404);
    assert.equal((await c.post('/api/v1/notifications/not-a-uuid/read')).status, 404);
    assert.equal((await c.get('/api/v1/notifications?unread=maybe')).status, 400);
    assert.equal((await c.post('/api/v1/notifications/read-all')).body.data.updated, 5);
    assert.equal((await c.get('/api/v1/notifications/summary')).body.data.unread, 0);
    assert.equal((await bob.client.get('/api/v1/notifications/summary')).body.data.unread, 1, 'Bob is untouched');
  });

  test('email preferences: staff kinds to staff only, organisation kinds to members only; choices are saved per person', async () => {
    const kinds = (r) => r.body.data.map((p) => p.kind);
    // Bob is neither staff nor a member of any organisation: personal kinds only.
    const bobs = (await bob.client.get('/api/v1/notifications/preferences')).body.data;
    assert.ok(bobs.length > 0 && bobs.every((p) => p.audience === 'personal'), JSON.stringify(bobs.map((p) => p.audience)));
    await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'kb_editor')", [alice.user.id]);
    const prefs = await alice.client.get('/api/v1/notifications/preferences');
    assert.ok(kinds(prefs).includes('kb.version_auto_published'));
    const auto = prefs.body.data.find((p) => p.kind === 'kb.version_auto_published');
    assert.deepEqual([auto.email, auto.emailDefault, auto.chosen], [true, true, false]);
    assert.equal((await alice.client.request('PUT', '/api/v1/notifications/preferences/kb.version_auto_published', { email: false })).status, 204);
    const after = (await alice.client.get('/api/v1/notifications/preferences')).body.data.find((p) => p.kind === 'kb.version_auto_published');
    assert.deepEqual([after.email, after.chosen], [false, true]);
    assert.equal((await alice.client.request('PUT', '/api/v1/notifications/preferences/no.such_kind', { email: false })).status, 404);
    assert.equal((await alice.client.request('PUT', '/api/v1/notifications/preferences/kb.version_auto_published', { email: 'no' })).status, 400);
    assert.equal((await q('SELECT count(*)::int AS n FROM notify.preferences WHERE user_id = $1', [bob.user.id]))[0].n, 0);
  });
});

describe('delivery', () => {
  /** A staff member, optionally with a verified address. */
  async function staff(label, { verified = true, role = 'kb_editor' } = {}) {
    const p = await signUp(label);
    await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [p.user.id, role]);
    if (!verified) await owner.query('UPDATE identity.users SET email_verified_at = NULL WHERE id = $1', [p.user.id]);
    return p;
  }

  /** Record a SYNTHETIC outbox event. */
  async function event(type, payload) {
    const [e] = await q("INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload) VALUES ('test', 'x', $1, $2::jsonb) RETURNING event_id", [type, JSON.stringify(payload)]);
    return e.event_id;
  }

  test('fan-out is idempotent, emails only verified people who want it, and records each delivery', async () => {
    await runWorker();
    await q('TRUNCATE notify.email_messages, notify.notifications CASCADE');
    const keen = await staff('keen');
    const unverified = await staff('unverified', { verified: false });
    const optedOut = await staff('optedout');
    await q("INSERT INTO notify.preferences (user_id, kind, email) VALUES ($1, 'ingest.change_detected', false)", [optedOut.user.id]);
    // Both opt in, so only verification separates them.
    await q("INSERT INTO notify.preferences (user_id, kind, email) VALUES ($1, 'ingest.change_detected', true), ($2, 'ingest.change_detected', true)", [keen.user.id, unverified.user.id]);
    const outsider = await signUp('outsider');
    // A change notification needs a change row; use the deliver handler directly with a stub renderer instead.
    const { RENDERERS } = await import('#notify/renderers.js');
    RENDERERS['test.synthetic_event'] = async ({ c }) => [{
      kind: 'ingest.change_detected',
      recipients: (await c.query('SELECT user_id FROM identity.platform_admins WHERE revoked_at IS NULL')).rows.map((r) => r.user_id),
      title: 'Synthetic change', body: 'Synthetic body', link: '/admin/#/ingest',
    }];
    try {
      const w = makeWorker([createNotifyModule({ config: api.config, mailer: createMailer(api.config) })], 'fanout');
      const { subscriptions } = buildRegistry([createNotifyModule({ config: api.config })]);
      assert.deepEqual(subscriptions.jobTypesFor('test.synthetic_event'), ['notify.deliver']);
      const eventId = await event('test.synthetic_event', {});
      await runWorker(w);
      const recipients = new Set((await q('SELECT user_id FROM notify.notifications WHERE source_event_id = $1', [eventId])).map((r) => r.user_id));
      for (const p of [keen, unverified, optedOut]) assert.ok(recipients.has(p.user.id));
      assert.ok(!recipients.has(outsider.user.id));
      const emails = await q('SELECT user_id, status FROM notify.email_messages WHERE notification_id IS NOT NULL');
      assert.deepEqual(emails.filter((m) => [keen, unverified, optedOut].some((p) => p.user.id === m.user_id)), [{ user_id: keen.user.id, status: 'sent' }]);
      const mail = (await mailTo(keen.email)).find((m) => m.subject === 'Synthetic change');
      assert.match(mail.text, /Open it in AwardWise: https:\/\/app\.example\.test\/admin\/#\/ingest/);

      // Re-running the same event creates nothing new.
      const before = (await q('SELECT count(*)::int AS n FROM notify.notifications'))[0].n;
      await owner.query("UPDATE platform.jobs SET status = 'pending', attempts = 0 WHERE job_type = 'notify.deliver' AND payload->>'eventId' = $1", [eventId]);
      await runWorker(w);
      assert.equal((await q('SELECT count(*)::int AS n FROM notify.notifications'))[0].n, before);
      assert.equal((await mailTo(keen.email)).filter((m) => m.subject === 'Synthetic change').length, 1);
    } finally {
      delete RENDERERS['test.synthetic_event'];
    }
  });

  test('a permanent refusal fails the message; a transient one is retried; disabled mail is recorded as suppressed', async () => {
    const p = await staff('flaky');
    let calls = 0;
    const flaky = { driver: 'stub', enabled: true, async send() { calls += 1; if (calls === 1) throw Object.assign(new Error('try later'), { permanent: false }); return { messageId: '<stub@example.test>' }; } };
    const refusing = { driver: 'stub', enabled: true, async send() { throw Object.assign(new Error('SMTP RCPT TO was refused (550)'), { permanent: true }); } };
    const disabled = createMailer({ ...api.config, MAIL_DRIVER: 'disabled' });
    const insertMessage = async () => {
      const [n] = await q("INSERT INTO notify.notifications (user_id, kind, title, body, source_event_id) VALUES ($1, 'ingest.change_detected', 'Stub', 'Stub', gen_random_uuid()) RETURNING id", [p.user.id]);
      const [m] = await q("INSERT INTO notify.email_messages (user_id, to_address, kind, subject, notification_id) VALUES ($1, $2, 'ingest.change_detected', 'Stub', $3) RETURNING id", [p.user.id, p.email, n.id]);
      await q("INSERT INTO platform.jobs (queue, job_type, payload, idempotency_key, max_attempts) VALUES ('notify', 'notify.send_email', $1::jsonb, $2, 3)", [JSON.stringify({ messageId: m.id }), m.id]);
      return m.id;
    };
    const status = async (id) => (await q('SELECT status, attempts, last_error FROM notify.email_messages WHERE id = $1', [id]))[0];

    const a = await insertMessage();
    await runWorker(makeWorker([createNotifyModule({ config: api.config, mailer: flaky })], 'flaky'));
    assert.deepEqual(await status(a), { status: 'sent', attempts: 2, last_error: null });

    const b = await insertMessage();
    await runWorker(makeWorker([createNotifyModule({ config: api.config, mailer: refusing })], 'refusing'));
    const s = await status(b);
    assert.deepEqual([s.status, s.attempts], ['failed', 1]);
    assert.match(s.last_error, /refused \(550\)/);
    assert.equal((await q("SELECT status FROM platform.jobs WHERE job_type = 'notify.send_email' AND payload->>'messageId' = $1", [b]))[0].status, 'dead');

    const c = await insertMessage();
    await runWorker(makeWorker([createNotifyModule({ config: api.config, mailer: disabled })], 'disabled'));
    assert.equal((await status(c)).status, 'suppressed');
  });

  test('with mail disabled, a link is never minted and the delivery is recorded as suppressed', async () => {
    const disabledWorker = makeWorker([createNotifyModule({ config: api.config, mailer: createMailer({ ...api.config, MAIL_DRIVER: 'disabled' }) })], 'no-mail');
    const { user } = await signUp('nomail', { unverified: true });
    await runWorker(disabledWorker);
    const [t] = await q("SELECT id, token_hash, sent_at FROM identity.email_tokens WHERE user_id = $1", [user.id]);
    assert.deepEqual([t.token_hash, t.sent_at], [null, null]);
    assert.equal((await q('SELECT status FROM notify.email_messages WHERE email_token_id = $1', [t.id]))[0].status, 'suppressed');
  });

  test('the delivery log is visible to platform administrators only', async () => {
    const admin = await staff('opsadmin', { role: 'platform_admin' });
    const editor = await staff('opseditor');
    const r = await admin.client.get('/api/v1/admin/email-messages?limit=200');
    assert.equal(r.status, 200);
    assert.ok(r.body.data.length > 0);
    assert.ok(r.body.data.every((m) => !('body' in m)));
    assert.equal((await editor.client.get('/api/v1/admin/email-messages')).status, 403);
    assert.equal((await api.client().get('/api/v1/admin/email-messages')).status, 401);
  });
});
