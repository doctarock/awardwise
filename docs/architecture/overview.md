# AwardWise architecture overview

> Know your award. Understand your rights. Stay compliant.

## Shape of the system

AwardWise is a **modular monolith**: one codebase and one PostgreSQL database,
deployed as three process types built from one container image.

```
                 ┌──────────────────────────────────────────────┐
 browsers ─────► │ api process (node:http)                      │
 (employer,      │  • REST /api/v1/*   • static frontends        │
  employee,      │  • health probes    • OpenAPI                 │
  admin)         └───────────────┬──────────────────────────────┘
                                 │ awardwise_app role (RLS enforced)
                                 ▼
                 ┌──────────────────────────────────────────────┐
                 │ PostgreSQL (authoritative store)             │
                 │  platform.jobs / outbox_events               │
                 │  identity, tenancy, workforce, knowledgebase…│
                 └───────────────▲──────────────────────────────┘
                                 │
                 ┌───────────────┴──────────────────────────────┐
                 │ worker process                               │
                 │  • job queue (SKIP LOCKED)  • outbox dispatch │
                 │  • ingestion, assessments, payroll sync,      │
                 │    notifications (future milestones)          │
                 └──────────────────────────────────────────────┘
   migrate (one-shot) ── schema-owner role ──► PostgreSQL
```

* **api**: stateless HTTP server. Authenticates requests, sets the identity
  and tenant context on each database transaction, and serves the vanilla
  HTML/CSS/JS frontends.
* **worker**: claims jobs from `platform.jobs`, fans out outbox events, and
  recovers jobs whose worker crashed. Horizontal scaling is safe.
* **migrate**: applies forward-only SQL migrations as the schema owner, then
  exits. The API and worker never hold DDL privileges.

## Principles

1. **PostgreSQL is the source of truth.** Queues, outbox, audit and legal
   versions all live in it. No second datastore until there is a measured need.
2. **Tenant isolation is enforced by the database** (Row Level Security plus
   composite foreign keys), not only by application filtering. See
   [tenant-isolation.md](../security/tenant-isolation.md).
3. **Legal data is versioned, effective-dated and never overwritten.** Every
   rule links to an instrument version, a clause and a preserved source
   document.
4. **Calculations are deterministic and decimal-exact.** Rules are data, not
   code. An assessment records the exact rule and instrument versions it used,
   so it can be reproduced.
5. **AI assists; it is never the authority.** AI output is labelled, carries
   source references and cannot be published as a rule without validation and
   human approval.
6. **Minimal dependencies.** Runtime dependencies: `pg` only (as of
   Milestone 002). Additions need a written justification in an ADR.

## Domain modules

Each domain lives in `packages/<domain>/` and exposes a small public
interface (`index.js`) consumed by `apps/api` (routes) and `apps/worker`
(job handlers, event subscriptions). Domains do not reach into each other's
tables; they call each other's public functions or react to outbox events.

| # | Domain | Package | Responsibility | Milestone |
|---|--------|---------|----------------|-----------|
| — | Platform kernel | `platform` | Config, logging, errors, DB access, HTTP pipeline, migrations, jobs, outbox | 001 ✅ |
| 1 | Identity & authentication | `identity` | Global person accounts, credentials, sessions (MFA later) | 002 ✅ |
| 2 | Organisations & tenancy | `organisations` | Organisations, memberships, roles/permissions, workplaces | 002 ✅ |
| 3 | Workforce & employment | `workforce` | Employee records, employments ✅; invitations, claim/verification links, evidence (007) | 002 / 007 |
| 4 | Legal knowledgebase | `knowledgebase` | Sources, preserved documents, instruments, versions, clauses, classifications, pay components, as-at queries, comparison | 003 ✅ |
| 5 | Ingestion & versions | `ingestion` | Source discovery, retrieval, preservation, parsing, validation, quarantine, publication | 004–005 |
| 6 | Classification engine | `classification`, `ai` | Candidates from coded facts against structured criteria; human-only decisions; AI as a labelled suggestion (ADR-0018) | 008 (no AI provider yet) |
| 7 | Rules engine | `rules` | Versioned rule sets as data (`kb.rule_sets`), deterministic, explainable evaluation (ADR-0016, ADR-0017) | 006 (engine built; real-award verification pending) |
| — | Investigations | `investigations` (+ the Evidence Desk service) | AI-assisted, evidence-backed predictions of award changes per employee; local models only (ADR-0019) | built |
| 8 | Pay calculation & reconciliation | `compliance` (calc) | Expected-pay computation vs actual pay items | 009 |
| 9 | Compliance assessments | `compliance` | Assessments with pinned rules, five finding categories, remediation, reassessment on rule change (ADR-0020) | 009 ✅ |
| 10 | Employee progression | `progression` | Progression structures as rule data, eligibility, determinable dates, evidence reviews (ADR-0021) | 010 ✅ |
| 11 | Payroll integrations | `payroll` (ADR-0028) | Canonical payroll model, CSV import with mapping, raw payloads, pay code mapping, capability discovery; read-only provider connectors once verified | 013 🟡 |
| 12 | Notifications | `notify` | In-app notification board and email from outbox events; email links ✅ (ADR-0013) | 007 |
| 13 | Subscription billing | `billing` | Plans, versions, entitlements, billing-provider abstraction, webhooks | 014 ⏸ set aside |
| 14 | Administration & audit | `admin`, `audit` | Audit events, row history, access history ✅; admin console (003+) | 002 / 003+ |
| — | Backups | `backup` (run by an operator or scheduler) | Encrypted backups of the database and stored files, restore, restore drill (ADR-0030) | 015 ✅ |
| — | Monitoring | `platform` (monitoring), staff console | Error reports without messages, worker check-ins, `/health/checks` for an uptime monitor, Operations page (ADR-0031) | 015 ✅ |
| — | AI assistance | `ai` | Provider abstraction, schema-validated outputs, provenance labelling | 005 / 008 |

