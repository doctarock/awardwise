# Tenant isolation

Status: **implemented** in Milestone 002 (`database/migrations/0002_identity_tenancy.sql`)
and verified by `tests/security/` (catalogue-driven, mutation-tested).
Decisions: [ADR-0003](../decisions/0003-rls-tenant-isolation.md), [ADR-0007](../decisions/0007-rls-enabled-with-definer-allowlist.md).

## Threat model

| Threat | Defence | Verified by |
|---|---|---|
| A query forgets `WHERE organisation_id = …` | RLS policies on every tenant table | `a member sees their own tenant and never the other tenant` |
| A client supplies another organisation's ID | API checks membership and returns 404; the database context function re-checks membership | `claiming an organisation you are not a member of yields nothing`; API cross-tenant tests |
| A child row references another tenant's parent | Composite foreign keys `(organisation_id, …)` | `composite foreign keys reject cross-tenant references even for the owner role` |
| A pooled connection carries the previous request's context | Context is set with `set_config(…, true)` and is transaction-local | `transaction-local settings … cleared after the transaction` |
| An employer reads an employee's other jobs or personal data | Global identity is separate from tenant tables; user rows are visible only to fellow members of the organisation in context | `users see themselves and fellow members …` |
| Credential theft from the database | Password and session-token hashes are not readable by the app role (column privileges) | `password hashes and session token hashes are unreadable …` |
| Audit tampering | No UPDATE/DELETE on audit tables; row history written only by trigger | `audit records are append-only …` |
| Over-privileged application | `awardwise_app` is NOSUPERUSER, NOBYPASSRLS, owns nothing, no DDL, no DELETE | database and catalogue tests |
| A restored backup loses a protection, or is read by someone else | Every policy, trigger, constraint, function, owner and privilege is compared with the original before a restore passes; backups are encrypted (ADR-0030) | `tests/integration/backup.test.js` |
| A new table or bypass slips in unreviewed | Catalogue tests: RLS on every domain table, a tenant policy on every tenant table, a pinned SECURITY DEFINER allow-list, no PUBLIC grants | `catalogue invariants` suite |

RLS doesn't defend against arbitrary SQL executed as `awardwise_app` (e.g. SQL
injection). Parameterised queries are used throughout, and identifiers in
dynamic SQL come only from fixed allow-lists.

## Kinds of data

1. **Global identity** (`identity.*`): a person's account, independent of any employer.
2. **Tenant data** (`tenancy.*`, `workforce.*`, `audit.*`): every row has `organisation_id`.
3. **Global reference data** (catalogues; later the legal knowledgebase): read-only to the app.

## Request context

For every authenticated request the API (`apps/api/src/routing.js`):

1. Resolves the session cookie via `identity.resolve_session()`.
2. For unsafe methods, checks `x-csrf-token` and the `Origin` header.
3. Opens a transaction with transaction-local settings:
   `app.user_id`, `app.request_id`, and for organisation routes `app.organisation_id`.
4. For organisation routes, loads the caller's membership. If it's missing or inactive the response is **404**; if the role lacks the route's declared permission, **403**.
5. Runs the handler with `ctx.db` (the transaction), commits, then responds.

## Database mechanism

```sql
-- Returns the organisation in context ONLY if the user is an active member and
-- the organisation is not closed; otherwise NULL, so policies match nothing.
app.current_organisation_id()   -- SECURITY DEFINER, owner-owned, search_path pinned

CREATE POLICY tenant_isolation ON <tenant table> TO awardwise_app
  USING      (organisation_id = (SELECT app.current_organisation_id()))
  WITH CHECK (organisation_id = (SELECT app.current_organisation_id()));
```

`(SELECT fn())` is evaluated once per statement. RLS is enabled but not
forced. The app role owns nothing, so policies always apply to it. The schema
owner (migrations only) bypasses RLS, and so do the allow-listed SECURITY
DEFINER functions it owns:

