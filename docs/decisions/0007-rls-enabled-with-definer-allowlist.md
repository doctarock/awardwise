# ADR-0007: RLS enabled (not forced), with a reviewed SECURITY DEFINER allow-list

**Status:** Accepted (Milestone 002). Supersedes the parts of ADR-0003 that called for `FORCE ROW LEVEL SECURITY` and a separate `awardwise_context` role.

## Context
ADR-0003 planned to force RLS on every table and to own the context functions with a NOLOGIN `awardwise_context` role holding BYPASSRLS. Implementation showed two problems:

1. In PostgreSQL 16 only a superuser can create a role with BYPASSRLS. Every environment would need a superuser-run provisioning step outside migrations.
2. Some operations must legitimately cross RLS before a context exists: looking up a login candidate by email, resolving a session token, creating an organisation together with its first owner membership, and writing row history. With FORCE, owner-owned functions are blocked as well, so each would need its own special role.

## Decision
* RLS is **enabled** on every table in `identity`, `tenancy`, `workforce` and `audit`, except a reviewed list of non-sensitive catalogue/counter tables.
* RLS is **not forced**. The application role `awardwise_app` owns no tables, so RLS always applies to it. The only principal that bypasses RLS is the schema owner, which is used solely by migrations.
* The only runtime bypass is a fixed allow-list of `SECURITY DEFINER` functions owned by the schema owner. Each one pins `search_path`, has EXECUTE revoked from PUBLIC, and does one narrow job:
  `app.current_organisation_id`, `identity.get_login_candidate`, `identity.current_password_hash`, `identity.resolve_session`, `identity.find_user_id_by_email`, `tenancy.create_organisation`, `audit.capture_row_change`.
* `tests/security/tenant-isolation.test.js` fails if the definer list changes, a function lacks a pinned `search_path`, a domain table lacks RLS, or anything is granted to PUBLIC.
* Column privileges add defence in depth: the app role cannot SELECT `identity.users.password_hash` or `identity.sessions.token_hash`.

## Consequences
* No superuser-only provisioning beyond creating the two login roles.
* Maintenance scripts run as the schema owner are **not** confined by RLS. They must be reviewed like migrations, and production access to the owner credentials is restricted.
* New bypass needs are visible in code review, because they require editing the allow-list in the security test.
