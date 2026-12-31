/**
 * Restoring a backup (ADR-0030), always into an empty database and an empty
 * storage folder. Nothing existing is ever overwritten: the operator points
 * AwardWise at the restored copy once the checks pass.
 *
 * After the copy matches the backup exactly, it is made safe to open:
 * migrations are brought up to this version, everyone is signed out, and
 * accounts closed since the backup are closed again.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordAuditEvent } from '#audit/service.js';
import { closeCurrentAccount } from '#identity/closure.js';
import { createPool, withTransaction } from '#platform/db.js';
import { migrateUp, withOwnershipHandover } from '#platform/migrations.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { listBackups, openBackup, ownerPool, readBackedUpFile, recordDrill } from './backup.js';
import { compareRules, readContents, readFileReferences, readRules, readSequences } from './catalogue.js';
import { decryptStream, verifyEncrypted } from './crypto.js';
import { runTool } from './pg-tools.js';

function identifier(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unexpected name in the backup: ${name}`);
  return name;
}

export function withDatabase(url, name) {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

async function requireEmpty(pool, storagePath) {
  const { rows } = await pool.query(
    `(SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public') LIMIT 1)
     UNION ALL
     (SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S') LIMIT 1)`,
  );
  if (rows[0]) throw new Error('The database to restore into is not empty. Create a new one; a restore never overwrites.');
  const files = await readdir(storagePath).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  if (files.length) throw new Error('The storage folder to restore into is not empty. Use a new one; a restore never overwrites.');
}

/** Roles live outside the database, so a new server lacks them. Login roles need a password and are left to the operator. */
async function ensureRoles(client, { roles, memberships }) {
  const { rows } = await client.query('SELECT rolname::text AS name, rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname = ANY($1)', [roles.map((r) => r.name)]);
  const existing = new Map(rows.map((r) => [r.name, r]));
  for (const r of roles) {
    if (existing.get(r.name)?.unsafe) throw new Error(`The role ${r.name} must not be a superuser or bypass row security.`);
    if (existing.has(r.name)) continue;
    if (r.login) throw new Error(`The role ${r.name} does not exist on this server. Create it first (docs/operations/database.md, "Provisioning").`);
    await client.query(`CREATE ROLE ${identifier(r.name)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
  }
  for (const m of memberships) {
    const { rows: [have] } = await client.query(
      'SELECT 1 FROM pg_auth_members WHERE roleid = to_regrole($1) AND member = to_regrole($2) AND inherit_option = $3 AND set_option = $4',
      [m.role, m.member, m.inherit, m.set],
    );
    if (!have) await client.query(`GRANT ${identifier(m.role)} TO ${identifier(m.member)} WITH INHERIT ${m.inherit ? 'TRUE' : 'FALSE'}, SET ${m.set ? 'TRUE' : 'FALSE'}`);
  }
}

/** pg_restore leaves every function with the restoring role; give back those that belong to another. */
async function handOverFunctions(client, handovers) {
  for (const { schema, signature, role } of handovers) {
    identifier(schema);
    identifier(role);
    const { rows: [f] } = await client.query('SELECT to_regprocedure($1)::text AS name', [signature]);
    if (!f.name) throw new Error(`The function ${signature} was not restored.`);
    await client.query(`GRANT ${role} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
    await withOwnershipHandover(client, [{ schema, role }], () => client.query(`ALTER FUNCTION ${f.name} OWNER TO ${role}`));
    await client.query(`REVOKE ${role} FROM CURRENT_USER`);
  }
}

function compareContents(expected, actual) {
  const out = [];
  for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const [e, a] = [expected[name], actual[name]];
    if (!e || !a) out.push(`table ${name} is ${a ? 'unexpected' : 'missing'}`);
    else if (e.rows !== a.rows) out.push(`table ${name} has ${a.rows} rows instead of ${e.rows}`);
    else if (e.digest !== a.digest) out.push(`table ${name} has different contents`);
  }
  return out;
}