| Function | Why it must cross RLS |
|---|---|
| `app.current_organisation_id()` | Reads memberships to verify the context |
| `identity.get_login_candidate(email)` | Login happens before any user context exists |
| `identity.resolve_session(hash, idle)` | Session resolution happens before any user context exists |
| `identity.current_password_hash()` | Password change; the app role cannot read hashes |
| `identity.find_user_id_by_email(email)` | Adding members; works only inside an organisation context |
| `tenancy.create_organisation(...)` | Creates the organisation and its first owner atomically |
| `identity.verify_email(token_hash)` | Redeems an emailed verification link, which may be opened without a session (ADR-0013). Live, single-use, purpose-checked, and only while the account still has the address it was sent to |
| `identity.reset_password(token_hash, scrypt_hash)` | Redeems a password-reset link (ADR-0013). Live, single-use, purpose-checked; revokes every session and every other reset link |
| `workforce.accept_invitation(token_hash)` | The invited person is not a member, so cannot see the invitation (ADR-0014). Live, single-use; creates a *claimed* link for the signed-in account only, which grants nothing until another member verifies it |
| `identity.account_closure_organisations()` | Outside an organisation context a person sees only their own membership, not whether another owner exists (ADR-0029). Answers only for the caller's own organisations: leave, close or needs another owner |
| `identity.account_name_is_kept()` | Whether the caller's name stays on what they did; one rule for the preview and for closing (ADR-0029). Returns only yes or no |
| `identity.close_account()` | Erases the caller's own personal rows, which the application role may not delete (ADR-0029). Takes no argument, so it cannot name anyone else; refuses staff, an only owner with people or records, and links not yet ended |
| `kb.auto_publish(extraction, allow_synthetic)` | Co-signed automatic publication (ADR-0012). Owned by the NOLOGIN role `awardwise_autopublish`, which no role can assume; executable only by the ingest role; re-verifies every condition in SQL |
| `audit.capture_row_change()` | Trigger writing tamper-proof row history |

### Per-table policies

| Table | Read | Write |
|---|---|---|
| `identity.users` | self; fellow members of the organisation in context | insert/update self only; `password_hash` write-only |
| `identity.sessions` | own sessions (no token hashes) | insert own; revoke own |
| `tenancy.organisations` | organisations where you're an active member | update in context (`organisation.manage` at the API); create via function |
| `tenancy.memberships` | own memberships (any org); all memberships of the org in context | insert/update in context |
| `tenancy.workplaces`, `workforce.employee_records`, `workforce.employments` | org in context | insert/update in context; no delete |
| `audit.events` | org in context; own identity events | insert for org in context or identity-level; never update/delete |
| `audit.row_changes` | org in context | trigger only |

Exempt from RLS (reviewed in the test): `identity.auth_throttle` (hashed
counters), `tenancy.roles`, `tenancy.permissions`, `tenancy.role_permissions`
(read-only catalogue).

### Composite foreign keys

Tenant tables have `UNIQUE (organisation_id, id)`, and child tables reference
parents with both columns, e.g. `FOREIGN KEY (organisation_id, workplace_id)
REFERENCES tenancy.workplaces (organisation_id, id)`. A test checks that every
FK between tenant tables includes `organisation_id`.

## Roles and permissions

Roles are a global catalogue (`tenancy.roles`, `tenancy.role_permissions`):

| Permission | owner | admin | hr_manager | payroll_officer | auditor |
|---|:-:|:-:|:-:|:-:|:-:|
| organisation.read | ✓ | ✓ | ✓ | ✓ | ✓ |
| organisation.manage | ✓ | ✓ | | | |
| members.read | ✓ | ✓ | ✓ | | ✓ |
| members.manage | ✓ | ✓ | | | |
| workplaces.read | ✓ | ✓ | ✓ | ✓ | ✓ |
| workplaces.manage | ✓ | ✓ | ✓ | | |
| employees.read | ✓ | ✓ | ✓ | ✓ | ✓ |
| employees.manage | ✓ | ✓ | ✓ | | |
| audit.read | ✓ | ✓ | | | ✓ |

Extra rules in code: only owners can grant the owner role or change an owner's
membership, and the last active owner can't be demoted or removed (checked
under a row lock).

Every route declares `auth` and, for organisation routes, a permission. The
app refuses to start otherwise. `tests/security/route-catalogue.test.js`
pins the list of public routes and checks that every authenticated route
rejects anonymous requests.

## Audit and history

* `audit.events`: logins (success and failure), logouts, session revocation, password changes, organisation, member, workplace, employee and employment changes, and **employee record views** (access history).
* `audit.row_changes`: trigger-captured before/after values, changed fields, actor and request ID for every insert and update on tenant tables. Earlier values are never lost.

## Global knowledgebase and staff access (Milestone 003)

The `kb` schema is global reference data, not tenant data. It still has RLS on every table:

