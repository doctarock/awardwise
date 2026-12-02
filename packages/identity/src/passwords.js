/**
 * Password hashing with scrypt (node:crypto; memory-hard, no native addon).
 *
 * Stored format: scrypt$<N>$<r>$<p>$<salt b64url>$<key b64url>
 * Parameters live with the hash so the cost can be raised later; hashes made
 * with a lower cost are upgraded on the next successful login (needsRehash).
 *
 * Policy follows NIST SP 800-63B: length-based (12–256 characters), no
 * composition rules, Unicode NFKC-normalised. Breached-password screening is
 * planned (see BUILD_STATUS.md).
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const MAX_N = 1_048_576;

function scrypt(password, salt, N, r, p) {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

function normalise(password) {
  return password.normalize('NFKC');
}

/** @returns {string[]} policy problems (empty if acceptable) */
export function checkPasswordPolicy(password) {
  if (typeof password !== 'string') return ['must be a string'];
  const length = [...normalise(password)].length;
  const problems = [];
  if (length < PASSWORD_MIN_LENGTH) problems.push(`must be at least ${PASSWORD_MIN_LENGTH} characters`);
  if (length > PASSWORD_MAX_LENGTH) problems.push(`must be at most ${PASSWORD_MAX_LENGTH} characters`);
  return problems;
}

export async function hashPassword(password, { N = 32_768, r = 8, p = 1 } = {}) {
  const salt = randomBytes(SALT_LENGTH);
  const key = await scrypt(normalise(password), salt, N, r, p);
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export function parseHash(stored) {
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every(Number.isInteger) || N < 2 || N > MAX_N || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16) {
    return null;
  }
  return { N, r, p, salt: Buffer.from(parts[4], 'base64url'), key: Buffer.from(parts[5], 'base64url') };
}

export async function verifyPassword(password, stored) {
  const parsed = parseHash(stored);
  if (!parsed || typeof password !== 'string' || password.length > PASSWORD_MAX_LENGTH * 4) return false;
  const key = await scrypt(normalise(password), parsed.salt, parsed.N, parsed.r, parsed.p);
  return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
}

export function needsRehash(stored, { N = 32_768 } = {}) {
  const parsed = parseHash(stored);
  return !parsed || parsed.N < N;
}

let dummyHash;
/**
 * Spend the same time as a real verification when the account doesn't exist,
 * so response timing doesn't reveal which emails are registered.
 */
export async function verifyAgainstDummy(password, N) {
  dummyHash ??= await hashPassword('awardwise-timing-equaliser', { N });
  await verifyPassword(typeof password === 'string' ? password : '', dummyHash);
  return false;
}
