/**
 * Backups and restores (ADR-0030), with the real pg_dump and pg_restore.
 * Everyone and everything is SYNTHETIC.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backupStatus, createBackup, listBackups, openBackup, pruneBackups, verifyBackup } from '#backup/backup.js';
import { compareRules, readRules } from '#backup/catalogue.js';
import { generateKey } from '#backup/crypto.js';
import { drill, restoreBackup, withDatabase } from '#backup/restore.js';
import { createPool } from '#platform/db.js';
import { loadConfig } from '#platform/config.js';
import { migrateUp } from '#platform/migrations.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { appPool, ownerPool, resetTestDatabase, testUrls } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { pgToolsEnv } from '../helpers/pg-tools.js';

const PASSWORD = 'synthetic-password-123';
const ME = '/api/v1/me';
let root;
let pool;
let owner;
let api;
let config;
let storage;
const databases = [];
const q = async (sql, params) => (await owner.query(sql, params)).rows;

async function person(label) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  return { client, user, email };
}
async function upload(p, text) {
  const r = await fetch(`${api.baseUrl}${ME}/evidence?description=SYNTHETIC%20evidence`, {
    method: 'POST', body: text,
    headers: { 'content-type': 'text/plain', 'x-filename': 'SYNTHETIC.txt', cookie: p.client.cookie, 'x-csrf-token': p.client.csrf },
  });
  assert.equal(r.status, 201, await r.clone().text());
  const { id } = (await r.json()).data;
  return (await q('SELECT storage_key FROM personal.evidence_items WHERE id = $1', [id]))[0].storage_key;
}
async function close(p) {
  const r = await p.client.post('/api/v1/identity/closure', { password: PASSWORD });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
/** A new, empty place to restore into. */
async function target(previousUrl) {
  const name = `awardwise_restore_${randomBytes(4).toString('hex')}_test`;
  await owner.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  databases.push(name);
  return { databaseUrl: withDatabase(testUrls().ownerUrl, name), appDatabaseUrl: withDatabase(testUrls().appUrl, name), storagePath: path.join(root, name), previousUrl };
}
async function query(url, sql, params) {
  const p = createPool({ connectionString: url, max: 1 });
  try {
    return (await p.query(sql, params)).rows;
  } finally {
    await p.end();
  }
}

before(async () => {
  await resetTestDatabase();
  root = await mkdtemp(path.join(tmpdir(), 'awardwise-backup-test-'));
  pool = appPool();
  owner = ownerPool();
  const env = { STORAGE_PATH: path.join(root, 'storage') };
  api = await startApi(pool, env);
  config = loadConfig({
    ...env, ...(await pgToolsEnv()), NODE_ENV: 'test', DATABASE_URL: testUrls().appUrl, MIGRATION_DATABASE_URL: testUrls().ownerUrl,
    BACKUP_PATH: path.join(root, 'backups'), BACKUP_ENCRYPTION_KEY: generateKey(),
  });
  storage = createFilesystemStorage(env.STORAGE_PATH);
});
beforeEach(() => rm(config.BACKUP_PATH, { recursive: true, force: true }));
after(async () => {
  for (const name of databases) await owner?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await api?.stop();
  await owner?.end();
  await pool?.end();
  if (root) await rm(root, { recursive: true, force: true });
});

