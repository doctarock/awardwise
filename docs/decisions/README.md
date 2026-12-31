# Architectural decision records

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-modular-monolith-on-node-http.md) | Modular monolith on `node:http`, no web framework | Accepted |
| [0002](0002-postgres-job-queue-and-outbox.md) | PostgreSQL-backed job queue and transactional outbox | Accepted |
| [0003](0003-rls-tenant-isolation.md) | Tenant isolation with RLS, an unprivileged app role and composite FKs | Accepted, partly superseded by 0007 |
| [0004](0004-decimal-exact-money.md) | Money is decimal-exact end to end | Accepted |
| [0005](0005-subpath-imports-not-workspaces.md) | Node subpath imports instead of npm workspaces | Accepted |
| [0006](0006-forward-only-sql-migrations.md) | Forward-only, checksummed SQL migrations with a home-grown runner | Accepted |
| [0007](0007-rls-enabled-with-definer-allowlist.md) | RLS enabled (not forced), with a reviewed SECURITY DEFINER allow-list | Accepted |
| [0008](0008-server-side-sessions-and-scrypt.md) | Server-side sessions, scrypt password hashing, derived CSRF tokens | Accepted |
| [0009](0009-knowledgebase-versioning.md) | Knowledgebase versioning, immutability and provenance | Accepted |
| [0010](0010-ingestion-system-actor.md) | Source ingestion as a restricted system actor role; outbound request policy | Accepted, privileges amended by 0011 |
| [0011](0011-extraction-and-validation.md) | Extraction, validation and quarantine; ingest role reads published content | Accepted; auto-publication settled by 0012 |
| [0012](0012-co-signed-automatic-publication.md) | Co-signed automatic publication of rate-only increases | Accepted |
| [0013](0013-notifications-and-email.md) | Notifications, provider-neutral email delivery and single-use email links | Accepted |
| [0014](0014-employment-links-and-personal-records.md) | Invitation → claim → verify, self-access over verified links, personal records and evidence shares, change requests | Accepted |
| [0015](0015-mapd-award-bundles-and-parser.md) | FWC MAPD award bundles (six operations as one paced, preserved document), the `fwc_mapd_award` parser, and the `as_stated` rate basis | Accepted |
| [0016](0016-decimal-arithmetic.md) | Decimal arithmetic: scaled BigInt, exact except an explicit `divRound(places, mode)`; rounding points are rule data | Accepted |
| [0017](0017-rules-engine.md) | Rules engine: rule sets as effective-dated data referencing knowledgebase components, a pure deterministic evaluator, explanation traces | Accepted |
| [0018](0018-classification.md) | Classification: structured criteria as rule data, deterministic candidates with ambiguity, human-only append-only decisions, AI as a labelled suggestion | Accepted |
| [0019](0019-investigations.md) | AI-assisted investigations of award changes: cases compiled by AwardWise, investigated by a local Evidence Desk service (local models only), every finding labelled and auditable | Accepted |
| [0020](0020-compliance-assessments.md) | Compliance assessments: input snapshots and pinned rules, five finding categories by rule, wording rules, remediation, reassessment on rule change | Accepted |
| [0021](0021-progression.md) | Progression: structures as rule data citing clauses, satisfied / unsatisfied / unknown eligibility, dates only when determinable, append-only evidence reviews | Accepted |
| [0022](0022-unreviewed-publication.md) | Review does not block publication: officially retrieved data is published at once, flagged unreviewed (instrument created if needed); publishers review afterwards; the flag is shown on every result | Accepted |
| [0025](0025-providers-and-product-decisions.md) | OpenAI-compatible AI provider (`AI_PROVIDER=openai_compatible`); email provider is SMTP configuration; MAPD rate type codes confirmed; no legal advice at this stage, so real MAPD fixtures may be committed | Accepted |
| [0024](0024-real-award-verification.md) | Real-award verification: hand-worked MA000001 cases from the award text, run against real data with `npm run verify:real-awards`; engine 1.2.0 refuses (`component_family_missing`) where penalty families state nothing for a classification instead of paying ordinary time | Accepted |
| [0023](0023-generated-base-rules.md) | Generated base rule sets: a deterministic generator reads only what an award version's data states (hourly rates, whole-day penalties by family, structured allowances), refuses days it cannot express, lists every gap, and publishes unreviewed; people's rules always win | Accepted |
| [0026](0026-employer-portal.md) | Employer portal: a separate static app whose screens follow the role's permissions (the API still checks everything); dashboard and employments read models gated by permission; all-or-nothing CSV employee import; formula-safe, audited CSV reports | Accepted |
| [0027](0027-employee-portal.md) | Employee portal: own-record reads over a verified link only (RLS), pay assessments only once the employer shares them (final; carried to reassessments), disputes answered by another member, entitlements from the data citing clauses, portable records download | Accepted |
| [0028](0028-payroll-data.md) | Payroll data, read-only: canonical pay runs, lines and timesheets; CSV import through a column mapping, all or nothing; raw payloads kept exactly, hashed by the database; pay codes mapped by a person (unknown codes never guessed); employees matched by number or by a person; pay runs assessed with their source in the snapshot; capability discovery; no provider until verified | Accepted |
| [0029](0029-account-closure.md) | Closing an account: personal records erased at once, employers keep theirs, names stay only where the person acted for an organisation; refused for an only owner with people or records behind them | Accepted |
| [0031](0031-monitoring.md) | Monitoring: error reports that say where AwardWise failed and never what it was working on, one per kind of failure with a count; worker check-ins; `/health/checks` with a token for any uptime monitor; an Operations page for platform administrators | Accepted |
| [0034](0034-encryption-at-rest.md) | Encryption at rest for payroll uploads and evidence files: AES-256-GCM in the application under a key outside the database, bound to their place; the hash and size of what was received kept and checked; evidence stored under a name for its key, with the stored hash for backups; only the schema owner may encrypt stored data; one command for old data and key changes | Accepted |
| [0035](0035-organisation-closure.md) | Closing an organisation: an owner closes it with password and name, after a full download; locked at once, reopenable for 30 days, then deleted whole with its row history (audit events kept); linked employees told and can download; in open organisations, employee records deleted 7 years after the last employment ended and pay runs 7 years after their period; restores delete again | Accepted |
| [0033](0033-retention-limits.md) | Retention limits: ended sessions, expired email links and sent-email records deleted after 90 days, finished jobs and delivered events after 30, throttle counters after a day; audit addresses shortened to the network after 90 days; periods fixed in one reviewed database function the worker runs every 6 hours; employee and pay records kept | Accepted |
| [0032](0032-two-step-verification.md) | Two-step verification: authenticator codes (RFC 6238) and single-use recovery codes; secrets encrypted with a key outside the database; the password alone gives a 10-minute session that can only finish signing in; staff powers, in routes and row policies, only for a verified session | Accepted |
| [0030](0030-backups.md) | Backups: the database and the stored files it refers to as of one moment, encrypted with a key kept elsewhere, deleted after 30 days; restored only into an empty place, compared row by row and rule by rule; everyone signed out and later-closed accounts closed again; rehearsed with one command | Accepted |

To add an ADR, use the same structure (Context, Decision, Consequences) and the next number. Never edit the decision in an accepted ADR; supersede it with a new one.
