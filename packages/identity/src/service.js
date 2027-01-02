/**
 * Identity service: registration (ADR-0036), authentication, sessions, password changes
 * and throttling.
 *
 * Functions taking `client` expect a transaction whose context
 * (app.user_id) is already set by the API. Functions taking `pool` run
 * before authentication and use the reviewed SECURITY DEFINER functions.
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '#platform/db.js';
import { AuthenticationError, ValidationError } from '#platform/errors.js';
import { enqueueJob } from '#platform/jobs.js';
import { NOTIFY_QUEUE, SEND_REGISTRATION_JOB } from '#notify/delivery.js';
import { checkPasswordPolicy, hashPassword, needsRehash, verifyAgainstDummy, verifyPassword } from './passwords.js';
import { hashSessionToken, isWellFormedToken, newSessionToken } from './tokens.js';

const USER_COLUMNS = 'id, email, display_name, status, email_verified_at, password_changed_at, created_at';

export function toUserDto(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    emailVerified: Boolean(row.email_verified_at),
    createdAt: row.created_at,
  };
}

function assertPasswordPolicy(field, password) {
  const problems = checkPasswordPolicy(password);
  if (problems.length) throw new ValidationError('The request is invalid.', problems.map((message) => ({ field, message })));
}

/** How long a registration link works (ADR-0036). */
export const REGISTRATION_TTL_MINUTES = 24 * 60;

/**
 * Record a sign-up (ADR-0036). No account is created and nothing here depends
 * on whether the address already has one: the same work is done and the same
 * answer given. The sender decides at send time whether to email a link that
 * creates the account or a notice that the address already has one.
 */
export async function startRegistration(pool, { email, password, displayName }, { scryptN }) {
  assertPasswordPolicy('password', password);
  const id = randomUUID();
  const passwordHash = await hashPassword(password, { N: scryptN });
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO identity.registrations (id, email, display_name, password_hash, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
      [id, email, displayName, passwordHash, REGISTRATION_TTL_MINUTES],
    );
    await enqueueJob(client, { type: SEND_REGISTRATION_JOB, queue: NOTIFY_QUEUE, idempotencyKey: id, payload: { registrationId: id }, maxAttempts: 8 });
  });
  return id;
}

/**
 * Open a registration link: creates the account with its address verified.
 * @returns {Promise<object|null>} the new user's row, or null if the link cannot be used
 */
export async function completeRegistration(pool, token) {
  if (!isWellFormedToken(token)) return null;
  const { rows } = await pool.query('SELECT identity.complete_registration($1) AS user_id', [hashSessionToken(token)]);
  const userId = rows[0].user_id;
  if (!userId) return null;
  return withTransaction(
    pool,
    async (client) => (await client.query(`SELECT ${USER_COLUMNS} FROM identity.users WHERE id = $1`, [userId])).rows[0],
    { settings: { 'app.user_id': userId } },
  );
}

/**
 * Verify credentials. Timing is equalised for unknown accounts, and weak
 * hashes are upgraded on success.
 * @returns {Promise<{ ok: boolean, userId: string|null, reason: null|'unknown_account'|'bad_password'|'inactive' }>}
 */
export async function authenticate(pool, { email, password }, { scryptN }) {
  const { rows } = await pool.query('SELECT user_id, password_hash, status FROM identity.get_login_candidate($1)', [email]);
  const candidate = rows[0];
  if (!candidate) {
    await verifyAgainstDummy(password, scryptN);
    return { ok: false, userId: null, reason: 'unknown_account' };
  }
  if (!(await verifyPassword(password, candidate.password_hash))) {
    return { ok: false, userId: candidate.user_id, reason: 'bad_password' };
  }
  if (candidate.status !== 'active') return { ok: false, userId: candidate.user_id, reason: 'inactive' };
  if (needsRehash(candidate.password_hash, { N: scryptN })) {
    const upgraded = await hashPassword(password, { N: scryptN });
    await withTransaction(
      pool,
      (c) => c.query('UPDATE identity.users SET password_hash = $1 WHERE id = $2', [upgraded, candidate.user_id]),
      { settings: { 'app.user_id': candidate.user_id } },
    );
  }
  return { ok: true, userId: candidate.user_id, reason: null };
}

/** How long a session that has passed only the password lasts (ADR-0032). */
export const PENDING_SESSION_MINUTES = 10;

/**
 * Create a session for an authenticated user. Returns the bearer token (never stored).
 * `secondFactor`: 'pending' (password only: short-lived, can only finish signing in),
 * 'verified' (both factors), or omitted (the person has no second factor).
 */
