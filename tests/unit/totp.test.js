/**
 * Authenticator codes (RFC 6238) and second-factor secrets (ADR-0032).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, base32Encode, hotp, otpauthUri, totpAt, verifyTotp } from '#identity/totp.js';
import { decryptSecret, encryptSecret, mfaKey, normaliseRecoveryCode } from '#identity/mfa.js';

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

test('codes match the RFC 6238 test values (SHA-1, last six digits)', () => {
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    assert.equal(totpAt(RFC_SECRET, seconds * 1000), code, `T=${seconds}`);
  }
  // RFC 4226 appendix D (HOTP), counters 0 and 9.
  assert.equal(hotp(RFC_SECRET, 0), '755224');
  assert.equal(hotp(RFC_SECRET, 9), '520489');
});

test('base32 matches RFC 4648 and round-trips', () => {
  for (const [plain, encoded] of [['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']]) {
    assert.equal(base32Encode(Buffer.from(plain)), encoded);
    assert.equal(base32Decode(encoded).toString(), plain);
  }
  assert.equal(base32Decode('mzxw 6ytb-oi======').toString(), 'foobar', 'case, spaces, dashes and padding are ignored');
  assert.throws(() => base32Decode('MZ1'));
});

test('a code is accepted one step either side, once, and never an older one', () => {
  const now = 1_700_000_000_000;
  const step = Math.floor(now / 30000);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step), { now }), step);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), { now }), step - 1);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + 1), { now }), step + 1);
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 2), { now }), null, 'too old');
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + 2), { now }), null, 'too far ahead');
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step), { now, lastUsedStep: step }), null, 'no replay');
  assert.equal(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), { now, lastUsedStep: step - 1 }), null);
  assert.equal(verifyTotp(RFC_SECRET, ` ${hotp(RFC_SECRET, step).replace(/(...)/, '$1 ')}`, { now }), step, 'spaces are ignored');
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined, 123456]) assert.equal(verifyTotp(RFC_SECRET, bad, { now }), null);
});

test('the otpauth link carries the issuer, account and secret', () => {
  const raw = otpauthUri({ issuer: 'AwardWise', account: 'person@example.test', secret: Buffer.from('foobar') });
  assert.ok(raw.startsWith('otpauth://totp/AwardWise:person%40example.test?'), raw);
  const uri = new URL(raw);
  assert.equal(uri.searchParams.get('secret'), 'MZXW6YTBOI');
  assert.equal(uri.searchParams.get('issuer'), 'AwardWise');
  assert.equal(uri.searchParams.get('digits'), '6');
});

test('secrets are encrypted, bound to the person and checked for tampering', () => {
  const key = mfaKey({ MFA_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64') });
  assert.match(key.id, /^[0-9a-f]{16}$/);
  assert.equal(mfaKey({}), null);
  const secret = Buffer.from('0123456789abcdefghij');
  const a = encryptSecret(secret, 'user-a', key);
  assert.notDeepEqual(a, encryptSecret(secret, 'user-a', key), 'a fresh IV every time');
  assert.ok(!a.includes(secret));
  assert.deepEqual(decryptSecret(a, 'user-a', key), secret);
  assert.throws(() => decryptSecret(a, 'user-b', key), 'another person');
  const tampered = Buffer.from(a);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptSecret(tampered, 'user-a', key), 'changed bytes');
  assert.throws(() => decryptSecret(a, 'user-a', mfaKey({ MFA_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64') })), 'another key');
});

test('recovery codes are read loosely but must have the right letters', () => {
  assert.equal(normaliseRecoveryCode('ABCD-EFGH-JKMN'), 'abcdefghjkmn');
  assert.equal(normaliseRecoveryCode(' abcd efgh jkmn '), 'abcdefghjkmn');
  for (const bad of ['abcd-efgh-jkm', 'abcd-efgh-jkm0', 'abcd-efgh-ijkl', '', null]) assert.equal(normaliseRecoveryCode(bad), null, String(bad));
});
