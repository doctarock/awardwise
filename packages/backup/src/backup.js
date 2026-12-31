/**
 * Backups (ADR-0030): the whole database and every stored file it refers to,
 * as of one moment, encrypted, in one folder per backup.
 *
 *   <BACKUP_PATH>/<id>/backup.json   id, times, key id; readable without the key
 *                     /manifest      what the backup holds (encrypted)
 *                     /database      pg_dump custom format (encrypted)
 *                     /files/<n>     stored files, numbered as in the manifest (encrypted)
 *
 * The folder is written as <id>.partial and renamed when complete, so a
 * folder with a plain id is always a finished backup.
 */
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPool } from '#platform/db.js';
import { NotFoundError } from '#platform/errors.js';
import { createStorage, sha256Hex } from '#platform/storage.js';
import { readContents, readFileReferences, readRoles, readRules, readSequences } from './catalogue.js';
import { backupKey, encryptStream, keyId, parseKey, readEncrypted, verifyEncrypted, writeEncrypted } from './crypto.js';
import { runTool } from './pg-tools.js';

const FORMAT = 1;
const ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
const PARTIAL = /^\d{8}T\d{6}Z-[0-9a-f]{6}\.partial$/;
const DAY = 86_400_000;

export const ownerPool = (config, connectionString, name = 'backup') =>
  createPool({ connectionString, ssl: config.DATABASE_SSL, max: 2, statementTimeoutMs: 0, applicationName: `awardwise-${name}` }, { error() {} });

export function requireKey(config) {
  const key = parseKey(config.BACKUP_ENCRYPTION_KEY);
  if (!key) throw new Error('BACKUP_ENCRYPTION_KEY must be set to a key made with: npm run backup -- key');
  return key;
}