* **Reads:** any signed-in user sees published material (published, superseded, or withdrawn after publication) and the source documents behind it. Drafts and unpublished material are visible only to AwardWise staff.
* **Writes:** staff only (`identity.platform_admins`; roles `kb_editor`, `kb_publisher`, `platform_admin`). Staff roles can't be granted through the API; an operator grants them with `scripts/platform-admin.js`, using owner credentials, and the change is audited.
* **Staff have no tenant access.** A platform role grants nothing in `tenancy`, `workforce` or organisation audit data. Platform admins can read platform-level (non-organisation) audit events.
* **Integrity is enforced in the database,** not only in the API: immutability of published content, the publisher role and four eyes for publication, no overlapping versions, and append-only source documents. See ADR-0009 and `tests/security/knowledgebase.test.js`.
* The admin API returns **404** to non-staff, so its existence isn't revealed.

## Ingestion system actor (Milestone 004)

The worker retrieves source documents as the NOLOGIN role `awardwise_ingest` (ADR-0010):

* `awardwise_app` may `SET LOCAL ROLE awardwise_ingest` but does **not** inherit its privileges (`INHERIT FALSE`). Only the ingestion runner switches role, and a test scans the source tree to enforce this.
* **No tenant access.** The role has no privileges on `tenancy`, `workforce`, `identity` or `audit`, nor on knowledgebase content (instruments, versions, clauses, pay components).
* **Narrow writes.** It may insert preserved documents only for sources that have a feed, only as retrievals (`http`/`api`), never attributed to a user. It writes the ingestion log and the change queue, and updates only feed state columns.
* **Pinned privileges.** Its table privileges are pinned by `tests/security/ingest.test.js`, and the `ingest` schema is covered by the catalogue invariants: RLS on every table and no PUBLIC grants.
* **Staff-only visibility.** Ingestion records are visible only to staff. Ordinary users and tenant members see nothing.
* **Extraction (Milestone 005, ADR-0011).** The role also reads instruments and, through RLS, only *published* versions and their content (never drafts), plus documents with a requested extraction. It records extraction results once; only staff with a user context release, reject or propose them (trigger `ingest.guard_extraction`, column privileges pinned by `tests/security/ingest.test.js`). Nothing is published without the four-eyes workflow, or, for rate-only increases from a feed, without a policy co-signed by two different publishers (ADR-0012). The database checks that path independently of application code, and `tests/security/publication-policy.test.js` tries forged results against it.

## Not yet implemented (planned)

* Employee self-access to their own employment records via verified employment links (Milestone 007). Policies will be SELECT-only and keyed on `workforce.employment_links.status = 'verified'`.
* Worker role with job-scoped policies (when the first tenant-data job is added; jobs currently touch only `platform.*`).
* Workplace-scoped memberships for managers (Milestone 011).
* Time-limited, audited support access for AwardWise staff (Milestone 015).

## Notifications (ADR-0013)

Notifications are personal, not tenant data: `notify.notifications` rows belong to
one user, who can read them and mark them read or unread, nothing more. They are
created in the worker by the NOLOGIN role `awardwise_notify`. The app role may
assume it with `SET LOCAL ROLE` but never inherits it, and its privileges are
pinned by `tests/security/notify.test.js`:

* It reads account emails and names, staff roles, and the instrument titles,
  published version labels and extraction/change state that appear in messages.
* It cannot read passwords, token hashes, sessions, tenant workforce records,
  audit data, or knowledgebase content.

The email delivery log stores no bodies or tokens, and only platform
administrators can read it. Single-use links are minted at send time and stored
only as SHA-256 hashes.

## Employees and their employers (ADR-0014)

A person who is not a member of an organisation can see some of its rows only
through an employment link, enforced by RLS:

| Link status | The person sees |
|---|---|
| claimed (invitation accepted) | the link and the employer's name. Nothing else |
| verified (by another member) | also their own employee record and employments, read-only |
| rejected, withdrawn, ended | the link and the employer's name, for their history |

* Members see the name and email of accounts that claimed their records, to decide claims.
* Personal records (`personal` schema) belong to the person. An employer sees an evidence item, and its qualification, only while it is shared, the link is verified and the item is not archived.
* Nobody verifies their own claim or resolves their own change request: guard triggers refuse it, and CHECK constraints refuse it even for the schema owner.
* `tests/security/employment.test.js` covers these rules, and the catalogue suite covers the new tenant tables (`workforce.invitations`, `workforce.employment_links`, `workforce.change_requests`, `personal.evidence_shares`).
