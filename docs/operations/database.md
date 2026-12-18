# Database operations

## Roles

| Role | Login | Purpose | Key attributes |
|---|---|---|---|
| schema owner (e.g. `awardwise_owner`) | yes (migrations only) | Owns all schemas/tables; runs migrations | In production: **not** a superuser. Owns the database; has CREATEROLE (see below) |
| `awardwise_app` | yes | API and worker connections | NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE, owns nothing; privileges granted per table by migrations |
| `awardwise_worker` *(planned)* | yes | Worker connections with job-scoped RLS policies, added with the first tenant-data job | NOSUPERUSER, NOBYPASSRLS |

RLS context and bootstrap functions are SECURITY DEFINER functions owned by the schema owner (ADR-0007), so no BYPASSRLS role is needed.

Migration `0001_foundation` aborts if `awardwise_app` is missing, is a superuser or has BYPASSRLS.

## Provisioning a new environment (managed PostgreSQL)

Run once as an administrative user (adjust names and use secrets from your secret manager):

```sql
CREATE ROLE awardwise_owner LOGIN PASSWORD '…' NOSUPERUSER CREATEROLE;
CREATE ROLE awardwise_app   LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
CREATE DATABASE awardwise OWNER awardwise_owner;
\c awardwise
REVOKE ALL ON DATABASE awardwise FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE awardwise TO awardwise_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

Then set `MIGRATION_DATABASE_URL` (owner) for the migrate job and `DATABASE_URL` (app) for the api and worker, with `DATABASE_SSL=verify-full`.

The owner needs CREATEROLE because migrations create the NOLOGIN helper roles (`awardwise_ingest`, `awardwise_autopublish` and others) and grant some of them to `awardwise_app`. In PostgreSQL 16 it covers only roles the owner created itself. To go without it, create those roles first and grant each to the owner `WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`. To let the owner run restore drills, also give it CREATEDB.

This setup is tested: `tests/integration/backup.test.js` installs AwardWise as such an owner and compares every rule and privilege with a superuser's install. Before 2026-12-17 it did not work: migrations stopped at 0004 or 0006, and the two publishing functions could have been left open to every role. Migration `0021` and the runner fix both.

In development, `docker/postgres/init/01-roles.sh` does the equivalent automatically, using the container superuser as the owner.

## Migrations
* `npm run migrate` / `node scripts/migrate.js up`: apply pending migrations (advisory-locked, so running it concurrently is safe).
* `npm run migrate:status`: list applied and pending migrations.
* Deploy order: run migrations **before** starting new api/worker versions. `/health/ready` returns 503 until the schema reaches the version the build expects.
* Migrations must stay backwards-compatible with the previous app version during rolling deploys (expand → migrate data → contract over separate releases).

## Backups and recovery
See [Backups and restores](backups.md).
