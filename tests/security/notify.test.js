/**
 * Notifications, email delivery and email links, enforced by the database
 * (ADR-0013). All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

/** Table-level privileges of the notify role. Changing this list needs review (ADR-0013). */
const NOTIFY_TABLE_PRIVILEGES = [
  'notify.email_messages:SELECT',
  'notify.preferences:SELECT',
  'platform.jobs:INSERT', 'platform.jobs:SELECT',
  'tenancy.role_permissions:SELECT',
];

/** Column privileges of the notify role. Changing this list needs review (ADR-0013). */
const NOTIFY_COLUMN_PRIVILEGES = {
  'identity.email_tokens:SELECT': ['created_at', 'email', 'expires_at', 'id', 'purpose', 'revoked_at', 'sent_at', 'used_at', 'user_id'],
  'identity.email_tokens:UPDATE': ['sent_at', 'token_hash'],
  'identity.platform_admins:SELECT': ['revoked_at', 'role', 'user_id'],
  // ADR-0036: sending a sign-up its link or notice. Never the password hash.
  'identity.registrations:SELECT': ['created_at', 'email', 'expires_at', 'id', 'sent_at'],
  'identity.registrations:UPDATE': ['sent_at', 'token_hash'],
  'identity.users:SELECT': ['display_name', 'email', 'email_verified_at', 'id', 'status'],
  'ingest.changes:SELECT': ['feed_id', 'id', 'significance', 'status'],
  'ingest.extractions:SELECT': ['auto_publication', 'effective_from', 'id', 'instrument_code', 'status', 'trigger'],
  'ingest.feeds:SELECT': ['id', 'name'],
  'kb.instrument_versions:SELECT': ['id', 'instrument_id', 'published_at', 'status', 'version_label'],
  'kb.instruments:SELECT': ['code', 'id', 'title'],
  'notify.email_messages:INSERT': ['email_token_id', 'invitation_id', 'kind', 'notification_id', 'registration_id', 'status', 'subject', 'to_address', 'user_id'],
  'notify.email_messages:UPDATE': ['attempts', 'last_error', 'provider_message_id', 'sent_at', 'status'],
  'notify.notifications:INSERT': ['body', 'kind', 'link', 'source_event_id', 'title', 'user_id'],
  'notify.notifications:SELECT': ['body', 'created_at', 'id', 'kind', 'link', 'source_event_id', 'title', 'user_id'],
  'platform.outbox_events:SELECT': ['aggregate_id', 'aggregate_type', 'event_id', 'event_type', 'occurred_at', 'organisation_id', 'payload'],
  // Milestone 007: addressing employer members, and sending invitations.
  'tenancy.memberships:SELECT': ['organisation_id', 'role_key', 'status', 'user_id'],
  'tenancy.organisations:SELECT': ['id', 'legal_name', 'status', 'trading_name'],
  'workforce.change_requests:SELECT': ['id', 'organisation_id', 'requested_by', 'status'],
  // Milestone 012: addressing disputes (never their statement or response).
  'workforce.disputes:SELECT': ['id', 'organisation_id', 'outcome', 'raised_by', 'status'],
  'workforce.employment_links:SELECT': ['closed_by', 'id', 'organisation_id', 'status', 'user_id'],
  'workforce.invitations:SELECT': ['accepted_at', 'created_at', 'created_by', 'email', 'expires_at', 'id', 'organisation_id', 'revoked_at', 'sent_at'],
  'workforce.invitations:UPDATE': ['sent_at', 'token_hash'],
};

let app;
let owner;
const sha = (s) => createHash('sha256').update(s).digest();
const deniedCode = (p) => p.then(() => null, (e) => e.code);
const asNotify = (fn) => withTransaction(app, async (c) => {
  await c.query('SET LOCAL ROLE awardwise_notify');
  return fn(c);
});
const as = (userId, fn) => asContext(app, { userId }, fn);

async function notification(userId, over = {}) {
  const { rows } = await owner.query(
    `INSERT INTO notify.notifications (user_id, kind, title, body, link, source_event_id)
     VALUES ($1, 'ingest.change_detected', 'Synthetic', 'Synthetic', $2, gen_random_uuid()) RETURNING id`,
    [userId, over.link ?? '/admin/#/ingest'],
  );
  return rows[0].id;
}