/** Is the copy what was backed up? Returns everything that is not. */
async function checkCopy(pool, { manifest }, storage) {
  return withTransaction(pool, async (client) => {
    const faults = compareRules(manifest.rules, await readRules(client));
    faults.push(...compareContents(manifest.tables, await readContents(client)));
    const sequences = await readSequences(client);
    for (const [name, value] of Object.entries(manifest.sequences)) {
      if (!(name in sequences) || BigInt(sequences[name]) < BigInt(value)) faults.push(`sequence ${name} is behind`);
    }
    const known = new Map(manifest.files.map((f) => [f.key, f]));
    for (const { key } of await readFileReferences(client)) {
      if (!known.get(key)?.missing && !(await storage.headObject(key))) faults.push(`stored file ${key} is missing`);
    }
    return faults;
  }, { readOnly: true });
}

/** The application's own login must work, and must see no one's records without saying who it acts for. */
async function checkAppRole(appPool) {
  const faults = [];
  const { rows: [r] } = await appPool.query('SELECT rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname = current_user');
  if (r.unsafe) faults.push('the application role bypasses row security');
  for (const table of ['identity.users', 'tenancy.organisations', 'workforce.employee_records']) {
    const { rows: [{ n }] } = await appPool.query(`SELECT count(*)::int AS n FROM ${table}`);
    if (n !== 0) faults.push(`the application role can read ${n} rows of ${table} without a user`);
  }
  return faults;
}

/**
 * Accounts closed, and organisations deleted (ADR-0035), according to every
 * newer backup that can be read, and the previous database if it still answers.
 */
async function closedSince(config, backup, previousUrl) {
  const ids = new Set();
  const organisations = new Set();
  const newerBackups = [];
  for (const header of await listBackups(config)) {
    if (header.createdAt <= backup.header.createdAt) continue;
    try {
      const { manifest } = await openBackup(config, header.id);
      manifest.closedAccounts.forEach((id) => ids.add(id));
      (manifest.deletedOrganisations ?? []).forEach((id) => organisations.add(id));
      newerBackups.push(header.id);
    } catch { /* unreadable, so not listed as a source */ }
  }
  let previousDatabase = false;
  if (previousUrl) {
    const pool = ownerPool(config, previousUrl, 'restore');
    try {
      (await pool.query("SELECT id FROM identity.users WHERE status = 'closed'")).rows.forEach((r) => ids.add(r.id));
      (await pool.query("SELECT DISTINCT organisation_id AS id FROM audit.events WHERE action = 'organisation.deleted'")).rows.forEach((r) => organisations.add(r.id));
      previousDatabase = true;
    } catch { /* reported as not read */ } finally {
      await pool.end();
    }
  }
  return { ids: [...ids], organisations: [...organisations], newerBackups, previousDatabase };
}

/** Organisations deleted since the backup are deleted again, whole. */
async function deleteAgain(owner, ids) {
  const { rows } = await owner.query('SELECT id FROM tenancy.organisations WHERE id = ANY($1::uuid[]) ORDER BY id', [ids]);
  for (const { id } of rows) await withTransaction(owner, (client) => client.query('SELECT tenancy.delete_organisation($1)', [id]));
  return rows.map((r) => r.id);
}

async function closeAgain(owner, appPool, ids) {
  const { rows } = await owner.query("SELECT id FROM identity.users WHERE id = ANY($1::uuid[]) AND status <> 'closed' ORDER BY id", [ids]);
  const closed = [];
  const refused = [];
  for (const { id } of rows) {
    try {
      await withTransaction(appPool, async (client) => {
        await closeCurrentAccount(client, id);
        await recordAuditEvent(client, { action: 'identity.account_closed', actorUserId: id, targetType: 'user', targetId: id, details: { afterRestore: true } });
      }, { settings: { 'app.user_id': id } });
      closed.push(id);
    } catch (err) {
      refused.push({ id, reason: err.message });
    }
  }
  return { closed, refused };
}

/**
 * @param {{ databaseUrl: string, appDatabaseUrl: string, storagePath: string, previousUrl?: string }} target
 *   previousUrl: the database being replaced, read (never written) for accounts closed since the backup
 */
