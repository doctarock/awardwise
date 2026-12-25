/**
 * Second sign-in factor (ADR-0032): an authenticator app, with single-use
 * recovery codes.
 *
 * The TOTP secret is encrypted with AES-256-GCM under MFA_ENCRYPTION_KEY,
 * which lives outside the database. The person's id is bound in as
 * additional data, so a ciphertext copied to another account does not
 * decrypt. Stored: version (1 byte) | IV (12) | tag (16) | ciphertext.
 *
 * Functions take a client whose transaction acts for the person
 * (app.user_id); row policies limit every query to their own rows.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { AppError, AuthenticationError, ConflictError, ValidationError } from '#platform/errors.js';
import { verifyPassword } from './passwords.js';
import { base32Encode, newTotpSecret, normaliseTotpCode, otpauthUri, verifyTotp } from './totp.js';

export const RECOVERY_CODE_COUNT = 10;
const VERSION = 1;

export class SecondFactorUnavailableError extends AppError {
  constructor() {
    super('second_factor_unavailable', 'Two-step verification is not set up on this server (MFA_ENCRYPTION_KEY).', { status: 503 });
  }
}

/** A session that has only passed the password, or staff without a verified second factor. */
export class SecondFactorRequiredError extends AppError {
  constructor(message = 'Enter the code from your authenticator app to finish signing in.', status = 401) {
    super('second_factor_required', message, { status });
  }
}

/** @returns {{ key: Buffer, id: string } | null} */
export function mfaKey(config) {
  if (!config.MFA_ENCRYPTION_KEY) return null;
  const key = Buffer.from(config.MFA_ENCRYPTION_KEY, 'base64');
  return { key, id: createHash('sha256').update(key).digest('hex').slice(0, 16) };
}

const aad = (userId) => Buffer.from(`awardwise-mfa:${userId}`, 'utf8');

export function encryptSecret(secret, userId, { key }) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(userId));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function decryptSecret(stored, userId, { key }) {
  if (stored[0] !== VERSION) throw new Error('Unknown second-factor secret format.');
  const decipher = createDecipheriv('aes-256-gcm', key, stored.subarray(1, 13));
  decipher.setAAD(aad(userId));
  decipher.setAuthTag(stored.subarray(13, 29));
  return Buffer.concat([decipher.update(stored.subarray(29)), decipher.final()]);
}

// ---------------------------------------------------------------- recovery codes

const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

