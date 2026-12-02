/**
 * Session tokens and CSRF tokens.
 *
 * - Session token: 256 random bits, base64url, sent only in an HttpOnly cookie.
 *   The database stores SHA-256(token), so a database leak does not yield
 *   usable sessions.
 * - CSRF token: derived from the session token (SHA-256 with a domain prefix).
 *   A cross-site attacker cannot read the HttpOnly cookie, so cannot derive it.
 *   Unsafe requests must echo it in the x-csrf-token header.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'aw_session';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function isWellFormedToken(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

/** @returns {Buffer} 32-byte digest stored in identity.sessions.token_hash */
export function hashSessionToken(token) {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function csrfTokenFor(sessionToken) {
  return createHash('sha256').update(`awardwise-csrf:${sessionToken}`, 'utf8').digest('base64url');
}

export function csrfTokenMatches(sessionToken, presented) {
  if (typeof presented !== 'string') return false;
  const expected = Buffer.from(csrfTokenFor(sessionToken));
  const actual = Buffer.from(presented);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Stable, non-reversible key for throttling (avoids storing raw emails/IPs). */
export function throttleKey(kind, value) {
  return `${kind}:${createHash('sha256').update(String(value), 'utf8').digest('base64url')}`;
}
