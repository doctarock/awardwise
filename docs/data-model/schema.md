# Data model and proposed schema

Status: **implemented**: `platform.*` (Milestone 001); `identity.users`, `identity.sessions`,
`identity.auth_throttle`, `tenancy.*`, `workforce.employee_records`, `workforce.employments`,
`audit.events`, `audit.row_changes` (Milestone 002, see `0002_identity_tenancy.sql`);
`kb.*` and `identity.platform_admins` (Milestone 003, see `0003_knowledgebase.sql` and ADR-0009);
`ingest.feeds`, `ingest.runs`, `ingest.retrievals`, `ingest.changes` (Milestone 004, see
`0004_ingestion.sql` and ADR-0010).
Everything else is a **proposal**, refined as each milestone is implemented. Proposals
here are not commitments about legal content: no legal data exists yet.

## Conventions

| Topic | Convention |
|---|---|
| Schemas | One PostgreSQL schema per domain: `platform`, `app` (RLS helper functions), `identity`, `personal`, `tenancy`, `workforce`, `kb` (knowledgebase), `ingest`, `rules`, `classification`, `compliance`, `progression`, `payroll`, `billing`, `notify`, `audit` |
| Keys | `uuid` via `gen_random_uuid()`; append-only logs use `bigint` identity |
| Tenant tables | `organisation_id uuid NOT NULL`, `UNIQUE (organisation_id, id)`, composite FKs, RLS enabled + forced |
| Time | `timestamptz` for events; `date` for legal effective dates (awards take effect on dates, e.g. "first full pay period on or after 1 July") |
| Effective dating | `effective_from date NOT NULL`, `effective_to date NULL` (exclusive), non-overlap enforced with `EXCLUDE USING gist` on `daterange` (needs `btree_gist`) |
| Money | `numeric(14,4)` for rates, `numeric(14,2)` for amounts; never float |
| History | Legal and employment records are never updated in place: new versions are inserted, old ones are closed by setting `effective_to` or `superseded_at` |
| Enumerations | `text` + `CHECK` (easier to migrate than PG enums) |
| Soft state | `status` columns with explicit lifecycles; deletes only via retention workflows |

## Implemented (Milestone 001)

```
platform.schema_migrations (version PK, name, checksum, applied_at, execution_ms)
platform.jobs              (id, queue, job_type, payload, organisation_id, idempotency_key,
                            status, priority, attempts, max_attempts, run_at,
                            locked_by, locked_at, lock_expires_at, last_error, result,
                            created_at, updated_at, completed_at)
                            UNIQUE (job_type, idempotency_key) WHERE idempotency_key IS NOT NULL
platform.outbox_events     (id bigint, event_id uuid UNIQUE, aggregate_type, aggregate_id,
                            event_type, payload, organisation_id, occurred_at,
                            dispatched_at, dispatch_attempts)
platform.error_reports     (id, fingerprint UNIQUE, service, kind, location, error_name, error_code,
                            frames[], occurrences, first_seen_at, last_seen_at, last_request_id,
                            last_version, resolved_at, resolved_by, reopened_at)       -- 0022, ADR-0031
platform.worker_heartbeats (worker_id PK, queues[], version, started_at, seen_at)     -- 0022, ADR-0031
```

> **Error reports hold locations, never messages or values** (ADR-0031): the route pattern or job type, the error's name and code, and AwardWise source lines. One row per kind of failure; it opens again if the failure recurs after being marked dealt with.

## Milestone 002 — identity, tenancy, workforce core

> Implemented subset: users, sessions, auth throttle, role/permission catalogue, organisations,
> memberships, workplaces, employee records, employments, audit events and row history.
> Deferred: MFA factors, recovery codes and email tokens (need an email provider); `personal.*`,
> invitations, employment links and change requests (Milestone 007); membership workplace scopes (011).
> Differences from the proposal: no citext (emails are stored lower-cased with a CHECK);
> `employment_type` (full/part-time/casual) is separate from `engagement` (ongoing, fixed-term,
> apprenticeship, traineeship); employment status is derived from `end_date`.

