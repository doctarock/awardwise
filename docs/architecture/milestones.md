# Milestone implementation plan

Each milestone ends with a passing test suite, updated docs and
`BUILD_STATUS.md`, and a commit. A milestone is not complete while any part
of it is placeholder-only.

| # | Milestone | Key deliverables | Exit criteria (tests) | Depends on |
|---|-----------|------------------|------------------------|------------|
| 001 ✅ | Foundation | Repo, config validation, JSON logging with redaction, HTTP pipeline (security headers, request IDs, rate limit, error envelope, static), health/readiness, migrations runner, unprivileged app role, Postgres job queue + outbox, worker runtime, Docker, OpenAPI, docs | Unit + integration suites green; compose stack healthy; graceful shutdown | — |
| 002 ✅ | Database & tenancy | `app` context function + SECURITY DEFINER allow-list (ADR-0007); identity (users, scrypt hashing, sessions, revocation, CSRF via SameSite + origin check + token for unsafe methods); organisations, memberships, roles/permissions, workplaces; employee records + employments (core); RLS on all tenant tables; audit events + row history; permission-declaring route wrapper. *Deferred:* worker role (until the first tenant-data job), MFA (with email flows) | **Catalogue-driven tenant-isolation suite** (see tenant-isolation.md §Required tests); auth tests (lockout, revocation, rotation); API permission catalogue test | 001 |
| 003 ✅ | Knowledgebase | `kb` schema: sources, immutable source documents, instruments, versions, clauses, definitions, classifications, pay components, progression paths; effective-date queries; object-storage abstraction (filesystem driver for dev, S3 driver); admin read UI (static) | Historical "as at date" query tests; immutability tests (no UPDATE/DELETE privilege on source documents) | 002 |
| 004 ✅ | Source ingestion | Verify sources (see external-dependencies.md); first connector (FWC award registry/MAPD if terms permit); retrieval with ETag/Last-Modified; preservation + hashing; change detection; scheduled jobs | Idempotency tests (same content → no new document); retry/failure tests with recorded HTTP fixtures; no live network in CI | 003 |
| 005 ✅ | Extraction & validation | Parsers (JSON/XML/HTML; PDF later, with a justified dependency); normalisation; validation rules; version comparison; quarantine + approval workflow; auto-publish only for validated rate-only changes | Parser regression fixtures; diff tests; publication-rule tests | 004 |
| 006 ✅ | Rules engine | Versioned rule definitions as data; decimal arithmetic (dependency decision in ADR: `decimal.js` vs bigint fixed-point); evaluators for rates, casual loading, penalties, overtime, allowances, minimum engagement; explanation traces | **Independently verified** calculation cases (source of each expected value recorded); reproducibility test (same inputs + versions ⇒ byte-identical result) | 003 |
| 007 ✅ | Workforce & identity | Invitations, claim → verify workflow, independent employee accounts, personal qualifications/evidence, evidence shares, change requests | Workflow tests incl. "invitation alone grants nothing"; leaving an employer retains personal access | 002 |
| 008 ✅ | Classification | Candidate generation from duties/qualifications/experience against structured criteria; optional AI suggestions (labelled, schema-validated); review/confirm/reject/request-evidence; decision history | Multi-candidate ambiguity tests; never auto-confirm; AI output cannot become a decision without human action | 003, 006, 007 |
| 009 ✅ | Compliance | Assessments with input snapshots and version pins; pay reconciliation; five finding categories; remediation; reassessment on rule change | Reproducibility; reassessment tests; wording tests (no "breach" for potential discrepancies) | 006, 008 |
| 010 ✅ | Progression | Award-specific progression structures; eligibility (satisfied/unsatisfied/unknown); estimated dates only when determinable; evidence review | Tests per mechanism type; "no invented requirements" test (requirement must cite a clause) | 003, 007 |
| 011 ✅ | Employer portal | Dashboard, workforce, classification review, compliance, remediation, reports, users/roles, bulk operations | Acceptance tests of core employer flows | 002–010 |
| 012 ✅ | Employee portal | Dashboard, rights and entitlements, progression, evidence, disputes, report downloads | Acceptance tests; employee can't mutate employer records | 007–010 |
| 013 🟡 | Payroll integrations | Canonical model; CSV import with mapping; first provider (read-only) after API verification; sync history; unknown pay codes flagged | Import fixtures; capability discovery tests; raw payload preservation | 009 |

> **013 status (ADR-0028, ADR-0037):** everything but a live provider is built and tested. The employer chooses a provider from a list (product owner, 2027-01-01); signing in to a provider, encrypted tokens and read-only syncs are built and tested against a stand-in. Each provider (Employment Hero, Xero, MYOB, Deputy) waits for a sandbox and an API client to verify its current API against.
| 014 ⏸ | Billing | Plans, versions, entitlements service, provider abstraction, checkout, webhooks (idempotent), usage limits | Webhook replay tests; employee access unaffected by employer cancellation | 002 |
| 015 🟡 | Production readiness | Security and privacy reviews, encryption at rest for sensitive fields, data export/deletion workflows, backup/restore drill, monitoring, error reporting, CI/CD, load tests | Restore drill documented; pen-test findings resolved | all |

> **014 is set aside** for now (product owner, 2026-12-16). The work done, everything but a payment provider, is on the local branch `billing`.
>
> **015 status:** built: closing an account (ADR-0029), backups with a restore drill (ADR-0030), CI on GitHub Actions, monitoring with error reports (ADR-0031), and an internal security and privacy review ([findings](../security/review-2026-12.md)); an outside penetration test is still needed; two-step verification (ADR-0032); retention limits (ADR-0033); and encryption at rest for payroll uploads and evidence files (ADR-0034); and closing and deleting an organisation, with employee and pay records deleted after 7 years (ADR-0035). Not started: load tests, time-limited support access.

## Initial vertical slice (from Milestone 003 onward)

One modern award, end to end. Selection criteria: availability of an
official machine-readable pay-rate source, a classification structure that
exercises both service- and competency-based progression, and a manageable
number of allowances. The candidate will be chosen in Milestone 004 *after*
source verification. No award is selected before its source data has been
verified.