export async function createSession(pool, userId, { idleMinutes, absoluteHours, userAgent, ip, secondFactor }) {
  const token = newSessionToken();
  const pending = secondFactor === 'pending';
  const lifetime = pending ? PENDING_SESSION_MINUTES : absoluteHours * 60;
  const session = await withTransaction(
    pool,
    async (client) => {
      const { rows } = await client.query(
        `INSERT INTO identity.sessions (user_id, token_hash, idle_expires_at, absolute_expires_at, user_agent, ip_address, mfa_pending, mfa_verified_at)
         VALUES ($1, $2, least(now() + make_interval(mins => $3), now() + make_interval(mins => $4)),
                 now() + make_interval(mins => $4), $5, $6, $7, CASE WHEN $8 THEN now() END)
         RETURNING id, created_at, idle_expires_at, absolute_expires_at, mfa_pending, mfa_verified_at`,
        [userId, hashSessionToken(token), idleMinutes, lifetime, userAgent?.slice(0, 512) ?? null, ip ?? null, pending, secondFactor === 'verified'],
      );
      return rows[0];
    },
    { settings: { 'app.user_id': userId } },
  );
  return { token, session };
}

/** Resolve a bearer token to an active session, or null. */
export async function resolveSession(pool, token, { idleMinutes }) {
  if (!isWellFormedToken(token)) return null;
  const { rows } = await pool.query('SELECT * FROM identity.resolve_session($1, $2)', [hashSessionToken(token), idleMinutes * 60]);
  const row = rows[0];
  if (!row) return null;
  return {
    sessionId: row.session_id,
    user: { id: row.user_id, email: row.email, displayName: row.display_name },
    idleExpiresAt: row.idle_expires_at,
    absoluteExpiresAt: row.absolute_expires_at,
    secondFactorPending: row.mfa_pending,
    secondFactorVerifiedAt: row.mfa_verified_at,
  };
}

export async function getCurrentUser(client) {
  const { rows } = await client.query(`SELECT ${USER_COLUMNS} FROM identity.users WHERE id = app.current_user_id()`);
  return rows[0] ?? null;
}

export async function listSessions(client) {
  const { rows } = await client.query(
    `SELECT id, created_at, last_seen_at, idle_expires_at, absolute_expires_at, user_agent, host(ip_address) AS ip_address, mfa_verified_at
       FROM identity.sessions
      WHERE revoked_at IS NULL AND NOT mfa_pending AND idle_expires_at > now() AND absolute_expires_at > now()
      ORDER BY last_seen_at DESC`,
  );
  return rows;
}

/** Revoke one of the current user's sessions. Returns true if a session was revoked. */
export async function revokeSession(client, sessionId, reason) {
  const { rowCount } = await client.query(
    'UPDATE identity.sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL',
    [sessionId, reason],
  );
  return rowCount === 1;
}

/**
 * Change the current user's password. All other sessions are revoked; the
 * current session remains valid.
 */
export async function changePassword(client, { currentPassword, newPassword, currentSessionId }, { scryptN }) {
  assertPasswordPolicy('newPassword', newPassword);
  const { rows } = await client.query('SELECT identity.current_password_hash() AS h');
  if (!rows[0]?.h || !(await verifyPassword(currentPassword, rows[0].h))) {
    throw new AuthenticationError('The current password is incorrect.');
  }
  const hash = await hashPassword(newPassword, { N: scryptN });
  await client.query('UPDATE identity.users SET password_hash = $1, password_changed_at = now() WHERE id = app.current_user_id()', [hash]);
  const { rowCount } = await client.query(
    `UPDATE identity.sessions SET revoked_at = now(), revoked_reason = 'password_changed'
      WHERE revoked_at IS NULL AND id <> $1`,
    [currentSessionId],
  );
  return { revokedSessions: rowCount };
}

export async function updateProfile(client, { displayName }) {
  const { rows } = await client.query(
    `UPDATE identity.users SET display_name = $1 WHERE id = app.current_user_id() RETURNING ${USER_COLUMNS}`,
    [displayName],
  );
  return rows[0];
}

/**
 * Database-backed fixed-window throttle shared by all API instances.
 * Counts the attempt and reports whether it is within the limit.
 */
export async function hitThrottle(pool, key, { windowSeconds, max }) {
  const { rows } = await pool.query(
    `INSERT INTO identity.auth_throttle AS t (key, window_start, attempts) VALUES ($1, now(), 1)
     ON CONFLICT (key) DO UPDATE SET
       attempts     = CASE WHEN t.window_start <= now() - make_interval(secs => $2) THEN 1 ELSE t.attempts + 1 END,
       window_start = CASE WHEN t.window_start <= now() - make_interval(secs => $2) THEN now() ELSE t.window_start END
     RETURNING attempts, extract(epoch FROM (window_start + make_interval(secs => $2) - now()))::int AS reset_in`,
    [key, windowSeconds],
  );
  const { attempts, reset_in: resetIn } = rows[0];
  return { allowed: attempts <= max, retryAfterSeconds: Math.max(1, resetIn) };
}

export async function clearThrottle(pool, key) {
  await pool.query('DELETE FROM identity.auth_throttle WHERE key = $1', [key]);
}