### Relationship diagram

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : has
    USERS ||--o{ MFA_FACTORS : has
    USERS ||--|| PERSONAL_PROFILES : owns
    USERS ||--o{ QUALIFICATIONS : owns
    USERS ||--o{ EVIDENCE_ITEMS : owns
    EVIDENCE_ITEMS ||--o{ EVIDENCE_SHARES : "shared via"

    ORGANISATIONS ||--o{ MEMBERSHIPS : has
    USERS ||--o{ MEMBERSHIPS : holds
    MEMBERSHIPS }o--|| ROLES : "assigned"
    ROLES ||--o{ ROLE_PERMISSIONS : grants
    ORGANISATIONS ||--o{ WORKPLACES : operates
    MEMBERSHIPS ||--o{ MEMBERSHIP_SCOPES : "limited to"
    WORKPLACES ||--o{ MEMBERSHIP_SCOPES : ""

    ORGANISATIONS ||--o{ EMPLOYEE_RECORDS : maintains
    EMPLOYEE_RECORDS ||--o{ EMPLOYMENTS : has
    WORKPLACES ||--o{ EMPLOYMENTS : "based at"
    EMPLOYEE_RECORDS ||--o{ INVITATIONS : "invited via"
    EMPLOYEE_RECORDS ||--o{ EMPLOYMENT_LINKS : "claimed via"
    USERS ||--o{ EMPLOYMENT_LINKS : claims
    EVIDENCE_SHARES }o--|| EMPLOYMENT_LINKS : "shared into"

    ORGANISATIONS ||--o{ AUDIT_EVENTS : "scoped to"
    USERS ||--o{ AUDIT_EVENTS : "acted"
```

### Global identity (`identity`, not tenant-owned)

| Table | Key columns | Notes |
|---|---|---|
| `identity.users` | `id`, `email` (citext, unique), `email_verified_at`, `password_hash`, `status` (active/locked/deactivated), `created_at` | One AwardWise identity per person, independent of any employer. Password hashing: `scrypt` from `node:crypto` (memory-hard, no native dependency), parameters stored with the hash for upgrades |
| `identity.sessions` | `id`, `user_id`, `token_hash` (SHA-256 of an opaque 256-bit token), `created_at`, `last_seen_at`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`, `revoked_reason`, `user_agent`, `ip_address` (full address; the row is deleted 90 days after the session ends, ADR-0033), `mfa_pending`, `mfa_verified_at` | Server-side sessions in an HttpOnly, Secure, SameSite=Lax cookie. Revocation is immediate (row check per request). Token rotated on login and privilege change. A session that has passed only the password is `mfa_pending` for 10 minutes and can only finish signing in; finishing creates a new verified session |
| `identity.mfa_factors` | `id`, `user_id` (unique), `kind` (totp; passkeys later), `secret_ciphertext`, `key_id`, `confirmed_at`, `last_used_step` | One authenticator per person. Secret encrypted by the application with `MFA_ENCRYPTION_KEY` (AES-256-GCM, bound to the user id). RLS: own row (ADR-0032, `0023_two_factor.sql`) |
| `identity.mfa_recovery_codes` | `id`, `user_id`, `code_hash` (SHA-256), `used_at` | Ten single-use codes. RLS: own rows |
| `identity.auth_throttle` | `key` (kind and SHA-256 of the email or address), `window_start`, `attempts` | Shared, Postgres-backed rate limiting for sign-in, registration, reset and link redemption |
| `identity.email_tokens` | `id`, `user_id`, `purpose` (verify/reset), `email`, `token_hash`, `expires_at`, `used_at`, `revoked_at` | |
| `identity.registrations` | `id`, `email`, `display_name`, `password_hash` (scrypt), `token_hash`, `expires_at` (24 hours), `sent_at` | Pending sign-ups (ADR-0036, `0028_registration_links.sql`). The app inserts only; the notify role reads the address and dates and mints the token; `identity.complete_registration` (SECURITY DEFINER) creates the account. Deleted a day after expiry |

> **Built in Milestone 015 (ADR-0033), `0024_retention.sql`:** `platform.apply_retention()` (SECURITY DEFINER, periods fixed in it) deletes ended sessions, expired email links and sent-email records after 90 days, throttle counters after a day, finished jobs and delivered outbox events after 30 days, and shortens audit addresses after 90 days. The worker runs it every 6 hours. Employee, employment and pay records and `audit.row_changes` are not touched.

> **Built in Milestone 015 (ADR-0035), `0027_organisation_closure.sql`:** `tenancy.close_organisation()` and `tenancy.reopen_organisation()` (SECURITY DEFINER, active owners only); a trigger sets `closed_at`, `closed_by` and `delete_after` and refuses reopening after the date, and another refuses new corrections, disputes and evidence shares for a closed organisation. `tenancy.apply_record_retention()` (SECURITY DEFINER, periods fixed in it, run by the worker with the other limits) deletes closed organisations past their date (`tenancy.delete_organisation()`: every organisation table and its `audit.row_changes`; audit events kept), employee records 7 years after their last employment ended (`workforce.delete_employee_records()`, with everything about them), pay runs 7 years after their period, and unreferenced sync runs with their uploads after 7 years.

> **Built in Milestone 015 (ADR-0029), `0020_account_closure.sql`:** `identity.users.status` gains `closed` with `closed_at`; the row stays, without the person's address and usually without their name. `identity.close_account()` erases the person's rows in `identity`, `notify` and `personal`. `personal.evidence_shares.evidence_item_id` becomes null when its item is erased. Nothing can be added to `personal` for an account that is not active.

> **Stored files:** a table that refers to a stored file has the columns `storage_key` and `sha256`. Backups find files by those names (ADR-0030).

### Personal data (`personal`, owned by the person)

| Table | Notes |
|---|---|
| `personal.profiles` *(not built)* | Planned: `user_id` PK, legal and preferred names, date of birth (encrypted), phone, address. RLS: owner only. AwardWise holds none of these today |
| `personal.qualifications` | Person-owned record of qualifications/licences (title, issuer, AQF level if known, awarded date, expiry). Portable across employers |
| `personal.evidence_items` | Person-owned evidence (description, object-storage key, content hash, uploaded_at). Files in object storage, never in the database; since `0026` encrypted by the application (`key_id`, `stored_sha256`, ADR-0034) |
| `personal.evidence_shares` | `evidence_item_id`, `organisation_id`, `employment_link_id`, `shared_at`, `revoked_at`. The only route by which an employer sees personal items |

### Tenancy (`tenancy`)

| Table | Notes |
|---|---|
| `tenancy.organisations` | `id`, `legal_name`, `trading_name`, `abn` (validated checksum; ABR lookup later), `status`, `created_at`; since `0027` `closed_at`, `closed_by`, `delete_after` (set by the database: 30 days after closing, ADR-0035). RLS: visible to members |
| `tenancy.roles` / `tenancy.permissions` / `tenancy.role_permissions` | Global catalogue of system roles (owner, admin, hr_manager, payroll_officer, workplace_manager, auditor) and fine-grained permissions (`employees.read`, `employees.write`, `pay.read`, `assessments.run`, …). Custom per-organisation roles can be added later without schema change |
| `tenancy.memberships` | `organisation_id`, `id`, `user_id`, `role_key`, `status` (invited/active/suspended/removed), `invited_by`, timestamps. `UNIQUE (organisation_id, user_id)` |
| `tenancy.membership_scopes` | `(organisation_id, membership_id, workplace_id)`: restrict a manager to specific workplaces |
| `tenancy.workplaces` | `organisation_id`, `id`, `name`, address, `state` (ACT/NSW/NT/QLD/SA/TAS/VIC/WA, needed for public holidays and state instruments), `timezone` |

### Workforce (`workforce`, employer-controlled)

| Table | Notes |
|---|---|
| `workforce.employee_records` | `organisation_id`, `id`, `employee_number`, names as recorded by the employer, `contact_email`. **Separate from `identity.users`**: the employer's record of a person, kept for record-keeping obligations whatever happens to the person's account |
| `workforce.employments` | `organisation_id`, `id`, `employee_record_id`, `workplace_id`, `employment_type` (full_time/part_time/casual/fixed_term/apprentice/trainee), `start_date`, `end_date`, `status` |
| `workforce.employment_terms` *(007)* | Effective-dated terms per employment: instrument version, confirmed classification, ordinary hours, agreed rate. `EXCLUDE` constraint prevents overlapping periods |
| `workforce.invitations` | `organisation_id`, `id`, `employee_record_id`, `email`, `token_hash`, `expires_at`, `accepted_by_user_id`, `accepted_at`, `revoked_at`. Accepting creates a *claimed* link, **not** a verified one |
| `workforce.employment_links` | `organisation_id`, `id`, `employee_record_id`, `user_id`, `status` (claimed → verified / rejected / revoked), `verified_by_membership_id`, `verified_at`, `verification_method`. Unique verified link per (employee_record, user) |
| `workforce.change_requests` *(007/012)* | Employee correction/dispute requests against employer records: target, proposed value, reason, status, resolution. The original value is never overwritten silently |

**Claim and verification workflow:**

```
employer creates employee_record ─► sends invitation (email + single-use token)
person signs in / signs up ─► accepts invitation ─► employment_link: claimed
employer reviews the claim (sees the person's account email and claimed identity)
      ├─ confirms ─► link: verified  (employee self-access policies now apply)
      └─ rejects  ─► link: rejected  (no access; audit event)
```

The token proves only control of the invited email address. Verification is
a separate, attributable employer action. A future option lets an employee
initiate a claim by organisation code; it still needs employer verification.

### Audit (`audit`)

| Table | Notes |
|---|---|
| `audit.events` | `id bigint`, `occurred_at`, `actor_user_id`, `actor_type` (user/system/admin), `organisation_id` (nullable), `action`, `target_type`, `target_id`, `request_id`, `ip_address` (full address for 90 days, then shortened to /24 or /48, ADR-0033), `details jsonb` (identifiers and changed field *names*, never sensitive values). App role: INSERT, SELECT only |
| `audit.record_access` *(not built)* | Who viewed which employee record and when (APP 11/12 support). Batched writes |

## Later milestones (outline)

### Knowledgebase (`kb`, global) — Milestone 003 ✅ implemented

> Implemented as designed below, with these refinements: `kb.instrument_versions` has a
> `commencement_basis` (on date / first full pay period on or after), a draft → in_review →
> published → superseded / withdrawn lifecycle enforced by trigger, a no-overlap exclusion
> constraint, and four-eyes publication. Clauses carry `text_status` (`verbatim` or
> `not_captured`) and a database-computed `content_hash`. Pay components carry `rate_basis` (`as_stated` since 0010: the basis is only the source wording in `conditions_text`, never applied automatically; ADR-0015),
> `amount` or `percentage` (decimal), an optional sub-range, and an optional
> `source_document_id`. Queries: `kb.version_as_at(instrument, date, known_at)` and
> `kb.pay_components_as_at(...)`. `kb.progression_paths` is deferred to Milestone 010.

Original outline:

```
kb.sources              authority (FWC, FRL, FWO…), base URL, terms-of-use notes, licence
kb.source_documents     immutable: source_id, url, retrieved_at, etag, last_modified,
                        content_hash (sha256), media_type, storage_key, size;
                        UNIQUE (source_id, content_hash). Never updated or deleted.
kb.instruments          stable identity: instrument_type (modern_award, enterprise_agreement,
                        legislation, regulation, guidance), code (e.g. FWC award ID),
                        title, authority
kb.instrument_versions  instrument_id, version_label, published_on, commenced_on,
                        effective_from, effective_to, status (draft/quarantined/published/
                        superseded), source_document_id, supersedes_version_id,
                        published_by, published_at
kb.clauses              instrument_version_id, clause_number, parent_clause_id, heading,
                        text, source_location (page/anchor), extraction_run_id
kb.definitions          instrument_version_id, term, clause_id
kb.cross_references     from_clause_id, to_clause_id / to_instrument_id
kb.classifications      instrument_version_id, code, title, level, stream,
                        definition_clause_id, criteria jsonb (structured, sourced)
kb.pay_components       instrument_version_id, kind (minimum_rate, allowance, penalty,
                        loading, overtime), classification_id NULL, amount/percentage
                        numeric, unit (hour/week/year/occasion/km), conditions jsonb,
                        effective_from, effective_to, source_clause_id
kb.progression_paths    instrument_version_id, from_classification_id, to_classification_id,
                        mechanism (service/time/competency/qualification/employer_assessed/
                        other), requirements jsonb, source_clause_id
```

Reconstruction of "what applied on date D": select the instrument version
where `effective_from <= D < coalesce(effective_to, 'infinity')` and
`status IN ('published','superseded')`, then its components. Superseded
versions are retained forever.

### Ingestion (`ingest`, global): Milestone 004 ✅ implemented; 005 partly implemented

Implemented in `0004_ingestion.sql`. Writes come from the worker acting as the
restricted `awardwise_ingest` role (ADR-0010). Reads and review are for staff only.

```
ingest.feeds       key, name, source_id → kb.sources, connector (http_document | fwc_mapd | fwc_mapd_award),
                   target_url, accept_media_types[], check_interval_minutes (≥ 15), enabled,
                   next_check_at; state: last_checked_at, last_outcome, last_document_id,
                   last_etag, last_modified, consecutive_failures.
                   Enabling requires kb.sources.terms_reviewed_on (trigger); source and
                   connector are fixed after creation.
ingest.runs        one per job: feed_id, job_id (unique; retries resume the run), trigger
                   (schedule | manual), requested_by, status (running | succeeded | failed),
                   outcome (new_document | unchanged | not_modified), document_id, attempts, error
ingest.retrievals  append-only, one per request: requested/final URL, conditional request
                   headers only, HTTP status, kept response headers, media type, size,
                   sha256, outcome (stored | duplicate | not_modified | http_error |
                   network_error | rejected), document_id, duration
ingest.changes     one per run at most: previous/new document, significance
                   (initial | content | format_only), summary jsonb (sizes, hashes, line
                   statistics with a short sample), review status (open → acknowledged |
                   dismissed, one-way, reviewer stamped by trigger)
```

Preserved bytes go to `kb.source_documents` (content-addressed, deduplicated per source).

**Milestone 005 (source-independent part), implemented in `0005_extraction.sql`:**

```
ingest.feeds.parser  optional parser run automatically on every detected change
ingest.extractions   document_id → kb.source_documents, change_id → ingest.changes (feed-triggered)
                     or requested_by (staff), parser + parser_version, status
                     (pending → failed | quarantined | ready; quarantined → ready (release, note
                     required) | rejected; ready → proposed | rejected), instrument type/code/id,
                     effective_from, output jsonb + output_sha256 (canonical JSON), issues jsonb
                     [{code, severity: error | quarantine | warning, message, field}], comparison
                     jsonb (previous version, changeClass initial | identical | rate_only |
                     structural, rate changes as exact decimal strings), release/rejection notes,
                     proposed_version_id → kb.instrument_versions (a DRAFT citing the same document)
```

A trigger (`ingest.guard_extraction`) enforces the lifecycle: only the ingest role records a
result, once; decisions need a user context and are stamped; terminal states are final.
**Milestone 007 (ADR-0014), `0009_employment_links.sql`:**

```
workforce.invitations       organisation_id, id, employee_record_id, email, token_hash (minted at send), created_by (stamped),
                            expires_at (≤ 30 days; API 14), sent_at, accepted_at/by, revoked_at/by. One open per record
workforce.employment_links  organisation_id, id, employee_record_id, user_id, invitation_id, status claimed → verified |
                            rejected | withdrawn; verified → ended. decided_at/by (never the claimant), decision_note,
                            closed_at/by, close_note (required when the employer ends it). One claimed/verified per record
workforce.change_requests   organisation_id, id, link_id, employee_record_id, requested_by, field, current_value
                            (snapshotted by the database), proposed_value, reason, status open → accepted | declined |
                            withdrawn, resolved_at/by (never the requester), resolution_note
personal.qualifications     user_id, title, issuer, qualification_code, aqf_level, awarded_on, expires_on, notes, archived_at
personal.evidence_items     user_id, qualification_id, description, filename, media_type, byte_size, sha256,
                            storage_key (evidence/<user>/<item>, or .<key id> when encrypted), key_id, stored_sha256
                            (hash of the stored object), uploaded_at, archived_at; only the storage columns change,
                            by the schema owner, to ciphertext under another key (0026)
personal.evidence_shares    organisation_id, id, evidence_item_id, link_id, user_id, shared_at, revoked_at
workforce.accept_invitation(token_hash)   SECURITY DEFINER: creates a claimed link for the signed-in account
```

Deferred from the outline above: `workforce.employment_terms` (needs confirmed classifications, Milestone 008),
`personal.profiles` (encrypted fields wait for Milestone 015), and claiming by organisation code.

**Notifications and email links (ADR-0013), `0007_notifications.sql` and `0008_email_tokens.sql`:**

```
notify.notifications    user_id, kind, title, body, link (same-origin path only), source_event_id, created_at, read_at
                        UNIQUE (user_id, source_event_id, kind): fan-out is idempotent
notify.preferences      (user_id, kind) PK, email: per-kind email choice; no row means the kind's default
notify.email_messages   delivery log: user_id, to_address, kind, subject, notification_id | email_token_id | invitation_id | registration_id,
                        status (pending/sent/failed/suppressed), attempts, last_error, sent_at. No bodies
identity.email_tokens   user_id, purpose (verify_email/reset_password), email, token_hash (SHA-256, minted by the
                        sender at send time), expires_at (≤ 7 days), sent_at, used_at, revoked_at
identity.verify_email(hash) / identity.reset_password(hash, scrypt_hash)   SECURITY DEFINER redemption
```

**Co-signed automatic publication (ADR-0012), `0006_publication_policies.sql`:**

```
kb.publication_policies  instrument_id, feed_id, max_increase_percent (≤ 100; API: ≤ review threshold),
                         valid_from, expires_on (≤ 366 days), rationale, status (pending_approval → active →
                         revoked), created_by / approved_by (different publishers, stamped), revoked_by + reason
kb.instrument_versions   + auto_published_policy_id (set only by kb.auto_publish; published_by is then NULL)
ingest.extractions       + status auto_published, + auto_publication jsonb (the database's decision and reasons)
kb.auto_publish(extraction, allow_synthetic)  SECURITY DEFINER, owned by NOLOGIN awardwise_autopublish
                         (no members), executable only by awardwise_ingest; re-verifies eligibility in SQL
```

Validation issues and the comparison live on the extraction (one record per attempt)
instead of in separate `validations` and `change_sets` tables as first proposed.

### Rules, classification, compliance, progression, payroll, billing

> **Built in Milestone 006 (ADR-0017), `0011_rule_sets.sql`:** `kb.rule_sets` (instrument, label, effective range, lifecycle as versions, `definition` jsonb in format `awardwise.rules/1`, database-computed `definition_sha256`) and `kb.rule_set_as_at(instrument, date, known_at)`. Rules reference knowledgebase pay components by key and cite clauses. The calculation cases live in `tests/fixtures/rules/` rather than a `rules.rule_tests` table. The original outline follows.

* `rules.rules` (`rule_key`, `version`, effective range, instrument version
  refs, clause refs, `conditions` jsonb, `method`, `inputs` / `outputs` schemas,
  `explanation_template`, status) and `rules.rule_tests` (inputs, expected
  outputs, provenance of the expected values).
> **Built in Milestone 008 (ADR-0018), `0012_classification.sql`:** `classification.requests` (employment, instrument, as-at, pinned rule set and version, coded `facts`, the candidate `assessment` snapshot as jsonb instead of a candidates table, status open/confirmed/rejected/withdrawn), `classification.decisions` (append-only; confirmed/rejected/needs_evidence; `decided_by` stamped by the database; snapshot) and `classification.ai_suggestions` (labelled `ai_suggestion`, never linked to a decision). Criteria live in the rule set's `classification` section. The original outline follows.

* `classification.requests`, `classification.candidates` (score as ranking
  aid, supporting/contradicting/missing criteria, clause refs),
  `classification.decisions` (confirmed/rejected/needs_evidence, decided_by,
  evidence snapshot).
* `compliance.assessments` (employment, period, input snapshot, instrument and
  rule versions used, engine version, status), `compliance.findings`
  (category: confirmed_discrepancy / potential_discrepancy / missing_information
  / unresolved_interpretation / no_discrepancy; calculation trace; source
  refs), `compliance.remediations`.
* `progression.assessments`, `progression.requirement_status`
  (satisfied/unsatisfied/unknown per requirement, evidence refs).
> **Built in Milestone 013 (ADR-0028), `0019_payroll.sql`:** `payroll.connections` (with discovered capabilities and saved column mappings), `payroll.sync_runs` (history), `payroll.raw_payloads` (exact bytes, hashed by the database, immutable; since `0025` encrypted by the application in `body_ciphertext` with `key_id`, the hash and size supplied by the application, ADR-0034), `payroll.pay_codes` (category NULL = unmapped, `excluded`, mapped by a person), `payroll.employee_matches`, `payroll.pay_runs` (pointers to the current lines and timesheets sync runs), `payroll.pay_lines` and `payroll.timesheet_entries` (immutable, each citing its payload and line). Mapping status is the pay code's, not stored per line. Since `0029` (ADR-0037): `payroll.provider_tokens` (one per provider connection; access and refresh tokens encrypted by the application, who signed in and when stamped by the database; no row history; never returned) and `payroll.oauth_states` (a sign-in in progress: the state's hash, the PKCE verifier encrypted, 10 minutes, visible only to the person who started it); the connection's provider is any lower-case key, checked by the application against its list. The original outline follows.

* `payroll.connections`, `payroll.sync_runs`, `payroll.raw_imports`
  (verbatim payloads), canonical `payroll.pay_runs`, `payroll.pay_items`
  (with `pay_code_mapping_status`: unknown codes stay unmapped), `payroll.timesheets`.
* `billing.plans`, `billing.plan_versions`, `billing.entitlements`
  (key → limit per plan version), `billing.subscriptions`,
  `billing.webhook_events` (provider event ID unique → idempotent processing).

### Investigations (ADR-0019), `0013_investigations.sql`

* `investigation.cases`:
  * organisation, employment, kind (`award_change` | `progression`), subject (one case per award change or classification decision), title;
  * who raised it (system, employer or employee); the latest run.
* `investigation.runs`:
  * the trigger;
  * the exact `input` sent to the service and its `input_sha256` (immutable);
  * `references` (each evidence record → the AwardWise object it came from);
  * status, the service job, the reasoner and model, the `result` and `result_sha256`, the `trace`;
  * the conclusion's state, hypothesis and statement.

  A finished run is immutable.

Writes come only from the NOLOGIN system role `awardwise_investigate`, which reads published knowledgebase material, validated draft extractions, employments (no personal fields) and classification decisions. The app role reads: the organisation's own cases, and an employee's cases over a verified link.

### Compliance (Milestone 009, ADR-0020), `0014_compliance.sql`

* `compliance.assessments`:
  * employment, period (at most 62 days);
  * the instrument, the classification decision, and the pinned `rule_set_id` and `kb_version_id`;
  * the engine, the `input` snapshot with `input_sha256`, the `result` (calculation and reconciliation) with `result_sha256`;
  * the expected and paid totals and their difference; the overall category;
  * `status` (current | superseded), `supersedes_id` / `superseded_by_id`, the trigger (employer | rule_change | manual_reassessment), and `created_by` (null for rule-change reassessments).

  Immutable except for supersession by the reassessment that names it.
* `compliance.findings`: ordinal, category (the five), code, title, detail, amount. Written in the same transaction as their assessment; never changed.
* `compliance.remediations`: one per discrepancy finding; status open → in_progress → resolved | dismissed, amount, notes, closed_by and closed_at stamped by the database; row history.

Rule-change reassessments are written by the NOLOGIN system role `awardwise_compliance`. It reads assessments and published rules only.

### Progression (Milestone 010, ADR-0021), `0015_progression.sql`

* Structures are rule data: the `progression` section of a rule set. Paths and requirements each cite a clause.
* `progression.reviews` is append-only:
  * the employment, the rule set it was made under, the path and requirement IDs;
  * the outcome (accepted | rejected | needs_more), a note (required unless accepted), and an optional `evidence_share_id` (the employee's own effective share over a verified link);
  * `reviewed_by` and `reviewed_at`, set by the database.

  The latest review of a requirement counts. The employer reads and writes reviews in its organisation context; the employee reads reviews of their own employment.
