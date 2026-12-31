# Backups and restores

Decisions and reasons: [ADR-0030](../decisions/0030-backups.md).

## What a backup holds
Everything in the database, and every stored file it refers to (source documents and evidence), as of one moment. Each backup is a folder under `BACKUP_PATH`, encrypted except for a small `backup.json` with its time, size and key id.

It does **not** hold:
* settings and secrets (`.env`, the database passwords, the encryption key itself);
* login roles and their passwords, which belong to the server;
* emails written to `var/mail` in development.

## Setting up
1. Make a key: `npm run backup -- key`. Set it as `BACKUP_ENCRYPTION_KEY`.
2. **Keep a copy of the key somewhere else**, such as a password manager. Without it the backups cannot be read by anyone. Keep `MFA_ENCRYPTION_KEY` the same way: a restored database needs it, or nobody can sign in with an authenticator app (ADR-0032). Keep `DATA_ENCRYPTION_KEY` the same way, and any previous one as long as backups made with it: without it the payroll uploads and evidence files in a backup cannot be read (ADR-0034). Evidence files are backed up as they are stored, encrypted, and checked against the hash of what is stored, so making and checking a backup needs only the backup key.
3. Set `BACKUP_PATH` to a place that survives losing the machine: a mounted network or cloud volume, or a folder that another tool copies away. AwardWise does not copy backups off the machine itself.
4. Make sure `pg_dump` and `pg_restore` **version 16** can be found: on the PATH, in `PG_TOOLS_PATH`, or in a running container named by `PG_TOOLS_CONTAINER`.
5. Run `npm run backup -- create` once a day from a scheduler, with `MIGRATION_DATABASE_URL` set (a dump needs the schema owner).
6. Run `npm run backup -- status` from monitoring. It exits with 1 when the newest backup is older than `BACKUP_MAX_AGE_HOURS`, stored files were missing, or the last drill failed. It needs neither the key nor the database.

With the containers, use `docker compose run --rm --build backup` followed by the command (`create` if left out). Backups go to the `backups` volume, which is on the same machine: change it to a mount elsewhere for anything that matters.

## Commands

| Command | What it does |
|---|---|
| `npm run backup -- create` | Makes a backup, then deletes those older than `BACKUP_RETENTION_DAYS` (30). The newest is always kept. Exits with 2 if a stored file was missing or damaged; the backup is still made |
| `npm run backup -- list` | Lists backups, newest first |
| `npm run backup -- status` | Says whether backups are recent and whole |
| `npm run backup -- verify [id]` | Decrypts a backup and checks every file |
| `npm run backup -- drill [id]` | Restores into a temporary database, checks it, removes it |
| `npm run backup -- restore <id>` | Restores into a new database and folder |

What you can lose is whatever was entered since the last backup: up to a day with a daily one. If that is too much, use your database provider's point-in-time recovery as well.

## Restore drill
Run `npm run backup -- drill` every month, and after upgrading PostgreSQL. It needs a schema owner that may create databases. Results are kept in `drills.jsonl` next to the backups.

A drill proves that the backup decrypts, restores and matches the original: every table's rows, and every policy, trigger, constraint, function and privilege. It does not prove that you can find the key or rebuild the server. Once a year, rehearse the steps below on another machine with the key taken from its safe copy.

**First drill, 2026-12-17** (development data): 4,354 rows in 62 tables, 2,002 rules and privileges and 33 stored files, restored and checked in 2.3 seconds. The same backup was then restored onto an empty PostgreSQL server with a differently named owner that was not a superuser, and the API started on the copy.

## Restoring for real
1. **Stop the API and the worker**, so that nothing more is written. Do not delete the old database or storage, however broken.
2. On a new server, create the roles as in [Provisioning](database.md#provisioning-a-new-environment-managed-postgresql). Then create an empty database owned by the schema owner.
3. Choose a backup: `npm run backup -- list`.
4. Restore. Leave `MIGRATION_DATABASE_URL` pointing at the **old** database if it still answers. It is only read, to find accounts closed since the backup.

   ```sh
   RESTORE_DATABASE_URL=postgres://awardwise_owner:…@host/awardwise_restored \
   RESTORE_APP_DATABASE_URL=postgres://awardwise_app:…@host/awardwise_restored \
   RESTORE_STORAGE_PATH=/data/storage-restored \
   npm run backup -- restore <id>
   ```

5. Read what it prints. If it stops with an error, do not use the copy: start again with a new database and folder.

The restore then signs everyone out, cancels unused email links, closes again any account known to have been closed since, and deletes again any organisation known to have been deleted since (ADR-0035). Deal with these yourself:
* **"Still open, close by hand":** the person closed their account after the backup, but in the restored data something prevents it, such as being an organisation's only owner. Resolve that, then close it for them.
* **"The previous database could not be read":** accounts closed, and organisations deleted, after the newest backup are back. Ask anyone who reports this to close theirs again; for an organisation, an operator can run `SELECT tenancy.delete_organisation('<id>')` as the schema owner.
* **Organisations closed but not yet deleted** after the backup are open again in the copy. Their owners close them again; the 30 days start again.

## Switching over
1. Point `DATABASE_URL`, `MIGRATION_DATABASE_URL` and `STORAGE_PATH` at the restored copy.
2. Start the API and check `/health/ready`. Sign in and look at a record you know.
3. Start the worker. Emails that were waiting when the backup was made are sent now, perhaps a second time.
4. Tell people what period was lost. Invitations, corrections, shared evidence that was withdrawn and people who left an employer since the backup are as they were at the backup.
5. Make a new backup. Keep the old database until you are sure, then delete it.

## Changing the key
Set a new key and make a backup. Older backups still need the old key (`list` shows each one's key id), so keep it until they have been deleted.
