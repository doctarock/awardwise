/**
 * Time-based one-time passwords (RFC 6238, on HOTP, RFC 4226), as used by
 * authenticator apps: HMAC-SHA1, 6 digits, 30-second steps. Pure functions.
 *
 * A code is accepted for the current step and one step either side (clock
 * drift). The step that matched is returned so the caller can refuse it, and
 * every earlier step, next time (no replay).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_SECRET_BYTES = 20;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not base32.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function newTotpSecret() {
  return randomBytes(TOTP_SECRET_BYTES);
}

export function hotp(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export const stepAt = (ms) => Math.floor(ms / 1000 / TOTP_PERIOD_SECONDS);

export function totpAt(secret, ms) {
  return hotp(secret, stepAt(ms));
}

/** Six digits, ignoring spaces; anything else is null. */
export function normaliseTotpCode(code) {
  const clean = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  return /^\d{6}$/.test(clean) ? clean : null;
}

/**
 * @returns {number|null} the matching step, or null. Steps at or before
 *   `lastUsedStep` never match.
 */
export function verifyTotp(secret, code, { now = Date.now(), lastUsedStep = null, window = 1 } = {}) {
  const clean = normaliseTotpCode(code);
  if (!clean) return null;
  const current = stepAt(now);
  let matched = null;
  // Check every step in the window, so timing does not depend on which matched.
  for (let step = current - window; step <= current + window; step++) {
    const ok = timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(clean));
    if (ok && matched === null && (lastUsedStep === null || step > lastUsedStep)) matched = step;
  }
  return matched;
}

/** The otpauth:// link an authenticator app reads (Key URI format). */
export function otpauthUri({ issuer, account, secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret: base32Encode(secret), issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_SECONDS) });
  return `otpauth://totp/${label}?${params}`;
}