export async function restoreBackup(config, wanted, { databaseUrl, appDatabaseUrl, storagePath, previousUrl }) {
  const started = Date.now();
  const backup = await openBackup(config, wanted);
  const { manifest } = backup;
  const owner = ownerPool(config, databaseUrl, 'restore');
  let touched = false;
  const app = createPool({ connectionString: appDatabaseUrl, ssl: config.DATABASE_SSL, max: 2, applicationName: 'awardwise-restore' }, { error() {} });
  try {
    const { rows: [{ name }] } = await owner.query('SELECT current_database() AS name');
    if (decodeURIComponent(new URL(appDatabaseUrl).pathname.slice(1)) !== name) throw new Error('The owner and application URLs name different databases.');
    await requireEmpty(owner, storagePath);
    await verifyEncrypted(backup.at('database'), backup.options('database'));

    touched = true;
    await mkdir(storagePath, { recursive: true, mode: 0o700 });
    const storage = createFilesystemStorage(storagePath);
    const stored = manifest.files.filter((f) => f.name);
    for (const file of stored) await storage.putObject(file.key, await readBackedUpFile(backup, file));

    await withTransaction(owner, (client) => ensureRoles(client, manifest));
    await runTool('pg_restore', ['--no-owner', '--no-password', '--exit-on-error', '--single-transaction', `--dbname=${name}`], databaseUrl, {
      config,
      write: (stdin) => decryptStream(backup.at('database'), stdin, backup.options('database')),
    });
    await withTransaction(owner, async (client) => {
      await handOverFunctions(client, manifest.handovers);
      // These belong to the database itself, which the dump does not describe.
      const { rows: [d] } = await client.query('SELECT quote_ident(current_database()) AS name');
      await client.query(`REVOKE ALL ON DATABASE ${d.name} FROM PUBLIC`);
      for (const r of manifest.roles.filter((x) => x.login)) await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${d.name} TO ${identifier(r.name)}`);
    });

    const faults = [...(await checkCopy(owner, backup, storage)), ...(await checkAppRole(app))];
    if (faults.length) throw Object.assign(new Error(`The restored copy does not match the backup:\n  - ${faults.slice(0, 20).join('\n  - ')}`), { faults });

    const { applied } = await migrateUp(owner);
    // Sign-ins and email links ended since the backup must not work again.
    const { rowCount: sessionsEnded } = await owner.query('DELETE FROM identity.sessions');
    await owner.query('UPDATE identity.email_tokens SET revoked_at = now() WHERE used_at IS NULL AND revoked_at IS NULL');
    const { ids, organisations, ...sources } = await closedSince(config, backup, previousUrl);
    const organisationsDeleted = await deleteAgain(owner, organisations);
    const closures = { ...(await closeAgain(owner, app, ids)), organisationsDeleted, ...sources };
    return {
      id: backup.header.id,
      createdAt: manifest.createdAt,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      tables: Object.keys(manifest.tables).length,
      rows: Object.values(manifest.tables).reduce((n, t) => n + t.rows, 0),
      rules: Object.keys(manifest.rules).length,
      files: stored.length,
      filesMissing: manifest.files.filter((f) => f.missing === 'missing').map((f) => f.key),
      filesDamaged: manifest.files.filter((f) => f.damaged).map((f) => f.key),
      migrationsApplied: applied,
      sessionsEnded,
      closures,
    };
  } catch (err) {
    if (touched) err.message += '\nThe restore is unfinished. Do not use this copy; start again with a new database and folder.';
    throw err;
  } finally {
    await Promise.all([owner.end(), app.end()]);
  }
}

/** Restore into a database and folder made for the purpose, check, and remove both. Records the outcome. */
export async function drill(config, wanted = 'latest') {
  const name = `awardwise_drill_${randomBytes(4).toString('hex')}`;
  const at = new Date().toISOString();
  const admin = ownerPool(config, config.MIGRATION_DATABASE_URL, 'drill');
  const storagePath = await mkdtemp(path.join(tmpdir(), 'awardwise-drill-'));
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`).catch((err) => {
      if (err.code !== '42501') throw err;
      throw new Error('The schema owner may not create databases. Allow it (ALTER ROLE ... CREATEDB), or rehearse with "restore" into a database made for it.');
    });
    created = true;
    const result = await restoreBackup(config, wanted, {
      databaseUrl: withDatabase(config.MIGRATION_DATABASE_URL, name),
      appDatabaseUrl: withDatabase(config.DATABASE_URL, name),
      storagePath,
      previousUrl: config.MIGRATION_DATABASE_URL,
    });
    await recordDrill(config, { at, ok: true, backup: result.id, seconds: result.seconds });
    return result;
  } catch (err) {
    await recordDrill(config, { at, ok: false, backup: wanted, error: err.message.slice(0, 500) }).catch(() => {});
    throw err;
  } finally {
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
    await rm(storagePath, { recursive: true, force: true });
  }
}
