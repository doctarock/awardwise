/**
 * Encryption of stored data (ADR-0034). SYNTHETIC keys only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '#platform/config.js';
import { dataKeys, decrypt, encrypt, EncryptionKeyMissingError, ENCRYPTION_OVERHEAD, keyIdOf } from '#platform/encryption.js';

const K1 = Buffer.alloc(32, 1).toString('base64');
const K2 = Buffer.alloc(32, 2).toString('base64');
const BASE = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };
const plain = Buffer.from('employee,amount\nW1,$190.00\n', 'utf8');

test('a value decrypts to the same bytes, and the ciphertext does not contain them', () => {
  const keys = dataKeys({ DATA_ENCRYPTION_KEY: K1 });
  const { ciphertext, keyId } = encrypt(plain, 'org:run:0', keys);
  assert.equal(keyId, keyIdOf(Buffer.from(K1, 'base64')));
  assert.equal(ciphertext.length, plain.length + ENCRYPTION_OVERHEAD);
  assert.ok(!ciphertext.includes(Buffer.from('W1,$190.00')));
  assert.deepEqual(decrypt(ciphertext, keyId, 'org:run:0', keys), plain);
  assert.notDeepEqual(encrypt(plain, 'org:run:0', keys).ciphertext, ciphertext, 'a fresh IV each time');
});

test('a value moved elsewhere or changed does not decrypt', () => {
  const keys = dataKeys({ DATA_ENCRYPTION_KEY: K1 });
  const { ciphertext, keyId } = encrypt(plain, 'org-a:run:0', keys);
  assert.throws(() => decrypt(ciphertext, keyId, 'org-b:run:0', keys), 'another organisation');
  assert.throws(() => decrypt(ciphertext, keyId, 'org-a:run:1', keys), 'another position');
  const changed = Buffer.from(ciphertext);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => decrypt(changed, keyId, 'org-a:run:0', keys), 'changed bytes');
});

test('previous keys still decrypt; an unknown key is reported, not guessed', () => {
  const old = dataKeys({ DATA_ENCRYPTION_KEY: K1 });
  const { ciphertext, keyId } = encrypt(plain, 'ctx', old);
  const rotated = dataKeys({ DATA_ENCRYPTION_KEY: K2, DATA_ENCRYPTION_PREVIOUS_KEYS: [K1] });
  assert.notEqual(rotated.current.id, keyId);
  assert.deepEqual(decrypt(ciphertext, keyId, 'ctx', rotated), plain);
  assert.throws(() => decrypt(ciphertext, keyId, 'ctx', dataKeys({ DATA_ENCRYPTION_KEY: K2 })), EncryptionKeyMissingError);
  assert.throws(() => decrypt(ciphertext, keyId, 'ctx', null), EncryptionKeyMissingError);
  const missing = new EncryptionKeyMissingError(keyId);
  assert.equal(missing.status, 503);
  assert.equal(missing.expose, true, 'the client is told why');
  assert.ok(!missing.message.includes(keyId), 'but not which key');
  assert.equal(missing.keyId, keyId);
});

test('no key means no encryption, outside production only', () => {
  assert.equal(dataKeys(loadConfig(BASE)), null);
  assert.ok(dataKeys(loadConfig({ ...BASE, DATA_ENCRYPTION_KEY: K1, DATA_ENCRYPTION_PREVIOUS_KEYS: `${K2}, ${K2}` })).byId.size === 2);
  for (const bad of ['short', Buffer.alloc(16, 1).toString('base64')]) {
    assert.throws(() => loadConfig({ ...BASE, DATA_ENCRYPTION_KEY: bad }), /DATA_ENCRYPTION_KEY must be 32 random bytes/);
    assert.throws(() => loadConfig({ ...BASE, DATA_ENCRYPTION_KEY: K1, DATA_ENCRYPTION_PREVIOUS_KEYS: bad }), /DATA_ENCRYPTION_PREVIOUS_KEYS must be 32 random bytes/);
  }
  assert.throws(() => loadConfig({ ...BASE, DATA_ENCRYPTION_PREVIOUS_KEYS: K2 }), /needs DATA_ENCRYPTION_KEY/);
  const prod = { ...BASE, NODE_ENV: 'production', DATABASE_SSL: 'require', PUBLIC_BASE_URL: 'https://app.example.com', KB_ALLOW_SYNTHETIC: 'false', MFA_ENCRYPTION_KEY: K2 };
  assert.throws(() => loadConfig(prod), /DATA_ENCRYPTION_KEY \(secret\) is required/);
  assert.ok(loadConfig({ ...prod, DATA_ENCRYPTION_KEY: K1 }));
});
