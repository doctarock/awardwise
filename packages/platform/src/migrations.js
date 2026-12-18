/**
 * Forward-only SQL migration runner.
 *
 * Migrations are plain SQL files named `NNNN_description.sql` in
 * database/migrations. Each is applied in its own transaction and recorded in
 * platform.schema_migrations with a SHA-256 checksum. Editing an applied
 * migration is detected and refused: fix forward with a new migration.
 *
 * A session-level advisory lock prevents concurrent runners (e.g. several
 * containers starting at once) from racing.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../../database/migrations/', import.meta.url));
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// Arbitrary constant identifying the AwardWise migration lock.
const ADVISORY_LOCK_KEY = 0x41574d47; // "AWMG"

export function checksum(sql) {
  // Normalise line endings so checkouts on Windows and Linux agree.
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Parse and validate the migration directory listing. */
export function parseMigrationFilenames(filenames) {
  const migrations = [];
  const seen = new Map();
  for (const file of filenames) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE_PATTERN.exec(file);
    if (!m) throw new Error(`Migration filename does not match NNNN_name.sql: ${file}`);
    const version = Number(m[1]);
    if (seen.has(version)) throw new Error(`Duplicate migration version ${m[1]}: ${seen.get(version)} and ${file}`);
    seen.set(version, file);
    migrations.push({ version, name: m[2], file });
  }
  migrations.sort((a, b) => a.version - b.version);
  return migrations;
}

export async function loadMigrations(dir = DEFAULT_MIGRATIONS_DIR) {
  const list = parseMigrationFilenames(await readdir(dir));
  return Promise.all(
    list.map(async (m) => {
      const sql = await readFile(path.join(dir, m.file), 'utf8');
      return { ...m, sql, checksum: checksum(sql) };
    }),
  );
}

async function ensureMigrationsTable(client) {
  await client.query('CREATE SCHEMA IF NOT EXISTS platform');
  await client.query(`
    CREATE TABLE IF NOT EXISTS platform.schema_migrations (
      version      integer PRIMARY KEY,
      name         text        NOT NULL,
      checksum     text        NOT NULL,
      applied_at   timestamptz NOT NULL DEFAULT now(),
      execution_ms integer     NOT NULL
    )`);
}

async function appliedMigrations(client) {
  const { rows } = await client.query(
    'SELECT version, name, checksum, applied_at FROM platform.schema_migrations ORDER BY version',
  );
  return rows;
}

/** Compare applied migrations with files on disk. Throws on drift. */
export function planMigrations(files, applied) {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of applied) {
    const file = byVersion.get(row.version);
    if (!file) throw new Error(`Applied migration ${row.version}_${row.name} is missing from disk`);
    if (file.checksum !== row.checksum) {
      throw new Error(`Checksum mismatch for applied migration ${file.file}; migrations are immutable once applied`);
    }
  }
  const appliedVersions = new Set(applied.map((r) => r.version));
  const pending = files.filter((f) => !appliedVersions.has(f.version));
  const latestApplied = applied.length ? Math.max(...applied.map((r) => r.version)) : 0;
  const outOfOrder = pending.filter((f) => f.version < latestApplied);
  if (outOfOrder.length) {
    throw new Error(`Pending migrations are older than the latest applied (${latestApplied}): ${outOfOrder.map((f) => f.file).join(', ')}`);
  }
  return pending;
}

/** Functions a migration hands to another role: [{ schema, role }], one entry per pair. */
export function ownershipHandovers(sql) {
  const found = new Map();
  for (const [, schema, role] of sql.matchAll(/^ALTER FUNCTION ([a-z_]+)\.[^;]*? OWNER TO ([a-z_]+);/gm)) {
    if (role !== 'current_user') found.set(`${schema}.${role}`, { schema, role });
  }
  return [...found.values()];
}

/**
 * Run `fn` while the roles named in `handovers` may create in the schema.
 * PostgreSQL asks that of a function's new owner unless a superuser makes the
 * change, and the production owner is not one. Must run inside a transaction:
 * the privilege is never visible outside it.
 */
export async function withOwnershipHandover(client, handovers, fn) {
  const granted = [];
  for (const { schema, role } of handovers) {
    const { rows: [r] } = await client.query('SELECT to_regnamespace($1) IS NOT NULL AS schema, to_regrole($2) IS NOT NULL AS role', [schema, role]);
    if (!r.schema) continue;
    if (!r.role) await client.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
    await client.query(`GRANT CREATE ON SCHEMA ${schema} TO ${role}`);
    granted.push({ schema, role });
  }
  const result = await fn();
  for (const { schema, role } of granted) await client.query(`REVOKE CREATE ON SCHEMA ${schema} FROM ${role}`);
  return result;
}

/**
 * Apply all pending migrations.
 * @param {import('pg').Pool} pool  a pool connected as the schema owner
 * @returns {Promise<{ applied: string[] }>}
 */
export async function migrateUp(pool, { dir = DEFAULT_MIGRATIONS_DIR, logger } = {}) {
  const files = await loadMigrations(dir);
  const client = await pool.connect();
  const appliedNow = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    try {
      await ensureMigrationsTable(client);
      const pending = planMigrations(files, await appliedMigrations(client));
      for (const m of pending) {
        const started = Date.now();
        logger?.info('applying migration', { migration: m.file });
        try {
          await client.query('BEGIN');
          await withOwnershipHandover(client, ownershipHandovers(m.sql), () => client.query(m.sql));
          await client.query(
            'INSERT INTO platform.schema_migrations (version, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)',
            [m.version, m.name, m.checksum, Date.now() - started],
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw new Error(`Migration ${m.file} failed: ${err.message}`, { cause: err });
        }
        appliedNow.push(m.file);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
  return { applied: appliedNow };
}

/** Report applied and pending migrations without changing anything. */
export async function migrationStatus(pool, { dir = DEFAULT_MIGRATIONS_DIR } = {}) {
  const files = await loadMigrations(dir);
  const { rows: exists } = await pool.query("SELECT to_regclass('platform.schema_migrations') AS t");
  const applied = exists[0].t ? (await pool.query('SELECT version, name, checksum, applied_at FROM platform.schema_migrations ORDER BY version')).rows : [];
  const pending = planMigrations(files, applied);
  return { applied, pending: pending.map((m) => m.file), latestFileVersion: files.at(-1)?.version ?? 0 };
}
