/**
 * Encryption of backup files: AES-256-GCM, with a key per backup derived from
 * BACKUP_ENCRYPTION_KEY. Each file is bound to its backup and its name, so
 * files cannot be swapped between backups or renamed within one.
 *
 * File layout: nonce (12 bytes), ciphertext, tag (16 bytes).
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ALGORITHM = 'aes-256-gcm';
const NONCE = 12;
const TAG = 16;

export function generateKey() {
  return randomBytes(32).toString('base64');
}

/** The 32-byte key, or null if `value` is not one. */
export function parseKey(value) {
  return /^[A-Za-z0-9+/]{43}=$/.test(value ?? '') ? Buffer.from(value, 'base64') : null;
}

/** A short public name for a key: says which key a backup needs, and nothing about it. */
export function keyId(key) {
  return createHash('sha256').update('awardwise-backup-key-id').update(key).digest('hex').slice(0, 12);
}

export function backupKey(key, id) {
  return Buffer.from(hkdfSync('sha256', key, id, 'awardwise-backup-v1', 32));
}

const aad = (id, name) => Buffer.from(`${id}/${name}`);
const damaged = (name) => new Error(`The backup file "${name}" is damaged or was changed.`);

export async function writeEncrypted(file, buffer, { key, id, name }) {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv(ALGORITHM, key, nonce).setAAD(aad(id, name));
  await writeFile(file, Buffer.concat([nonce, cipher.update(buffer), cipher.final(), cipher.getAuthTag()]), { flag: 'wx', flush: true });
}

/** Encrypt a stream to a file. Resolves with the plaintext's size. */
export async function encryptStream(source, file, { key, id, name }) {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv(ALGORITHM, key, nonce).setAAD(aad(id, name));
  let size = 0;
  const encrypt = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(null, cipher.update(chunk));
    },
    flush(done) {
      cipher.final();
      done(null, cipher.getAuthTag());
    },
  });
  encrypt.push(nonce);
  await pipeline(source, encrypt, createWriteStream(file, { flags: 'wx', flush: true }));
  return size;
}

export async function readEncrypted(file, { key, id, name }) {
  const data = await readFile(file);
  if (data.length < NONCE + TAG) throw damaged(name);
  const decipher = createDecipheriv(ALGORITHM, key, data.subarray(0, NONCE), { authTagLength: TAG }).setAAD(aad(id, name)).setAuthTag(data.subarray(-TAG));
  try {
    return Buffer.concat([decipher.update(data.subarray(NONCE, -TAG)), decipher.final()]);
  } catch {
    throw damaged(name);
  }
}

/**
 * Decrypt a file into `target`. The tag is only checked at the end, so call
 * verifyEncrypted first when the target acts on what it receives.
 */
export async function decryptStream(file, target, { key, id, name }) {
  const nonce = Buffer.alloc(NONCE);
  const tag = Buffer.alloc(TAG);
  const handle = await open(file);
  let size;
  try {
    ({ size } = await handle.stat());
    if (size < NONCE + TAG) throw damaged(name);
    await handle.read(nonce, 0, NONCE, 0);
    await handle.read(tag, 0, TAG, size - TAG);
  } finally {
    await handle.close();
  }
  const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG }).setAAD(aad(id, name)).setAuthTag(tag);
  const decrypt = new Transform({
    transform(chunk, _encoding, done) {
      done(null, decipher.update(chunk));
    },
    flush(done) {
      try {
        decipher.final();
        done();
      } catch {
        done(damaged(name));
      }
    },
  });
  const empty = size === NONCE + TAG;
  await pipeline(empty ? Readable.from([]) : createReadStream(file, { start: NONCE, end: size - TAG - 1 }), decrypt, target);
}

export async function verifyEncrypted(file, options) {
  await decryptStream(file, new Writable({ write: (_chunk, _encoding, done) => done() }), options);
}
