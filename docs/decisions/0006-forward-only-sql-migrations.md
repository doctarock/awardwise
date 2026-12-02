# ADR-0006: Forward-only, checksummed SQL migrations with a home-grown runner

**Status:** Accepted (Milestone 001)

## Context
The schema relies on PostgreSQL features (RLS policies, exclusion constraints, SECURITY DEFINER functions, grants) that ORMs and generic migration DSLs model poorly. Migration history must be auditable.

## Decision
* Plain SQL files `database/migrations/NNNN_name.sql`, applied in order, each in its own transaction, recorded with a SHA-256 checksum (line endings normalised).
* Applied migrations are immutable. A checksum mismatch, a missing file or an out-of-order pending migration stops the runner.
* A PostgreSQL advisory lock serialises concurrent runners.
* No down migrations. Fixes go in new migrations; recovery from a bad deploy is a corrective migration or a restore from backup.
* Migrations run as the schema owner via `MIGRATION_DATABASE_URL`. The application never holds DDL rights.

## Consequences
* A small runner we own, with unit and integration tests (drift detection, rollback on failure, concurrency).
* Statements that cannot run inside a transaction (e.g. `CREATE INDEX CONCURRENTLY`) are not supported yet. If needed, a `-- awardwise:no-transaction` directive will be added under a new ADR.