describe('making a backup and restoring it', () => {
  test('a drill restores everything, finds it identical and leaves nothing behind', async () => {
    const p = await person('drill');
    await upload(p, 'SYNTHETIC drill evidence');
    assert.equal((await p.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Drill Pty Ltd' })).status, 201);

    const { header, problems } = await createBackup(config);
    assert.deepEqual(problems, []);
    assert.equal((await verifyBackup(config)).id, header.id);
    const r = await drill(config);
    assert.equal(r.id, header.id);
    assert.ok(r.rows > 0 && r.rules > 1000 && r.files === header.files && r.files >= 1);
    assert.ok(r.sessionsEnded >= 1, 'sessions do not survive a restore');
    assert.deepEqual(await q("SELECT datname FROM pg_database WHERE datname LIKE 'awardwise_drill_%'"), []);
    const status = await backupStatus(config);
    assert.equal(status.ok, true);
    assert.equal(status.lastDrill.ok, true);
  });

  test('the restored copy works: same people and files, new sign-ins, working row security', async () => {
    const p = await person('copy');
    const key = await upload(p, 'SYNTHETIC evidence to restore');
    await createBackup(config);
    const to = await target();
    await restoreBackup(config, 'latest', to);

    const copyPool = createPool({ connectionString: to.appDatabaseUrl, max: 3 });
    const copy = await startApi(copyPool, { DATABASE_URL: to.appDatabaseUrl, STORAGE_PATH: to.storagePath });
    try {
      const client = copy.client();
      client.cookie = p.client.cookie;
      assert.equal((await client.get(`${ME}/evidence`)).status, 401, 'an old session does not work');
      const login = await client.post('/api/v1/identity/login', { email: p.email, password: PASSWORD });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      const items = (await client.get(`${ME}/evidence`)).body.data;
      assert.equal(items.length, 1);
      const file = await fetch(`${copy.baseUrl}${ME}/evidence/${items[0].id}/content`, { headers: { cookie: client.cookie } });
      assert.equal(await file.text(), 'SYNTHETIC evidence to restore', 'the restored file opens with the same key');
      assert.ok(!(await readFile(path.join(to.storagePath, ...key.split('/')), 'latin1')).includes('SYNTHETIC'), 'and is still stored encrypted');
      const other = copy.client();
      await other.register(`new-${randomUUID().slice(0, 8)}@example.test`);
      assert.deepEqual((await other.get(`${ME}/evidence`)).body.data, []);
    } finally {
      await copy.stop();
      await copyPool.end();
    }
  });

  test('a backup is one moment: later changes are not in it', async () => {
    const p = await person('moment');
    const kept = await upload(p, 'SYNTHETIC kept');
    const deleted = await upload(p, 'SYNTHETIC deleted meanwhile');
    const { header, problems } = await createBackup(config, {
      onDumped: async () => {
        await upload(p, 'SYNTHETIC added meanwhile');
        await owner.query('DELETE FROM personal.evidence_items WHERE storage_key = $1', [deleted]);
        await storage.deletePrefix(deleted);
      },
    });
    assert.deepEqual(problems, [], 'a file deleted while the backup ran is not a fault');
    const { manifest } = await openBackup(config, header.id);
    const mine = manifest.files.filter((f) => f.key.includes(p.user.id));
    assert.deepEqual(mine.map((f) => [f.key, f.missing]).sort(), [[kept, undefined], [deleted, 'deleted']].sort());
    await drill(config);
  });

  test('a stored file that is missing or damaged is reported, and the rest is still backed up', async () => {
    const p = await person('faulty');
    const lost = await upload(p, 'SYNTHETIC lost');
    const damaged = await upload(p, 'SYNTHETIC intact');
    const original = await readFile(path.join(root, 'storage', ...damaged.split('/')));
    await storage.deletePrefix(lost);
    await writeFile(path.join(root, 'storage', ...damaged.split('/')), 'SYNTHETIC broken');
    try {
      const { header, problems } = await createBackup(config);
      assert.equal(header.problems, 2);
      assert.deepEqual(problems.sort(), [`${damaged} does not match its recorded hash`, `${lost} is missing from storage`].sort());
      assert.equal((await backupStatus(config)).ok, false);
      const r = await drill(config);
      assert.deepEqual([r.filesMissing, r.filesDamaged], [[lost], [damaged]]);
    } finally {
      await writeFile(path.join(root, 'storage', ...damaged.split('/')), original);
      await owner.query('DELETE FROM personal.evidence_items WHERE storage_key = $1', [lost]);
    }
  });
});

describe('accounts closed since the backup', () => {
  test('are closed again, known from a newer backup or from the previous database', async () => {
    const [first, second, stays] = [await person('closed-first'), await person('closed-second'), await person('stays')];
    await upload(first, 'SYNTHETIC private');
    const { header: old } = await createBackup(config, { now: new Date(Date.now() - 3_600_000) });
    await close(first);
    const { header: newer } = await createBackup(config);
    await close(second);

    const fromBackup = await target();
    const a = await restoreBackup(config, old.id, fromBackup);
    assert.deepEqual(a.closures, { closed: [first.user.id], refused: [], organisationsDeleted: [], newerBackups: [newer.id], previousDatabase: false });
    const emails = (await query(fromBackup.databaseUrl, 'SELECT email FROM identity.users')).map((r) => r.email);
    assert.ok(!emails.includes(first.email));
    assert.ok(emails.includes(second.email) && emails.includes(stays.email));
    assert.deepEqual(await query(fromBackup.databaseUrl, 'SELECT id FROM personal.evidence_items WHERE user_id = $1', [first.user.id]), []);
    const jobs = await query(fromBackup.databaseUrl, "SELECT payload FROM platform.jobs WHERE job_type = 'personal.delete_files' AND status = 'pending'");
    assert.ok(jobs.some((j) => j.payload.userId === first.user.id), 'the restored files are deleted by the worker');

    const b = await restoreBackup(config, old.id, await target(testUrls().ownerUrl));
    assert.deepEqual(b.closures.closed, [first.user.id, second.user.id].sort());
    assert.equal(b.closures.previousDatabase, true);
  });

  test('one that cannot be closed again is reported, not skipped quietly', async () => {
    const [boss, next] = [await person('old-owner'), await person('next-owner')];
    const orgId = (await boss.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Handover Pty Ltd' })).body.data.id;
    await owner.query("INSERT INTO tenancy.memberships (organisation_id, user_id, role_key) VALUES ($1, $2, 'hr_manager')", [orgId, next.user.id]);
    const { header } = await createBackup(config);
    await owner.query("UPDATE tenancy.memberships SET role_key = 'owner' WHERE user_id = $1", [next.user.id]);
    await close(boss);
    const r = await restoreBackup(config, header.id, await target(testUrls().ownerUrl));
    assert.ok(!r.closures.closed.includes(boss.user.id));
    assert.match(r.closures.refused.find((x) => x.id === boss.user.id).reason, /only owner/);
  });
});

describe('organisations deleted since the backup (ADR-0035)', () => {
  test('are deleted again, known from a newer backup or from the previous database', async () => {
    const boss = await person('deleted-org-owner');
    const create = async (name) => (await boss.client.post('/api/v1/organisations', { legalName: name })).body.data.id;
    const [first, second, stays] = [await create('SYNTHETIC First Deleted'), await create('SYNTHETIC Second Deleted'), await create('SYNTHETIC Stays')];
    const { header: old } = await createBackup(config, { now: new Date(Date.now() - 3_600_000) });
    await owner.query('SELECT tenancy.delete_organisation($1)', [first]);
    const { header: newer } = await createBackup(config);
    await owner.query('SELECT tenancy.delete_organisation($1)', [second]);

    const fromBackup = await target();
    const a = await restoreBackup(config, old.id, fromBackup);
    assert.deepEqual(a.closures.organisationsDeleted, [first]);
    assert.deepEqual(a.closures.newerBackups, [newer.id]);
    const left = (await query(fromBackup.databaseUrl, 'SELECT id FROM tenancy.organisations WHERE id = ANY($1)', [[first, second, stays]])).map((o) => o.id);
    assert.deepEqual(left.sort(), [second, stays].sort());

    const b = await restoreBackup(config, old.id, await target(testUrls().ownerUrl));
    assert.deepEqual(b.closures.organisationsDeleted, [first, second].sort());
  });
});

describe('what a restore refuses', () => {
  test('a database or a folder that is not empty', async () => {
    await createBackup(config);
    await assert.rejects(restoreBackup(config, 'latest', { databaseUrl: testUrls().ownerUrl, appDatabaseUrl: testUrls().appUrl, storagePath: path.join(root, 'unused') }), /database to restore into is not empty/);
    const to = await target();
    await mkdir(to.storagePath);
    await writeFile(path.join(to.storagePath, 'something'), 'x');
    await assert.rejects(restoreBackup(config, 'latest', to), /storage folder to restore into is not empty/);
    await assert.rejects(restoreBackup(config, 'latest', { ...to, appDatabaseUrl: testUrls().appUrl }), /different databases/);
  });

  test('a backup that was changed, mixed up or encrypted with another key', async () => {
    const p = await person('tamper');
    await upload(p, 'SYNTHETIC one');
    await upload(p, 'SYNTHETIC two');
    const { header } = await createBackup(config);
    const dir = path.join(config.BACKUP_PATH, header.id);
    const safe = path.join(root, 'safe');
    await cp(dir, safe, { recursive: true });
    const reset = async () => {
      await rm(dir, { recursive: true });
      await cp(safe, dir, { recursive: true });
    };
    for (const name of ['database', 'manifest', 'files/1']) {
      const file = path.join(dir, ...name.split('/'));
      const data = await readFile(file);
      data[Math.floor(data.length / 2)] ^= 1;
      await writeFile(file, data);
      await assert.rejects(verifyBackup(config), new RegExp(`"${name}" is damaged or was changed`));
      const to = await target();
      await assert.rejects(restoreBackup(config, 'latest', to), /damaged or was changed/);
      assert.deepEqual(await query(to.databaseUrl, "SELECT 1 FROM pg_namespace WHERE nspname = 'platform'"), [], 'nothing was restored');
      await reset();
    }
    await rename(path.join(dir, 'files', '1'), path.join(dir, 'files', 'x'));
    await rename(path.join(dir, 'files', '2'), path.join(dir, 'files', '1'));
    await rename(path.join(dir, 'files', 'x'), path.join(dir, 'files', '2'));
    await assert.rejects(verifyBackup(config), /damaged or was changed/, 'files cannot be swapped');
    await reset();
    await assert.rejects(verifyBackup({ ...config, BACKUP_ENCRYPTION_KEY: generateKey() }), /needs the key/);
    await assert.rejects(createBackup({ ...config, BACKUP_ENCRYPTION_KEY: 'short' }), /BACKUP_ENCRYPTION_KEY must be set/);
    assert.equal((await verifyBackup(config)).id, header.id);
    await rm(safe, { recursive: true });
  });

  test('a copy whose protections differ from the original', async () => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      const rules = await readRules(client);
      for (const [change, expected] of [
        ['ALTER TABLE identity.users DISABLE ROW LEVEL SECURITY', /^relation identity\.users differs$/],
        ['DROP TRIGGER evidence_shares_guard ON personal.evidence_shares', /^trigger personal\.evidence_shares\.evidence_shares_guard is missing$/],
        ['GRANT EXECUTE ON FUNCTION kb.auto_publish(uuid, boolean) TO PUBLIC', /^function kb\.auto_publish\(uuid,boolean\) differs$/],
        ['GRANT SELECT (password_hash) ON identity.users TO awardwise_app', /^column identity\.users\.password_hash differs$/],
      ]) {
        await client.query('SAVEPOINT s');
        await client.query(change);
        const found = compareRules(rules, await readRules(client));
        assert.ok(found.length === 1 && expected.test(found[0]), `${change}: ${found.join('; ')}`);
        await client.query('ROLLBACK TO SAVEPOINT s');
      }
      assert.deepEqual(compareRules(rules, await readRules(client)), []);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('keeping backups', () => {
  test('nothing about anyone can be read without the key', async () => {
    const p = await person('unreadable');
    const key = await upload(p, 'SYNTHETIC secret contents');
    await createBackup(config);
    for (const entry of await readdir(config.BACKUP_PATH, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const data = await readFile(path.join(entry.parentPath, entry.name));
      for (const secret of [p.email, p.user.id, key, 'SYNTHETIC', 'PGDMP', config.BACKUP_ENCRYPTION_KEY]) assert.ok(!data.includes(secret), `${entry.name} contains ${secret}`);
    }
  });

  test('a failed backup leaves nothing that looks like one', async () => {
    await assert.rejects(createBackup(config, { onDumped: async () => { throw new Error('stopped'); } }), /stopped/);
    assert.deepEqual(await readdir(config.BACKUP_PATH), []);
    const broken = { ...config, PG_TOOLS_CONTAINER: undefined, PG_TOOLS_PATH: path.join(root, 'no-such-folder') };
    await assert.rejects(createBackup(broken), /PostgreSQL 16 client tools/);
    assert.deepEqual(await readdir(config.BACKUP_PATH), []);
  });

  test('old backups are deleted; the newest is always kept, and status says when it is too old', async () => {
    assert.deepEqual((await backupStatus(config)).faults, ['There are no backups.']);
    const daysAgo = (n) => new Date(Date.now() - n * 86_400_000);
    const { header: oldest } = await createBackup(config, { now: daysAgo(40) });
    const { header: old } = await createBackup(config, { now: daysAgo(31) });
    assert.deepEqual(await pruneBackups(config), [oldest.id], 'the newest stays although it is past retention');
    assert.match((await backupStatus(config)).faults[0], /hours old; the limit is 26/);

    const { header: recent } = await createBackup(config, { now: daysAgo(29) });
    const { header: latest } = await createBackup(config);
    const stale = path.join(config.BACKUP_PATH, '20200101T000000Z-abcdef.partial');
    const running = path.join(config.BACKUP_PATH, '20200101T000000Z-abcde0.partial');
    const foreign = path.join(config.BACKUP_PATH, 'someone-elses-folder');
    for (const d of [stale, running, foreign]) await mkdir(d);
    for (const d of [stale, foreign]) await utimes(d, daysAgo(60), daysAgo(60));
    assert.deepEqual((await pruneBackups(config)).sort(), [path.basename(stale), old.id].sort());
    assert.deepEqual((await listBackups(config)).map((b) => b.id), [latest.id, recent.id]);
    assert.ok((await readdir(config.BACKUP_PATH)).includes('someone-elses-folder'));
    assert.equal((await backupStatus(config)).ok, true);
  });
});

describe('a schema owner without superuser rights, as in production', () => {
  test('can install AwardWise, with the same rules as a superuser gives, and restore a backup', async () => {
    const name = `awardwise_owner_${randomBytes(4).toString('hex')}`;
    const password = randomBytes(12).toString('hex');
    await owner.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER CREATEROLE`);
    const made = [];
    const asOwner = (url) => {
      const u = new URL(url);
      u.username = name;
      u.password = password;
      return u.toString();
    };
    try {
      const helpers = (await q("SELECT rolname FROM pg_roles WHERE rolname LIKE 'awardwise\\_%' AND NOT rolcanlogin")).map((r) => r.rolname);
      for (const r of helpers) await owner.query(`GRANT ${r} TO ${name} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
      const [installed, restored] = [await target(), await target()];
      for (const t of [installed, restored]) {
        const db = new URL(t.databaseUrl).pathname.slice(1);
        made.push(db);
        await owner.query(`ALTER DATABASE ${db} OWNER TO ${name}`);
      }

      const p = createPool({ connectionString: asOwner(installed.databaseUrl), max: 1 });
      const rulesOf = async (db) => {
        const c = await db.connect();
        try {
          return await readRules(c);
        } finally {
          c.release();
        }
      };
      try {
        await migrateUp(p);
        assert.deepEqual(compareRules(await rulesOf(owner), await rulesOf(p)), []);
      } finally {
        await p.end();
      }

      await createBackup(config);
      const r = await restoreBackup(config, 'latest', { ...restored, databaseUrl: asOwner(restored.databaseUrl) });
      assert.ok(r.rows > 0);
    } finally {
      for (const db of made) await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await owner.query(`DROP OWNED BY ${name} CASCADE`);
      await owner.query(`DROP ROLE ${name}`);
    }
  });
});
