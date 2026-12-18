# ADR-0030: Backups and restores

**Status:** Accepted (part of Milestone 015, 2026-12-17). Migration `0021_publishing_function_privileges`. Completes the retention question left open by ADR-0029.

## Context
Nothing protected AwardWise's data. A database dump alone is not enough: evidence and source documents are files outside the database, the rules that keep employers' data apart must survive a restore, and a restore must not bring back people who closed their account.

## Decision
**One command makes a backup of the database and the files it refers to, as of one moment** (`scripts/backup.js`). `pg_dump` shares a transaction's snapshot with a description of the database: rows and a digest per table, and every policy, trigger, constraint, index, function, owner and privilege. Files are copied afterwards; they never change once written, so only a deletion can come between, and that is recognised.

**An operator or scheduler runs it, not the worker.** A dump needs the schema owner's credentials, which the API and worker never hold (ADR-0003).

**Everything is encrypted** (AES-256-GCM, a key per backup derived from `BACKUP_ENCRYPTION_KEY`), and each file is bound to its backup and name. Only the time, size, schema version, number of problems and key id are readable without the key, so monitoring does not need it. A lost key means lost backups.

**Backups are deleted after 30 days** (`BACKUP_RETENTION_DAYS`). The newest is always kept, even past that, because an old backup is better than none. The page for closing an account states the period.

**A missing or damaged stored file does not stop a backup.** It is reported, counted and shown by `status`, since the rest is still worth saving.

**A restore only goes into an empty database and an empty folder.** It never overwrites, and nothing uses the copy until the operator switches to it. It passes only if the copy matches the description exactly and the application's role sees no one's records without a user.

**The copy is then made safe to open:**
* migrations are brought up to the version of the code;
* everyone is signed out and unused email links are cancelled, because some were ended after the backup;
* accounts closed since the backup are closed again. They are known from newer backups and from the old database if it can still be read. Any that cannot be closed are listed for the operator.

**A drill is a restore into a temporary database**, with the same code and checks, so rehearsing exercises the real path.

## Found on the way
The documented production setup, a schema owner that is not a superuser, had never been tried and could not install AwardWise: creating helper roles and handing functions to `awardwise_autopublish` were refused. With those solved, PostgreSQL only warned that it could not set the privileges on the two publishing functions, which would have let any role publish award data and stopped the worker from doing so. The migration runner now allows the handover inside the migration's transaction, `0021` sets the privileges and fails if they are wrong, and a test compares such an install with a superuser's, rule by rule.

## Consequences
* A new table is included without changes. A table that refers to stored files must name the columns `storage_key` and `sha256`.
* Every backup is complete on its own. There are no incremental backups, so time and space grow with the stored files.
* Reading every row for its digest costs about as much again as the dump.
* Up to a day of work can be lost with a daily backup. Point-in-time recovery is left to the database provider.
* Accounts closed between the newest backup and a failure that destroys the database are open again after a restore, and nothing can list them.
* Tools must be PostgreSQL 16, like the server.
* **Not built:** copying backups off the machine; scheduling; deciding who holds the key.
