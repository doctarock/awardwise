/**
 * Backups and restores (ADR-0030, docs/operations/backups.md).
 *
 *   npm run backup -- key             print a new encryption key
 *   npm run backup -- create          back up now, then delete backups past retention
 *   npm run backup -- list            list backups
 *   npm run backup -- status          exit 1 if the newest backup is too old or incomplete (for monitoring)
 *   npm run backup -- verify [id]     decrypt and check a backup (default: the newest)
 *   npm run backup -- drill [id]      restore into a temporary database, check it, remove it
 *   npm run backup -- restore <id>    restore into RESTORE_DATABASE_URL and RESTORE_STORAGE_PATH, both empty
 *
 * Uses the schema owner's credentials, so it is run by an operator or a
 * scheduler, never by the API or the worker.
 */
import { backupStatus, createBackup, listBackups, pruneBackups, verifyBackup } from '#backup/backup.js';
import { generateKey } from '#backup/crypto.js';
import { drill, restoreBackup } from '#backup/restore.js';
import { ConfigError, loadConfig } from '#platform/config.js';

const REQUIRES = {
  key: [],
  list: [],
  status: [],
  verify: ['BACKUP_ENCRYPTION_KEY'],
  create: ['MIGRATION_DATABASE_URL', 'BACKUP_ENCRYPTION_KEY'],
  drill: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'BACKUP_ENCRYPTION_KEY'],
  restore: ['BACKUP_ENCRYPTION_KEY', 'RESTORE_DATABASE_URL', 'RESTORE_APP_DATABASE_URL', 'RESTORE_STORAGE_PATH'],
};
const say = (line) => process.stdout.write(`${line}\n`);
const complain = (line) => process.stderr.write(`${line}\n`);
const [command, id, ...rest] = process.argv.slice(2);
const takesId = ['verify', 'drill', 'restore'].includes(command);
if (!Object.hasOwn(REQUIRES, command ?? '') || rest.length || (id && !takesId) || (command === 'restore' && !id)) {
  complain('Usage: npm run backup -- key | create | list | status | verify [id] | drill [id] | restore <id|latest>');
  process.exit(64);
}

const size = (bytes) => (bytes < 1_048_576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

function report(r) {
  say(`Restored ${r.id} (taken ${r.createdAt}) in ${r.seconds} s.`);
  say(`Matches the backup: ${r.rows} rows in ${r.tables} tables, ${r.rules} rules and privileges, ${r.files} stored files.`);
  for (const key of r.filesMissing) say(`Already missing when the backup was made: ${key}`);
  for (const key of r.filesDamaged) say(`Already damaged when the backup was made: ${key}`);
  if (r.migrationsApplied.length) say(`Migrations applied since: ${r.migrationsApplied.join(', ')}`);
  say(`Sessions ended: ${r.sessionsEnded}. Everyone signs in again.`);
  const c = r.closures;
  say(`Accounts closed since the backup, now closed again: ${c.closed.length}.`);
  say(`Organisations deleted since the backup, now deleted again: ${c.organisationsDeleted.length}.`);
  if (!c.previousDatabase) say(`The previous database could not be read, so accounts closed and organisations deleted after backup ${c.newerBackups[0] ?? r.id} are not known.`);
  for (const x of c.refused) say(`Still open, close by hand: ${x.id} (${x.reason})`);
}

async function run(config) {
  switch (command) {
    case 'key':
      say(generateKey());
      complain('Set this as BACKUP_ENCRYPTION_KEY and keep a copy away from this machine. Without it the backups cannot be read.');
      return;
    case 'create': {
      const { header, problems } = await createBackup(config);
      say(`Backup ${header.id}: database ${size(header.databaseBytes)}, ${header.files} stored files, ${header.seconds} s.`);
      for (const p of problems) complain(`Problem: ${p}`);
      if (problems.length) process.exitCode = 2;
      for (const name of await pruneBackups(config)) say(`Deleted ${name} (kept for ${config.BACKUP_RETENTION_DAYS} days).`);
      return;
    }
    case 'list': {
      const all = await listBackups(config);
      for (const b of all) say(`${b.id}  schema ${b.schemaVersion}  database ${size(b.databaseBytes)}  files ${b.files}  key ${b.keyId}${b.problems ? `  ${b.problems} PROBLEM(S)` : ''}`);
      if (!all.length) say('There are no backups.');
      return;
    }
    case 'status': {
      const s = await backupStatus(config);
      if (s.latest) say(`Newest backup: ${s.latest.id}, ${s.ageHours.toFixed(1)} hours old.`);
      say(s.lastDrill ? `Last restore drill: ${s.lastDrill.at}, ${s.lastDrill.ok ? `passed in ${s.lastDrill.seconds} s` : 'FAILED'}.` : 'No restore drill has been run.');
      for (const f of s.faults) complain(f);
      if (!s.ok) process.exitCode = 1;
      return;
    }
    case 'verify': {
      const b = await verifyBackup(config, id);
      say(`Backup ${b.id} decrypts and is whole: the database and ${b.files} stored files.`);
      return;
    }
    case 'drill':
      report(await drill(config, id));
      say('Drill passed. The temporary copy has been removed.');
      return;
    case 'restore':
      report(await restoreBackup(config, id, {
        databaseUrl: config.RESTORE_DATABASE_URL,
        appDatabaseUrl: config.RESTORE_APP_DATABASE_URL,
        storagePath: config.RESTORE_STORAGE_PATH,
        previousUrl: config.MIGRATION_DATABASE_URL,
      }));
      say('Nothing uses the restored copy yet. Next: docs/operations/backups.md, "Switching over".');
  }
}

try {
  await run(command === 'key' ? null : loadConfig(process.env, { require: REQUIRES[command], optional: ['DATABASE_URL'] }));
} catch (err) {
  complain(err.message);
  process.exitCode = err instanceof ConfigError ? 78 : 1;
}
