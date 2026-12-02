# ADR-0003: Tenant isolation with RLS, an unprivileged app role and composite FKs

**Status:** Accepted (designed in Milestone 001; implemented in Milestone 002). The FORCE RLS and `awardwise_context` role details are superseded by [ADR-0007](0007-rls-enabled-with-definer-allowlist.md).

## Context
Organisations must be isolated at the database level, and isolation must not rely solely on application filtering. Employees have one global identity spanning employers.

## Decision
* Shared schema with `organisation_id` on every tenant table. Schema-per-tenant and database-per-tenant were rejected: they complicate migrations, global knowledgebase reads, and employee identities that span employers.
* The application connects as `awardwise_app`: NOSUPERUSER, NOBYPASSRLS, owns no objects, no DDL. Migration 0001 refuses to run otherwise.
* RLS is enabled and forced on tenant tables. Policies call `app.current_organisation_id()`, which returns the organisation from transaction-local settings only if the current user holds an active membership in it. The function is owned by a NOLOGIN `awardwise_context` role to avoid policy recursion.
* Composite foreign keys `(organisation_id, id)` prevent cross-tenant references.
* A separate worker role has job-scoped policies. There is no blanket admin bypass.

Full detail: [docs/security/tenant-isolation.md](../security/tenant-isolation.md).

## Consequences
* Every tenant query runs inside `withTransaction(..., { settings })`. Queries without context return nothing (fail closed), which surfaces mistakes quickly.
* A catalogue-driven security test suite will check every tenant table, so a new table can't silently miss RLS.
* Policy functions add small per-statement overhead (evaluated once via InitPlan).