async function token(userId, { purpose = 'verify_email', raw = `tok-${Math.random()}`, expired = false, email } = {}) {
  const e = email ?? (await owner.query('SELECT email FROM identity.users WHERE id = $1', [userId])).rows[0].email;
  const { rows } = await owner.query(
    `INSERT INTO identity.email_tokens (user_id, purpose, email, token_hash, created_at, expires_at)
     VALUES ($1, $2, $3, $4, now() - interval '2 hours', CASE WHEN $5 THEN now() - interval '1 hour' ELSE now() + interval '1 hour' END) RETURNING id`,
    [userId, purpose, e, sha(raw), expired],
  );
  return { id: rows[0].id, raw };
}

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('the notify role', () => {
  test('the app role may assume it but does not inherit it; it cannot log in or bypass RLS', async () => {
    const { rows } = await owner.query(
      "SELECT inherit_option, set_option, admin_option FROM pg_auth_members WHERE roleid = 'awardwise_notify'::regrole AND member = 'awardwise_app'::regrole",
    );
    assert.deepEqual(rows, [{ inherit_option: false, set_option: true, admin_option: false }]);
    assert.deepEqual((await owner.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'awardwise_notify'")).rows[0],
      { rolcanlogin: false, rolsuper: false, rolbypassrls: false });
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM pg_auth_members WHERE roleid = 'awardwise_notify'::regrole")).rows[0].n, 1, 'only the app role is a member');
  });

  test('its table and column privileges match the reviewed lists', async () => {
    const tables = await owner.query(
      `SELECT table_schema || '.' || table_name || ':' || privilege_type AS p FROM information_schema.role_table_grants
        WHERE grantee = 'awardwise_notify' ORDER BY 1`,
    );
    assert.deepEqual(tables.rows.map((r) => r.p), NOTIFY_TABLE_PRIVILEGES);
    const cols = await owner.query(
      `SELECT table_schema || '.' || table_name || ':' || privilege_type AS k, array_agg(column_name::text ORDER BY column_name) AS cols
         FROM information_schema.column_privileges WHERE grantee = 'awardwise_notify'
          AND (table_schema || '.' || table_name || ':' || privilege_type) <> ALL($1)
        GROUP BY 1 ORDER BY 1`,
      [NOTIFY_TABLE_PRIVILEGES],
    );
    assert.deepEqual(Object.fromEntries(cols.rows.map((r) => [r.k, r.cols])), NOTIFY_COLUMN_PRIVILEGES);
  });

  test('it cannot read secrets, sessions, tenant or audit data, or knowledgebase content', async () => {
    assert.equal(await deniedCode(asNotify((c) => c.query('SELECT password_hash FROM identity.users'))), '42501');
    assert.equal(await deniedCode(asNotify((c) => c.query('SELECT token_hash FROM identity.email_tokens'))), '42501');
    for (const table of ['identity.sessions', 'workforce.employee_records', 'workforce.employments', 'tenancy.workplaces',
      'personal.qualifications', 'personal.evidence_items', 'personal.evidence_shares',
      'audit.events', 'audit.row_changes', 'kb.clauses', 'kb.pay_components', 'kb.source_documents', 'ingest.retrievals']) {
      assert.equal(await deniedCode(asNotify((c) => c.query(`SELECT 1 FROM ${table} LIMIT 1`))), '42501', table);
    }
    assert.equal(await deniedCode(asNotify((c) => c.query('SELECT output FROM ingest.extractions'))), '42501');
    // Of the employer's data: who may be addressed, never the content of a request or invitation token.
    for (const col of ['workforce.change_requests:proposed_value', 'workforce.change_requests:current_value', 'workforce.invitations:token_hash',
      'workforce.employment_links:decision_note', 'tenancy.organisations:abn', 'workforce.disputes:statement', 'workforce.disputes:response']) {
      const [table, column] = col.split(':');
      assert.equal(await deniedCode(asNotify((c) => c.query(`SELECT ${column} FROM ${table} LIMIT 1`))), '42501', col);
    }
  });

  test('it creates notifications only unread, with same-origin links, and cannot change them', async () => {
    const insert = (link, readAt = null) => asNotify((c) => c.query(
      `INSERT INTO notify.notifications (user_id, kind, title, body, link, source_event_id) VALUES ($1, 'ingest.change_detected', 't', 'b', $2, gen_random_uuid())`,
      [IDS.userA, link]).then(() => readAt));
    await insert('/admin/#/ingest');
    for (const bad of ['//evil.example/x', 'https://evil.example/', 'javascript:alert(1)', '/\\evil.example', '/ space', 'admin/#/x']) {
      assert.equal(await deniedCode(insert(bad)), '23514', bad);
    }
    assert.equal(await deniedCode(asNotify((c) => c.query("UPDATE notify.notifications SET title = 'x'"))), '42501');
    assert.equal(await deniedCode(asNotify((c) => c.query('DELETE FROM notify.notifications'))), '42501');
    assert.equal(await deniedCode(asNotify((c) => c.query(
      "INSERT INTO notify.notifications (user_id, kind, title, body, source_event_id, read_at) VALUES ($1, 'ingest.change_detected', 't', 'b', gen_random_uuid(), now())", [IDS.userA]))), '42501');
  });

  test('it sees published version labels only, never drafts', async () => {
    const policies = await owner.query("SELECT qual FROM pg_policies WHERE policyname = 'versions_notify_read'");
    assert.match(policies.rows[0].qual, /published_at IS NOT NULL/);
  });

  test('it mints tokens only for outstanding links', async () => {
    const live = await token(IDS.userA);
    const used = await token(IDS.userA);
    await owner.query('UPDATE identity.email_tokens SET used_at = now() WHERE id = $1', [used.id]);
    const expired = await token(IDS.userA, { expired: true });
    const mint = (id) => asNotify(async (c) => (await c.query("UPDATE identity.email_tokens SET token_hash = decode(repeat('ab', 32), 'hex') WHERE id = $1", [id])).rowCount);
    assert.equal(await mint(used.id), 0);
    assert.equal(await mint(expired.id), 0);
    assert.equal(await mint(live.id), 1);
    assert.equal(await deniedCode(asNotify((c) => c.query('UPDATE identity.email_tokens SET used_at = now() WHERE id = $1', [live.id]))), '42501');
  });
});

describe('the board, for people', () => {
  test('people see and mark only their own notifications, and can change nothing else', async () => {
    const mine = await notification(IDS.userA);
    const theirs = await notification(IDS.userB);
    const ids = await as(IDS.userA, async (c) => (await c.query('SELECT id FROM notify.notifications')).rows.map((r) => r.id));
    assert.ok(ids.includes(mine) && !ids.includes(theirs));
    assert.equal((await as(IDS.userA, (c) => c.query('UPDATE notify.notifications SET read_at = now() WHERE id = $1', [theirs]))).rowCount, 0);
    assert.equal((await as(IDS.userA, (c) => c.query('UPDATE notify.notifications SET read_at = now() WHERE id = $1', [mine]))).rowCount, 1);
    for (const set of ["title = 'x'", "link = '/x'", 'user_id = user_id', "kind = 'x.y'"]) {
      assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(`UPDATE notify.notifications SET ${set} WHERE id = $1`, [mine]))), '42501', set);
    }
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(
      "INSERT INTO notify.notifications (user_id, kind, title, body, source_event_id) VALUES ($1, 'ingest.change_detected', 't', 'b', gen_random_uuid())", [IDS.userA]))), '42501');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query('DELETE FROM notify.notifications'))), '42501');
    assert.equal((await asContext(app, {}, (c) => c.query('SELECT id FROM notify.notifications'))).rowCount, 0, 'no context, no rows');
  });

  test('preferences are private to their owner', async () => {
    await as(IDS.userA, (c) => c.query("INSERT INTO notify.preferences (user_id, kind, email) VALUES ($1, 'ingest.change_detected', true)", [IDS.userA]));
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query("INSERT INTO notify.preferences (user_id, kind, email) VALUES ($1, 'ingest.change_detected', true)", [IDS.userB]))), '42501');
    assert.equal((await as(IDS.userB, (c) => c.query('SELECT 1 FROM notify.preferences'))).rowCount, 0);
    assert.equal((await as(IDS.userB, (c) => c.query('UPDATE notify.preferences SET email = false'))).rowCount, 0);
  });

  test('the delivery log is readable by platform administrators only, and by nobody without a role', async () => {
    const n = await notification(IDS.userA);
    await owner.query("INSERT INTO notify.email_messages (user_id, to_address, kind, subject, notification_id, status) VALUES ($1, 'synthetic-a@example.test', 'ingest.change_detected', 's', $2, 'pending')", [IDS.userA, n]);
    assert.equal((await as(IDS.userA, (c) => c.query('SELECT 1 FROM notify.email_messages'))).rowCount, 0, 'not even your own');
    await owner.query("INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, 'platform_admin'), ($2, 'kb_publisher')", [IDS.userOutsider, IDS.userSuspended]);
    assert.ok((await as(IDS.userOutsider, (c) => c.query('SELECT 1 FROM notify.email_messages'))).rowCount > 0);
    assert.equal((await as(IDS.userSuspended, (c) => c.query('SELECT 1 FROM notify.email_messages'))).rowCount, 0);
    assert.equal(await deniedCode(as(IDS.userOutsider, (c) => c.query("UPDATE notify.email_messages SET status = 'sent', sent_at = now()"))), '42501');
    assert.equal(await deniedCode(as(IDS.userOutsider, (c) => c.query('SELECT provider_message_id FROM notify.email_messages'))), '42501');
  });
});

