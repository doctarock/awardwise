import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPasswordPolicy, hashPassword, needsRehash, parseHash, verifyPassword } from '#identity/passwords.js';
import { csrfTokenFor, csrfTokenMatches, hashSessionToken, isWellFormedToken, newSessionToken, throttleKey } from '#identity/tokens.js';
import { isValidAbn, normaliseAbn } from '#organisations/abn.js';

const FAST = { N: 1024 };

test('password hashing round trip, with unique salts', async () => {
  const h1 = await hashPassword('correct horse battery staple', FAST);
  const h2 = await hashPassword('correct horse battery staple', FAST);
  assert.match(h1, /^scrypt\$1024\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.notEqual(h1, h2);
  assert.equal(await verifyPassword('correct horse battery staple', h1), true);
  assert.equal(await verifyPassword('correct horse battery stapl', h1), false);
});

test('passwords are NFKC-normalised before hashing', async () => {
  const composed = 'café-password-long';
  const decomposed = 'café-password-long';
  const h = await hashPassword(composed, FAST);
  assert.equal(await verifyPassword(decomposed, h), true);
});

test('malformed or hostile hashes never verify', async () => {
  for (const bad of ['', 'bcrypt$x', 'scrypt$3$8$1$a$b', 'scrypt$4194304$8$1$YQ$YQ', 'scrypt$1024$8$1$a', null]) {
    assert.equal(await verifyPassword('whatever-password', bad), false, String(bad));
  }
  assert.equal(parseHash('scrypt$1000$8$1$a$b'), null, 'N must be a power of two');
});

test('needsRehash detects weaker parameters', async () => {
  const h = await hashPassword('another long password', FAST);
  assert.equal(needsRehash(h, { N: 1024 }), false);
  assert.equal(needsRehash(h, { N: 32768 }), true);
});

test('password policy: 12 to 256 characters, counted as code points', () => {
  assert.deepEqual(checkPasswordPolicy('short'), ['must be at least 12 characters']);
  assert.deepEqual(checkPasswordPolicy('a'.repeat(12)), []);
  assert.deepEqual(checkPasswordPolicy('a'.repeat(257)), ['must be at most 256 characters']);
  assert.deepEqual(checkPasswordPolicy('😀'.repeat(12)), [], 'emoji count as one character each');
  assert.deepEqual(checkPasswordPolicy(42), ['must be a string']);
});

test('session tokens are 256-bit base64url and hashed to 32 bytes', () => {
  const t = newSessionToken();
  assert.ok(isWellFormedToken(t));
  assert.equal(hashSessionToken(t).length, 32);
  assert.notEqual(newSessionToken(), t);
  assert.equal(isWellFormedToken('short'), false);
  assert.equal(isWellFormedToken(t + '!'), false);
});

test('CSRF tokens are derived from, and bound to, the session token', () => {
  const a = newSessionToken();
  const b = newSessionToken();
  assert.ok(csrfTokenMatches(a, csrfTokenFor(a)));
  assert.equal(csrfTokenMatches(a, csrfTokenFor(b)), false);
  assert.equal(csrfTokenMatches(a, undefined), false);
  assert.equal(csrfTokenMatches(a, ''), false);
  assert.notEqual(csrfTokenFor(a), a);
});

test('throttle keys do not contain the raw value', () => {
  const k = throttleKey('login:email', 'person@example.com');
  assert.match(k, /^login:email:[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(k, /example/);
});

test('ABN checksum validation', () => {
  assert.equal(isValidAbn('51 824 753 556'), true); // the ATO's published ABN
  assert.equal(isValidAbn('51824753556'), true);
  assert.equal(isValidAbn('51824753557'), false);
  assert.equal(isValidAbn('1234567890'), false);
  assert.equal(isValidAbn('abcdefghijk'), false);
  assert.equal(normaliseAbn('51 824 753 556'), '51824753556');
});
