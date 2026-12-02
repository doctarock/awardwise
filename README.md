# AwardWise

**Know your award. Understand your rights. Stay compliant.**

AwardWise is a SaaS platform for Australian employment award interpretation,
employee classification, pay compliance and career progression, built for
both employers and employees.

> **Status:** early development. Milestones 001 (foundation), 002 (identity,
> tenancy, workforce core, tenant isolation) and 003 (versioned legal
> knowledgebase and admin console) are complete. Milestone 004 (source
> ingestion) is complete: the FWC Modern Awards Pay Database API is ingested
> live. Milestone 005 (extraction, validation, quarantine, draft proposals, co-signed
> automatic publication of rate-only increases, and the FWC MAPD award parser,
> ADR-0015) awaits its first live award bundle. Notifications (an in-app
> board at `/account/` and in the staff console), provider-neutral email, email
> verification and password reset are built (ADR-0013).
> Milestone 007 (invitations, claim → verify, self-access, personal qualifications
> and evidence, evidence shares, change requests) is complete (ADR-0014).
> Milestone 006 (rules engine: rule sets as data, exact decimal arithmetic,
> explainable and reproducible evaluation; ADR-0016, ADR-0017) is built and
> verified against SYNTHETIC hand-worked cases only. Milestone 008 (classification:
> candidates from coded facts against structured criteria, human-only decisions,
> AI as a labelled suggestion; ADR-0018) is built; no AI provider is connected.
> Investigations of award changes (ADR-0019) predict what changes for each employee,
> with evidence and an audit trail. They run on a separate local Evidence Desk service
> (built on Speck), with local models only. Milestone 009 (compliance: assessments
> with pinned rules, five finding categories, remediation, reassessment on rule
> change; ADR-0020) and Milestone 010 (progression: structures as rule data,
> eligibility, dates only when determinable, evidence review; ADR-0021) are complete. No real award has been
> published or calculated yet.
> Nothing it produces is legal advice. See [BUILD_STATUS.md](BUILD_STATUS.md).

## Stack
Node.js 22 (ES modules, no web framework) · PostgreSQL 16 (Row Level Security) ·
vanilla HTML/CSS/JS · `node:test` · Docker. One runtime dependency: `pg`.

## Quick start

```sh
npm ci
cp .env.example .env
npm run db:up && npm run migrate
npm run start:api      # http://localhost:3000
npm run start:worker
npm test               # unit + integration + security (needs the database)
```

Full stack in containers: `docker compose up --build`.

Knowledgebase admin console: http://localhost:3000/admin/ (staff roles are granted with
`npm run platform-admin -- grant <email> <role>`; see the local development guide).

## Documentation
* [Architecture overview](docs/architecture/overview.md)
* [Data model and proposed schema](docs/data-model/schema.md)
* [Tenant isolation strategy](docs/security/tenant-isolation.md)
* [Milestone plan](docs/architecture/milestones.md)
* [External dependencies and verification status](docs/architecture/external-dependencies.md)
* [Architectural decisions](docs/decisions/README.md)
* [Local development](docs/operations/local-development.md) · [Database operations](docs/operations/database.md)
* API: [OpenAPI document](docs/api/openapi.json) (also served at `/api/v1/openapi.json`)

## Licence

AwardWise is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).

Data from the Fair Work Commission's Modern Awards Pay Database is used under CC BY 4.0. Source: Fair Work Commission. The figures in [tests/real-awards](tests/real-awards) come from the published text of the Black Coal Mining Industry Award 2020 (MA000001); each case file records its source and retrieval date. All other test data is SYNTHETIC.
