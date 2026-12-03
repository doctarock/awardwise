# AwardWise

**Know your award. Understand your rights. Stay compliant.**

AwardWise is a SaaS platform for Australian employment award interpretation,
employee classification, pay compliance and career progression, built for
both employers and employees.

## Features

**Award knowledgebase**
* Versioned award data: every published version is kept, so a calculation can be reproduced against the rules in force at the time.
* Live ingestion from the Fair Work Commission's Modern Awards Pay Database (MAPD) API: pay rates, penalties and allowances.
* Extraction, validation and quarantine of incoming data, with draft proposals reviewed in a staff admin console.
* Automatic, co-signed publication of rate-only increases.

**Pay calculation (rules engine)**
* Award rules stored as data, not code, with base rule sets generated from MAPD data.
* Exact decimal arithmetic: ordinary hours, weekend and public holiday penalties, casual loading, allowances.
* Every result shows its working and cites the award clause it relies on.
* Refuses to calculate rather than guess when the award data doesn't cover a case.
* Checked against hand-worked cases from a real award (Black Coal Mining Industry Award 2020, MA000001).

**Classification**
* Suggests candidate classifications by comparing an employee's coded duties, qualifications and experience with each award's criteria.
* Optional AI suggestion through any OpenAI-compatible provider, hosted or local (OpenAI, OpenRouter, Ollama, LM Studio, vLLM). It is labelled as AI and never sees names; a person always makes the decision.

**Compliance**
* Assesses pay against the rules in force at the time, sorted into five categories of finding.
* Tracks remediation, and reassesses automatically when the rules change.

**Career progression**
* Pay progression structures stored as rule data.
* Checks eligibility, gives next-step dates only when they can be worked out, and supports evidence review.

**Award change investigations**
* Predicts what an award change means for each employee, with evidence and an audit trail.
* Runs on a separate local service with local models only.

**Employers and employees**
* Each employer's data is kept separate by PostgreSQL row level security.
* Employees are invited by their employer, claim and verify their record, then see their own data.
* Employees can add their own qualifications and evidence, share it, and request changes.
* In-app notifications, plus email through any SMTP provider (SES, Postmark, SendGrid, Mailgun, Resend, Microsoft 365).
* Email verification and password reset.

> **Status:** early development. Milestones 001 to 010 are complete; next is the employer portal (011).
> Only one real award (MA000001) has been checked against hand-worked cases, and no model has been evaluated for classification suggestions.
> Nothing AwardWise produces is legal advice. See [BUILD_STATUS.md](BUILD_STATUS.md).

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