function newRecoveryCode() {
  // randomInt is uniform: 12 characters from 31 is about 59 bits.
  const chars = Array.from({ length: 12 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function normaliseRecoveryCode(code) {
  const clean = typeof code === 'string' ? code.toLowerCase().replace(/[\s-]/g, '') : '';
  return new RegExp(`^[${RECOVERY_ALPHABET}]{12}$`).test(clean) ? clean : null;
}

const recoveryHash = (clean) => createHash('sha256').update(`awardwise-recovery:${clean}`, 'utf8').digest();

async function replaceRecoveryCodes(client, userId) {
  await client.query('DELETE FROM identity.mfa_recovery_codes WHERE user_id = $1', [userId]);
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  for (const code of codes) {
    await client.query('INSERT INTO identity.mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, recoveryHash(normaliseRecoveryCode(code))]);
  }
  return codes;
}

// ---------------------------------------------------------------- state

async function currentUser(client) {
  const { rows: [r] } = await client.query('SELECT app.current_user_id() AS id, identity.current_password_hash() AS h');
  return r;
}

async function factorRow(client, userId) {
  const { rows } = await client.query('SELECT id, secret_ciphertext, key_id, confirmed_at, last_used_step FROM identity.mfa_factors WHERE user_id = $1', [userId]);
  return rows[0] ?? null;
}

/** Has this person turned on a second factor? (Their transaction, or the login transaction acting for them.) */
export async function hasSecondFactor(client, userId) {
  const { rows } = await client.query('SELECT 1 FROM identity.mfa_factors WHERE user_id = $1 AND confirmed_at IS NOT NULL', [userId]);
  return rows.length > 0;
}

export async function secondFactorStatus(client) {
  const { rows: [r] } = await client.query(
    `SELECT f.confirmed_at,
            (SELECT count(*)::int FROM identity.mfa_recovery_codes c WHERE c.user_id = app.current_user_id() AND c.used_at IS NULL) AS codes_left
       FROM (SELECT 1) one LEFT JOIN identity.mfa_factors f ON f.user_id = app.current_user_id()`,
  );
  return { enabled: Boolean(r.confirmed_at), enabledAt: r.confirmed_at ?? null, recoveryCodesLeft: r.confirmed_at ? r.codes_left : 0 };
}

async function checkPassword(h, password) {
  if (!h || !(await verifyPassword(password, h))) throw new AuthenticationError('The password is incorrect.');
}

// ---------------------------------------------------------------- setting up

/**
 * Start (or restart) setting up an authenticator. Needs the password. The
 * secret is shown once, here; it is stored only encrypted.
 */
export async function startSetup(client, { password }, { config, account }) {
  const key = mfaKey(config);
  if (!key) throw new SecondFactorUnavailableError();
  const me = await currentUser(client);
  await checkPassword(me.h, password);
  const existing = await factorRow(client, me.id);
  if (existing?.confirmed_at) throw new ConflictError('Two-step verification is already on. Turn it off first to use a different app.');
  const secret = newTotpSecret();
  const ciphertext = encryptSecret(secret, me.id, key);
  if (existing) {
    await client.query('UPDATE identity.mfa_factors SET secret_ciphertext = $2, key_id = $3, created_at = now(), last_used_step = NULL WHERE id = $1', [existing.id, ciphertext, key.id]);
  } else {
    await client.query('INSERT INTO identity.mfa_factors (user_id, secret_ciphertext, key_id) VALUES ($1, $2, $3)', [me.id, ciphertext, key.id]);
  }
  return { secret: base32Encode(secret), otpauthUri: otpauthUri({ issuer: config.MFA_ISSUER, account, secret }) };
}

function secretOf(row, userId, config) {
  const key = mfaKey(config);
  if (!key) throw new SecondFactorUnavailableError();
  if (row.key_id !== key.id) throw new Error('The second-factor secret was encrypted with a different MFA_ENCRYPTION_KEY.');
  return decryptSecret(row.secret_ciphertext, userId, key);
}

/** Accept a TOTP code for this factor row, once (the step is recorded). */
async function useTotp(client, row, userId, code, config, now) {
  const step = verifyTotp(secretOf(row, userId, config), code, { now, lastUsedStep: row.last_used_step === null ? null : Number(row.last_used_step) });
  if (step === null) return false;
  // Conditional, so two requests with the same code cannot both pass.
  const { rowCount } = await client.query(
    'UPDATE identity.mfa_factors SET last_used_step = $2 WHERE id = $1 AND (last_used_step IS NULL OR last_used_step < $2)',
    [row.id, step],
  );
  return rowCount === 1;
}

/** Finish setting up with a code from the app. Returns the recovery codes, shown once. */
export async function confirmSetup(client, { code }, { config, now = Date.now() }) {
  const me = await currentUser(client);
  const row = await factorRow(client, me.id);
  if (!row) throw new ConflictError('Start setting up two-step verification first.');
  if (row.confirmed_at) throw new ConflictError('Two-step verification is already on.');
  if (!(await useTotp(client, row, me.id, code, config, now))) {
    throw new ValidationError('That code is not right. Check the time on your phone and try the newest code.', [{ field: 'code', message: 'is not valid' }]);
  }
  await client.query('UPDATE identity.mfa_factors SET confirmed_at = now() WHERE id = $1', [row.id]);
  return { recoveryCodes: await replaceRecoveryCodes(client, me.id) };
}

// ---------------------------------------------------------------- using it

/**
 * Check a code from the app, or a recovery code (used up). For someone
 * without a second factor, returns { method: null }.
 * @returns {Promise<{ method: 'totp'|'recovery'|null } | null>} null when the code is wrong
 */
export async function verifySecondFactor(client, code, { config, now = Date.now() }) {
  const { id } = await currentUser(client);
  const row = await factorRow(client, id);
  if (!row?.confirmed_at) return { method: null };
  if (normaliseTotpCode(code)) return (await useTotp(client, row, id, code, config, now)) ? { method: 'totp' } : null;
  const recovery = normaliseRecoveryCode(code);
  if (!recovery) return null;
  const { rowCount } = await client.query(
    'UPDATE identity.mfa_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL',
    [id, recoveryHash(recovery)],
  );
  return rowCount === 1 ? { method: 'recovery' } : null;
}

/** For sensitive actions: someone with a second factor must give a code too. */
export async function requireSecondFactor(client, code, opts) {
  const result = await verifySecondFactor(client, code ?? '', opts);
  if (result === null) {
    const missing = code === undefined || code === null || code === '';
    throw new ValidationError(missing ? 'Enter a code from your authenticator app.' : 'That code is not right.', [{ field: 'code', message: missing ? 'is required' : 'is not valid' }]);
  }
  return result;
}

export async function regenerateRecoveryCodes(client, { code }, opts) {
  const { method } = await requireSecondFactor(client, code, opts);
  if (method === null) throw new ConflictError('Two-step verification is not on.');
  const { id } = await currentUser(client);
  return { recoveryCodes: await replaceRecoveryCodes(client, id) };
}

/** Turn it off: needs the password and a code. */
export async function disableSecondFactor(client, { password, code }, opts) {
  const me = await currentUser(client);
  await checkPassword(me.h, password);
  const { method } = await requireSecondFactor(client, code, opts);
  if (method === null) throw new ConflictError('Two-step verification is not on.');
  await removeSecondFactor(client, me.id);
}

/** Remove everything second-factor for this person (turning off, closing the account). */
export async function removeSecondFactor(client, userId) {
  await client.query('DELETE FROM identity.mfa_recovery_codes WHERE user_id = $1', [userId]);
  await client.query('DELETE FROM identity.mfa_factors WHERE user_id = $1', [userId]);
}