async function readFileBuffer(storage, key) {
  const chunks = [];
  for await (const chunk of await storage.getObjectStream(key)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Make a backup. Resolves with its header and the stored files that were
 * missing or damaged. Such a backup is kept, since it holds everything else.
 *
 * @param {{ storage?: object, now?: Date, onDumped?: () => Promise<void> }} [options]
 *   onDumped runs between the dump and the files (tests use it)
 */
export async function createBackup(config, { storage = createStorage(config), now = new Date(), onDumped } = {}) {
  const master = requireKey(config);
  const id = `${now.toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(3).toString('hex')}`;
  const key = backupKey(master, id);
  const dir = path.join(config.BACKUP_PATH, `${id}.partial`);
  const at = (name) => path.join(dir, ...name.split('/'));
  const started = Date.now();
  await mkdir(at('files'), { recursive: true, mode: 0o700 });

  const pool = ownerPool(config, config.MIGRATION_DATABASE_URL);
  try {
    let manifest;
    let databaseBytes;
    const client = await pool.connect();
    try {
      // pg_dump joins this transaction's snapshot, so the description and the dump agree.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
      const { rows: [s] } = await client.query(
        `SELECT pg_export_snapshot() AS snapshot, (SELECT max(version) FROM platform.schema_migrations) AS schema_version,
                current_setting('server_version') AS server_version`,
      );
      manifest = {
        format: FORMAT,
        id,
        createdAt: now.toISOString(),
        schemaVersion: s.schema_version,
        serverVersion: s.server_version,
        ...(await readRoles(client)),
        rules: await readRules(client),
        sequences: await readSequences(client), // before the dump: they only go up
        tables: await readContents(client),
        closedAccounts: (await client.query("SELECT id FROM identity.users WHERE status = 'closed' ORDER BY id")).rows.map((r) => r.id),
        // ADR-0035: a restore from an older backup deletes these again.
        deletedOrganisations: (await client.query("SELECT DISTINCT organisation_id AS id FROM audit.events WHERE action = 'organisation.deleted' ORDER BY 1")).rows.map((r) => r.id),
        files: await readFileReferences(client),
      };
      databaseBytes = await runTool('pg_dump', ['--format=custom', '--no-password', `--snapshot=${s.snapshot}`], config.MIGRATION_DATABASE_URL, {
        config,
        read: (stdout) => encryptStream(stdout, at('database'), { key, id, name: 'database' }),
      });
      await client.query('COMMIT');
    } finally {
      client.release(true);
    }
    await onDumped?.();

    const problems = [];
    let n = 0;
    for (const file of manifest.files) {
      let data;
      try {
        data = await readFileBuffer(storage, file.key);
      } catch (err) {
        if (!(err instanceof NotFoundError) && err.code !== 'ENOENT') throw err;
        // Evidence deleted since the snapshot is meant to be gone.
        const still = (await readFileReferences(pool)).some((r) => r.key === file.key);
        file.missing = still ? 'missing' : 'deleted';
        if (still) problems.push(`${file.key} is missing from storage`);
        continue;
      }
      const actual = sha256Hex(data);
      if (actual !== file.sha256) {
        file.damaged = true;
        file.actualSha256 = actual;
        problems.push(`${file.key} does not match its recorded hash`);
      }
      file.name = `files/${++n}`;
      await writeEncrypted(at(file.name), data, { key, id, name: file.name });
    }
    await writeEncrypted(at('manifest'), Buffer.from(JSON.stringify(manifest)), { key, id, name: 'manifest' });
    const header = {
      format: FORMAT,
      id,
      createdAt: manifest.createdAt,
      completedAt: new Date().toISOString(),
      seconds: Math.round((Date.now() - started) / 100) / 10,
      keyId: keyId(master),
      schemaVersion: manifest.schemaVersion,
      databaseBytes,
      files: n,
      problems: problems.length,
    };
    await writeFile(at('backup.json'), `${JSON.stringify(header, null, 2)}\n`, { flag: 'wx', flush: true });
    await rename(dir, path.join(config.BACKUP_PATH, id));
    return { header, problems };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  } finally {
    await pool.end();
  }
}

async function entries(config) {
  return readdir(config.BACKUP_PATH).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
}

/** Finished backups, newest first. */
export async function listBackups(config) {
  const ids = (await entries(config)).filter((name) => ID.test(name)).sort().reverse();
  return Promise.all(ids.map(async (id) => {
    const header = JSON.parse(await readFile(path.join(config.BACKUP_PATH, id, 'backup.json'), 'utf8'));
    if (header.id !== id || header.format !== FORMAT) throw new Error(`${id} is not a backup this version can read.`);
    return header;
  }));
}

/** Open a backup by id, or the newest with 'latest'. Checks the key and decrypts the manifest. */
export async function openBackup(config, wanted = 'latest') {
  const master = requireKey(config);
  const backups = await listBackups(config);
  const header = wanted === 'latest' ? backups[0] : backups.find((b) => b.id === wanted);
  if (!header) throw new Error(wanted === 'latest' ? `There are no backups in ${config.BACKUP_PATH}.` : `There is no backup ${wanted}.`);
  if (header.keyId !== keyId(master)) throw new Error(`Backup ${header.id} needs the key ${header.keyId}; BACKUP_ENCRYPTION_KEY is ${keyId(master)}.`);
  const { id } = header;
  const key = backupKey(master, id);
  const options = (name) => ({ key, id, name });
  const at = (name) => path.join(config.BACKUP_PATH, id, ...name.split('/'));
  const read = (name) => readEncrypted(at(name), options(name));
  return { header, manifest: JSON.parse(await read('manifest')), read, at, options };
}

/** One stored file's bytes, checked against the manifest. */
export async function readBackedUpFile(backup, file) {
  const data = await backup.read(file.name);
  if (sha256Hex(data) !== (file.actualSha256 ?? file.sha256)) throw new Error(`The backup file "${file.name}" does not hold what the manifest says.`);
  return data;
}

/** Decrypt everything and check it against the manifest. Throws at the first thing wrong. */
export async function verifyBackup(config, wanted) {
  const backup = await openBackup(config, wanted);
  await verifyEncrypted(backup.at('database'), backup.options('database'));
  for (const file of backup.manifest.files) if (file.name) await readBackedUpFile(backup, file);
  return backup.header;
}

/**
 * Delete backups older than BACKUP_RETENTION_DAYS, and what interrupted
 * backups left behind. The newest backup is always kept.
 */
export async function pruneBackups(config, { now = new Date() } = {}) {
  const limit = now.getTime() - config.BACKUP_RETENTION_DAYS * DAY;
  const [, ...older] = await listBackups(config);
  const removed = older.filter((h) => Date.parse(h.createdAt) < limit).map((h) => h.id);
  for (const name of (await entries(config)).filter((e) => PARTIAL.test(e))) {
    if ((await stat(path.join(config.BACKUP_PATH, name))).mtimeMs < now.getTime() - DAY) removed.push(name);
  }
  for (const name of removed) await rm(path.join(config.BACKUP_PATH, name), { recursive: true });
  return removed;
}

const DRILLS = 'drills.jsonl';

export async function recordDrill(config, entry) {
  await appendFile(path.join(config.BACKUP_PATH, DRILLS), `${JSON.stringify(entry)}\n`);
}

/** For monitoring: is the newest backup recent and whole? Needs neither the key nor the database. */
export async function backupStatus(config, { now = new Date() } = {}) {
  const [latest] = await listBackups(config);
  const log = await readFile(path.join(config.BACKUP_PATH, DRILLS), 'utf8').catch(() => '');
  const lastDrill = log.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).at(-1) ?? null;
  const ageHours = latest ? (now.getTime() - Date.parse(latest.createdAt)) / 3_600_000 : null;
  const faults = [];
  if (!latest) faults.push('There are no backups.');
  else if (ageHours > config.BACKUP_MAX_AGE_HOURS) faults.push(`The newest backup is ${Math.floor(ageHours)} hours old; the limit is ${config.BACKUP_MAX_AGE_HOURS}.`);
  if (latest?.problems) faults.push(`Stored files missing or damaged when the newest backup was made: ${latest.problems}.`);
  if (lastDrill && !lastDrill.ok) faults.push(`The last restore drill failed (${lastDrill.at}).`);
  return { ok: faults.length === 0, faults, latest: latest ?? null, ageHours, lastDrill };
}
