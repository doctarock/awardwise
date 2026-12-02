/**
 * Email address verification and password reset links (ADR-0013).
 *
 * The API records that a link was asked for; the worker mints the token at
 * send time (notify.send_email_token), so the token never touches the
 * database or a job payload. Redemption goes through the reviewed SECURITY
 * DEFINER functions identity.verify_email and identity.reset_password.
 */
import { enqueueJob } from '#platform/jobs.js';
import { ValidationError } from '#platform/errors.js';
import { NOTIFY_QUEUE, SEND_EMAIL_TOKEN_JOB } from '#notify/delivery.js';
import { checkPasswordPolicy, hashPassword } from './passwords.js';
import { hashSessionToken, isWellFormedToken } from './tokens.js';

/** Link lifetimes, in minutes. */
export const EMAIL_TOKEN_TTL_MINUTES = Object.freeze({ verify_email: 24 * 60, reset_password: 60 });

/**
 * Ask for a new link for `userId` (the transaction's user context). Any
 * outstanding link for the same purpose is withdrawn, so only the newest works.
 */
export async function issueEmailToken(client, userId, purpose) {
  const user = (await client.query('SELECT email FROM identity.users WHERE id = $1', [userId])).rows[0];
  if (!user) throw new Error('issueEmailToken: the user is not visible in this context');
  await client.query(
    'UPDATE identity.email_tokens SET revoked_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL AND revoked_at IS NULL',
    [userId, purpose],
  );
  const { rows } = await client.query(
    `INSERT INTO identity.email_tokens (user_id, purpose, email, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING id`,
    [userId, purpose, user.email, EMAIL_TOKEN_TTL_MINUTES[purpose]],
  );
  await enqueueJob(client, { type: SEND_EMAIL_TOKEN_JOB, queue: NOTIFY_QUEUE, idempotencyKey: rows[0].id, payload: { tokenId: rows[0].id }, maxAttempts: 8 });
  return rows[0].id;
}

/** @returns {Promise<string|null>} the verified user's id, or null if the link cannot be used */
export async function verifyEmailToken(pool, token) {
  if (!isWellFormedToken(token)) return null;
  const { rows } = await pool.query('SELECT identity.verify_email($1) AS user_id', [hashSessionToken(token)]);
  return rows[0].user_id;
}

/** @returns {Promise<string|null>} the user's id, or null if the link cannot be used */
export async function resetPasswordWithToken(pool, token, newPassword, { scryptN }) {
  const problems = checkPasswordPolicy(newPassword);
  if (problems.length) throw new ValidationError('The request is invalid.', problems.map((message) => ({ field: 'newPassword', message })));
  if (!isWellFormedToken(token)) return null;
  const hash = await hashPassword(newPassword, { N: scryptN });
  const { rows } = await pool.query('SELECT identity.reset_password($1, $2) AS user_id', [hashSessionToken(token), hash]);
  return rows[0].user_id;
}
