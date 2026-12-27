/**
 * Object storage abstraction for preserved source documents and, later,
 * evidence files.
 *
 * Interface (all drivers):
 *   putObject(key, buffer, { contentType })  idempotent; never overwrites different bytes
 *   getObjectStream(key)                     Readable stream, or throws NotFoundError
 *   headObject(key)                          { size } or null
 *   deletePrefix(prefix)                     removes evidence: one object ("evidence/<user>/<item>", or
 *                                            "evidence/<user>/<item>.<key id>" when encrypted), or a
 *                                            person's folder ("evidence/<user>/")
 *
 * Only evidence can be deleted. Source documents and other preserved bytes
 * are the record of what was published and are refused.
 *
 * Source documents use content-addressed keys (sha256/ab/cd/<hash>), so an
 * object can never be silently replaced. The S3-compatible driver is planned
 * (see BUILD_STATUS.md); the filesystem driver serves development, tests and
 * single-node deployments with a persistent volume.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NotFoundError } from './errors.js';

const KEY = /^[a-z0-9][a-z0-9/_.-]{0,499}$/;

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Content-addressed key for a document's bytes. */
export function contentKey(hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid sha256 hash');
  return `sha256/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
}

const DELETABLE = /^evidence\/[0-9a-f-]{36}\/([0-9a-f-]{36}(\.[0-9a-f]{16})?)?$/;

/** A whole stored object as one buffer. */
export async function readObject(storage, key) {
  const chunks = [];
  for await (const chunk of await storage.getObjectStream(key)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function assertKey(key) {
  if (!KEY.test(key) || key.includes('..') || key.includes('//')) throw new Error(`Invalid storage key: ${key}`);
}

export function createFilesystemStorage(root) {
  const base = path.resolve(root);
  const resolve = (key) => {
    assertKey(key);
    const full = path.resolve(base, ...key.split('/'));
    if (!full.startsWith(base + path.sep)) throw new Error('Storage key escapes the storage root');
    return full;
  };

  return {
    driver: 'filesystem',
    async putObject(key, buffer) {
      const file = resolve(key);
      const existing = await stat(file).catch(() => null);
      if (existing) {
        if (existing.size !== buffer.length) throw new Error(`Refusing to overwrite storage object ${key} with different content`);
        return { created: false };
      }
      await mkdir(path.dirname(file), { recursive: true });
      // Write to a temporary file then rename, so readers never see partial objects.
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, buffer, { flag: 'wx' });
      await rename(tmp, file);
      return { created: true };
    },
    async headObject(key) {
      const info = await stat(resolve(key)).catch(() => null);
      return info?.isFile() ? { size: info.size } : null;
    },
    async deletePrefix(prefix) {
      if (!DELETABLE.test(prefix)) throw new Error(`Refusing to delete from storage: ${prefix}`);
      await rm(resolve(prefix.replace(/\/$/, '')), { recursive: true, force: true });
    },
    async getObjectStream(key) {
      const file = resolve(key);
      if (!(await this.headObject(key))) throw new NotFoundError('The stored document is missing.');
      return createReadStream(file);
    },
  };
}

export function createStorage(config) {
  switch (config.STORAGE_DRIVER) {
    case 'filesystem':
      return createFilesystemStorage(config.STORAGE_PATH);
    default:
      throw new Error(`Unsupported storage driver: ${config.STORAGE_DRIVER}`);
  }
}