describe('email links', () => {
  test('token hashes are never readable or writable by the app role; requests are for yourself only', async () => {
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query('SELECT token_hash FROM identity.email_tokens'))), '42501');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(
      "INSERT INTO identity.email_tokens (user_id, purpose, email, expires_at, token_hash) VALUES ($1, 'verify_email', 'synthetic-a@example.test', now() + interval '1 hour', decode(repeat('ab', 32), 'hex'))", [IDS.userA]))), '42501');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(
      "INSERT INTO identity.email_tokens (user_id, purpose, email, expires_at) VALUES ($1, 'reset_password', 'synthetic-b@example.test', now() + interval '1 hour')", [IDS.userB]))), '42501');
    const t = await token(IDS.userA);
    for (const set of ['used_at = now()', 'sent_at = now()', "token_hash = decode(repeat('cd', 32), 'hex')", "expires_at = now() + interval '1 day'"]) {
      assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(`UPDATE identity.email_tokens SET ${set} WHERE id = $1`, [t.id]))), '42501', set);
    }
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [IDS.userA]))), '42501');
    assert.equal(await deniedCode(owner.query(
      "INSERT INTO identity.email_tokens (user_id, purpose, email, expires_at) VALUES ($1, 'verify_email', 'synthetic-a@example.test', now() + interval '8 days')", [IDS.userA])), '23514', 'at most 7 days');
  });

  test('verification accepts only a live verify token for the address it was sent to, once', async () => {
    const verify = async (raw) => (await app.query('SELECT identity.verify_email($1) AS u', [sha(raw)])).rows[0].u;
    const reset = await token(IDS.userB, { purpose: 'reset_password' });
    assert.equal(await verify(reset.raw), null, 'wrong purpose');
    const expired = await token(IDS.userB, { expired: true });
    assert.equal(await verify(expired.raw), null, 'expired');
    const otherAddress = await token(IDS.userB, { email: 'someone-else@example.test' });
    assert.equal(await verify(otherAddress.raw), null, 'address changed');
    const good = await token(IDS.userB);
    const spare = await token(IDS.userB);
    assert.equal(await verify(good.raw), IDS.userB);
    assert.equal(await verify(good.raw), null, 'single use');
    assert.equal(await verify(spare.raw), null, 'other outstanding links are withdrawn');
    assert.ok((await owner.query('SELECT email_verified_at FROM identity.users WHERE id = $1', [IDS.userB])).rows[0].email_verified_at);
  });

  test('reset needs a live reset token and a scrypt hash; it signs the account out everywhere', async () => {
    const resetFn = (raw, hash) => app.query('SELECT identity.reset_password($1, $2) AS u', [sha(raw), hash]);
    const t = await token(IDS.userA, { purpose: 'reset_password' });
    assert.equal(await deniedCode(resetFn(t.raw, 'plaintext-password')), '22023');
    const verifyToken = await token(IDS.userA);
    assert.equal((await resetFn(verifyToken.raw, 'scrypt$1024$8$1$c3lu$c3lu')).rows[0].u, null, 'wrong purpose');
    assert.ok((await owner.query('SELECT 1 FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [IDS.userA])).rowCount > 0);
    assert.equal((await resetFn(t.raw, 'scrypt$1024$8$1$c3lu$bmV3')).rows[0].u, IDS.userA);
    assert.equal((await owner.query('SELECT password_hash FROM identity.users WHERE id = $1', [IDS.userA])).rows[0].password_hash, 'scrypt$1024$8$1$c3lu$bmV3');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [IDS.userA])).rows[0].n, 0);
    assert.equal((await resetFn(t.raw, 'scrypt$1024$8$1$c3lu$YWdhaW4=')).rows[0].u, null, 'single use');
  });
});