## Repository structure

Current (Milestone 001) and planned directories:

```text
awardwise/
├── apps/
│   ├── api/src/            HTTP entry point, app assembly, route modules        ✅
│   ├── worker/src/         worker entry point, handler/subscription registry   ✅
│   ├── site/public/        public landing page (static)                        ✅
│   ├── portal/public/      employer portal (static HTML/CSS/JS modules)        ✅
│   ├── account/public/     personal account: sign-in, notifications, invitations ✅
│   ├── employee/public/    employee portal ("My work", /my/)                   ✅
│   └── admin/public/       knowledgebase administration console                ✅
├── packages/
│   ├── platform/src/       shared kernel (see table above)                     ✅
│   └── <domain>/src/       one package per domain, added when implemented
├── integrations/           external source connectors (payroll connectors live in packages/payroll) 004
├── database/
│   ├── migrations/         NNNN_name.sql, forward-only, checksummed            ✅
│   ├── seeds/              reference data (verified legal data only)            003
│   └── fixtures/           clearly-labelled SYNTHETIC development data          002+
├── docker/postgres/init/   dev-only role and test-database bootstrap           ✅
├── docs/                   architecture, api, data-model, security, decisions, operations
├── scripts/                migrate CLI, syntax check                           ✅
├── tests/
│   ├── unit/               pure logic, no I/O                                  ✅
│   ├── integration/        real PostgreSQL, real HTTP                          ✅
│   ├── security/           tenant-isolation and permission suites               002
│   ├── acceptance/         end-to-end workflows                                 011+
│   └── helpers/
├── Dockerfile, docker-compose.yml, package.json, .env.example
└── BUILD_STATUS.md
```

Modules import the kernel through Node subpath imports (`#platform/...`)
rather than npm workspaces; see [ADR-0005](../decisions/0005-subpath-imports-not-workspaces.md).

## Request lifecycle (API)

1. `x-request-id` accepted (if well-formed) or generated; echoed on the response.
2. Security headers applied (strict CSP, nosniff, DENY framing, HSTS in production).
3. Coarse per-IP rate limit (health probes exempt).
4. Route match → handler, with `ctx` = `{ req, url, params, query, body(), log, config, services, requestId }`.
5. Routes declare `auth` (`public` | `user` | `organisation`) and a permission
   (`apps/api/src/routing.js`): resolve session → CSRF/Origin check (unsafe
   methods) → open a transaction with `app.user_id` / `app.organisation_id` /
   `app.request_id` set → verify membership and permission → handler queries
   under RLS → commit → respond.
6. Response serialised in the standard envelope; errors mapped to stable codes.
7. Access log line: method, path (no query string), status, duration.

## Background work

* **Jobs** (`platform.jobs`): at-least-once; idempotency keys make enqueue
  idempotent; retries with exponential backoff; `dead` after max attempts.
* **Outbox** (`platform.outbox_events`): events committed atomically with the
  state change; the dispatcher creates subscriber jobs exactly once per
  (event, subscriber).

See [ADR-0002](../decisions/0002-postgres-job-queue-and-outbox.md).

## Related documents

* [Data model and proposed schema](../data-model/schema.md)
* [Tenant isolation strategy](../security/tenant-isolation.md)
* [Milestone plan](milestones.md)
* [External dependencies requiring verification](external-dependencies.md)
* [Architectural decision records](../decisions/)
* [Local development](../operations/local-development.md) · [Database operations](../operations/database.md)
