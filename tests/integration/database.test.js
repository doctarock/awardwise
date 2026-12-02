import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withTransaction } from '#platform/db.js';
import { DEFAULT_MIGRATIONS_DIR, migrateUp, migrationStatus } from '#platform/migrations.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';

let app;
let owner;

before(async () => {
  await resetTestDatabase();
  app = appPool(1); // a single connection, so setting-leak tests reuse the same session
  owner = ownerPool();
});

after(async () => {
  await app.end();
  await owner.end();
});

test('migrations are recorded and re-running is a no-op', async () => {
  const status = await migrationStatus(owner);
  assert.equal(status.pending.length, 0);
  assert.equal(status.applied.at(-1).version, status.latestFileVersion);
  const second = await migrateUp(owner);
  assert.deepEqual(second.applied, []);
});

test('concurrent migration runners do not conflict', async () => {
  const second = ownerPool();
  try {
    const [a, b] = await Promise.all([migrateUp(owner), migrateUp(second)]);
    assert.deepEqual([...a.applied, ...b.applied], []);
  } finally {
    await second.end();
  }
});

test('an edited, already-applied migration is refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aw-migrations-'));
  try {
    await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    const first = path.join(dir, '0001_foundation.sql');
    await writeFile(first, (await readFile(first, 'utf8')) + '\n-- tampered\n');
    await assert.rejects(migrateUp(owner, { dir }), /Checksum mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failing migration rolls back completely and is not recorded', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aw-migrations-'));
  try {
    await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    const status = await migrationStatus(owner);
    const next = String(status.latestFileVersion + 1).padStart(4, '0');
    await writeFile(path.join(dir, `${next}_broken.sql`), 'CREATE TABLE platform.should_not_exist (id int);\nSELECT 1/0;\n');
    await assert.rejects(migrateUp(owner, { dir }), /broken\.sql failed/);
    const { rows } = await owner.query("SELECT to_regclass('platform.should_not_exist') AS t");
    assert.equal(rows[0].t, null);
    assert.equal((await migrationStatus(owner)).applied.length, status.applied.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the application role is unprivileged: no superuser, no RLS bypass, owns nothing', async () => {
  const { rows } = await app.query(
    'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user',
  );
  assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
  const owned = await owner.query(
    `SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = 'awardwise_app'`,
  );
  assert.equal(owned.rows[0].n, 0);
});

test('the application role cannot alter schema or migration history', async () => {
  await assert.rejects(app.query('CREATE TABLE platform.x (id int)'), { code: '42501' });
  await assert.rejects(app.query('CREATE TABLE public.x (id int)'), { code: '42501' });
  await assert.rejects(app.query('DELETE FROM platform.schema_migrations'), { code: '42501' });
  await assert.rejects(app.query("UPDATE platform.schema_migrations SET name = 'x'"), { code: '42501' });
  await assert.rejects(app.query('DELETE FROM platform.jobs'), { code: '42501' });
  await assert.rejects(app.query('DROP TABLE platform.jobs'), { code: '42501' });
});

test('NUMERIC values are returned as exact strings, never floats', async () => {
  const { rows } = await app.query("SELECT 0.1::numeric + 0.2::numeric AS sum, 12345678901234567890.123456::numeric AS big");
  assert.equal(rows[0].sum, '0.3');
  assert.equal(rows[0].big, '12345678901234567890.123456');
});

test('transaction-local settings are visible inside and cleared after the transaction', async () => {
  const inside = await withTransaction(
    app,
    async (c) => (await c.query("SELECT current_setting('app.user_id', true) AS v")).rows[0].v,
    { settings: { 'app.user_id': '11111111-1111-1111-1111-111111111111' } },
  );
  assert.equal(inside, '11111111-1111-1111-1111-111111111111');
  // Same pooled connection (pool max = 1): the setting must not leak.
  const { rows } = await app.query("SELECT coalesce(current_setting('app.user_id', true), '') AS v");
  assert.equal(rows[0].v, '');
});

test('settings are cleared after a rolled-back transaction too', async () => {
  await assert.rejects(
    withTransaction(app, async () => { throw new Error('boom'); }, { settings: { 'app.organisation_id': 'x' } }),
    /boom/,
  );
  const { rows } = await app.query("SELECT coalesce(current_setting('app.organisation_id', true), '') AS v");
  assert.equal(rows[0].v, '');
});

test('setting names are validated to prevent misuse', async () => {
  await assert.rejects(withTransaction(app, async () => {}, { settings: { 'role': 'postgres' } }), /Invalid transaction setting/);
  await assert.rejects(withTransaction(app, async () => {}, { settings: { 'app.x; drop': '1' } }), /Invalid transaction setting/);
});

test('read-only transactions reject writes', async () => {
  await assert.rejects(
    withTransaction(app, (c) => c.query("INSERT INTO platform.jobs (job_type) VALUES ('platform.noop')"), { readOnly: true }),
    { code: '25006' },
  );
});
