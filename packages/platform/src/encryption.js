/**
 * Application-level encryption for stored data (ADR-0034).
 *
 * AES-256-GCM under DATA_ENCRYPTION_KEY, which lives outside the database
 * and its backups. Each value is bound to where it belongs (the caller's
 * `context` string, e.g. organisation and row), so a ciphertext copied to
 * another row or organisation does not decrypt.
 *
 * Stored: version (1 byte) | IV (12) | tag (16) | ciphertext, with the key's
 * id kept beside it. Keys listed in DATA_ENCRYPTION_PREVIOUS_KEYS still
 * decrypt, so the key can be changed and old rows re-encrypted at leisure.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AppError } from './errors.js';

const VERSION = 1;
const HEADER = 29;
export const ENCRYPTION_OVERHEAD = HEADER;

/**
 * The key a record needs is not configured. The client is told so by its code
 * (a server fault, but not a secret one), not which key: the record itself
 * names it (key_id), for the operator.
 */
export class EncryptionKeyMissingError extends AppError {
  constructor(keyId) {
    super('encryption_key_missing', 'This file is stored encrypted, and this server does not have its key.', { status: 503, expose: true });
    this.keyId = keyId;
  }
}

export const keyIdOf = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);

/**
 * @returns {{ current: { key: Buffer, id: string }, byId: Map<string, Buffer> } | null}
 *   null when no key is set (development without encryption).
 */
export function dataKeys(config) {
  if (!config?.DATA_ENCRYPTION_KEY) return null;
  const current = Buffer.from(config.DATA_ENCRYPTION_KEY, 'base64');
  const byId = new Map([[keyIdOf(current), current]]);
  for (const k of config.DATA_ENCRYPTION_PREVIOUS_KEYS ?? []) {
    const key = Buffer.from(k, 'base64');
    byId.set(keyIdOf(key), key);
  }
  return { current: { key: current, id: keyIdOf(current) }, byId };
}

const aad = (context) => Buffer.from(`awardwise-data:${context}`, 'utf8');

/** @returns {{ ciphertext: Buffer, keyId: string }} */
export function encrypt(plaintext, context, keys) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.current.key, iv);
  cipher.setAAD(aad(context));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext: Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]), keyId: keys.current.id };
}

/** Throws if the key is unknown, or the value was changed or moved. */
export function decrypt(stored, keyId, context, keys) {
  const key = keys?.byId.get(keyId);
  if (!key) throw new EncryptionKeyMissingError(keyId);
  if (stored.length < HEADER || stored[0] !== VERSION) throw new Error('Unknown encrypted format.');
  const decipher = createDecipheriv('aes-256-gcm', key, stored.subarray(1, 13));
  decipher.setAAD(aad(context));
  decipher.setAuthTag(stored.subarray(13, HEADER));
  return Buffer.concat([decipher.update(stored.subarray(HEADER)), decipher.final()]);
}
