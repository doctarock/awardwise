# Local development

## Prerequisites
* Node.js ≥ 22.9 (`.nvmrc` pins 22)
* Docker Desktop / Docker Engine with Compose v2

## First run

```sh
npm ci
cp .env.example .env          # development defaults; never commit .env
npm run db:up                 # Postgres 16 on 127.0.0.1:5432 (creates roles + awardwise_test DB on first start)
npm run migrate               # apply migrations as the schema owner
npm run start:api             # http://localhost:3000
npm run start:worker          # in a second terminal
```

Or run everything in containers: `docker compose up --build`.

Use `npm run dev:api` / `npm run dev:worker` to restart on file changes (`node --watch`).

## Tests

```sh
npm run test:unit             # no database needed
npm run test:integration      # needs Postgres; uses (and wipes) awardwise_test
npm run test:security         # tenant-isolation and route-catalogue suites (needs Postgres)
npm test                      # all three (backup tests use pg_dump from the PATH or the Postgres container)
npm run check                 # syntax-check every .js file
```

Integration tests fail rather than skip when the database settings are
missing. The helper refuses to touch a database whose name doesn't end in
`_test`.

## Automatic tests

GitHub Actions runs `.github/workflows/ci.yml` on every push to `main` and every pull request:

* **Tests:** known vulnerabilities in dependencies, syntax, then the unit, integration and security suites against PostgreSQL 16.
* **Containers:** builds the images, migrates an empty database, starts the API and worker, then makes a backup and rehearses restoring it.

It uses no secrets and calls no live services. The real-award checks (`npm run verify:real-awards`) are not part of it, because they need real data in the database. A newly reported vulnerability in a dependency fails the run even when the change did not cause it.

Actions are pinned to a commit. To update one, take the commit of its new release and change the version in the comment beside it.

## Monitoring

The staff console's **Operations** page (platform administrators) shows workers, queues, jobs that gave up and error reports. To try the uptime check, set `MONITOR_TOKEN` (32+ characters) and request `/health/checks` with `Authorization: Bearer <token>`. See [monitoring](monitoring.md).

## Two-step verification

To turn it on (Account → Two-step verification), set `MFA_ENCRYPTION_KEY` in `.env`:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Staff pages need it: a staff account must turn it on and sign in with a code before `/admin/` opens. On a development machine you can set `MFA_REQUIRE_STAFF=false` instead (refused in production). Someone who has lost their phone and recovery codes can be reset with `npm run platform-admin -- reset-second-factor someone@example.test`. See [ADR-0032](../decisions/0032-two-step-verification.md).

## Encrypted payroll uploads and evidence files

Set `DATA_ENCRYPTION_KEY` in `.env` (made the same way) to store payroll uploads and evidence files encrypted, as production does. Without it they are stored as plain bytes. Those stored before the key was set, or under a previous key listed in `DATA_ENCRYPTION_PREVIOUS_KEYS`, are encrypted with `npm run platform-admin -- encrypt-stored-data` (it reads `STORAGE_PATH` for the evidence files). See [ADR-0034](../decisions/0034-encryption-at-rest.md).

## Staff (platform administrator) roles

The knowledgebase admin console is at http://localhost:3000/admin/. Staff roles are granted only by an operator with schema-owner credentials:

```sh
npm run platform-admin -- grant someone@example.test kb_editor      # or kb_publisher, platform_admin
npm run platform-admin -- revoke someone@example.test
npm run platform-admin -- list
```

Publishing needs a `kb_publisher` (or `platform_admin`) who did not submit the version, so two staff accounts are needed to complete the workflow locally. Preserved documents are stored under `STORAGE_PATH` (default `./var/storage`, git-ignored).
The containerised API uses the `storage` Docker volume instead. Both modes share the dev
database, so a document uploaded while running on the host reports "stored document missing" when
viewed through the container (and vice versa). Use one mode consistently, or reset with `docker compose down -v`.

## Source ingestion (Milestone 004)

The worker retrieves documents for enabled feeds (admin console → **Ingestion**). Nothing is retrieved until you allow hosts:

```sh
# .env
INGEST_ALLOWED_HOSTS=www.example.gov.au      # exact hosts, comma-separated; include :port if non-default
FWC_MAPD_SUBSCRIPTION_KEY=                    # the key from developer.fwc.gov.au; never commit or paste it elsewhere
```

**Live MAPD check (operator, never in CI):** `node --env-file=.env scripts/mapd-live-check.js [feed-key] [request-url]` creates the `fwc-mapd` source and a *disabled* feed (default `https://api.fwc.gov.au/api/v1/awards`). It then runs one check through the worker's handler on the `operator` queue, which no worker claims, and prints a summary of each page request. It never prints the key or record contents. Verified operations are listed in `integrations/fair-work-commission/README.md`.

* A feed can be enabled only after its source has a **terms reviewed on** date.
* Feeds are checked on their interval. **Check now** queues an immediate check. Every request is listed on the run page.
* Changed content opens an item in **Changes awaiting review**.
* For local experiments with a plain-http test server, set `INGEST_ALLOW_INSECURE_HTTP=true` (rejected in production).
* The API and worker must share `STORAGE_PATH`. In containers both mount the `storage` volume.
* Tests never touch the network. They use a local fixture server (`tests/helpers/fixture-server.js`).
* MAPD requests within one check are spaced by `MAPD_REQUEST_INTERVAL_MS` (default 1000). The API has blocked a key after heavy use, so do not lower it without knowing the subscription's limits.

## Extraction (Milestone 005)

* On a source page, **Extract** a preserved document with a parser, or set **Extract changes with** on a feed so every detected change is extracted automatically.
* The only parser so far reads AwardWise's own format (`awardwise.kb-content` v1; see `tests/fixtures/parsers/awardwise_content_json/synthetic-award-v1.input.json`, which is SYNTHETIC).
* Extractions awaiting a decision are listed on the Ingestion page. Quarantined ones need a release note; ready ones can become a draft version, which then goes through normal review and publication.
* `INGEST_RATE_REVIEW_PERCENT` (default 10) sets the increase above which a rate change is quarantined.
* **Automatic publication** (ADR-0012): on an instrument page, a publisher creates a co-signed policy for one feed, and a *different* publisher approves it. Locally you need two publisher accounts (`npm run platform-admin -- grant <email> kb_publisher`). The first version of an instrument is always published by people. After that, rate-only increases within the band, retrieved by that feed with no validation issues, are published by the worker. The reasons for any refusal are shown on the extraction page.
* Parser output is pinned by regression fixtures.
* **Real-award verification** (ADR-0024): `npm run verify:real-awards` checks the hand-worked cases in `tests/real-awards/` against the published versions and rule sets in your database, read-only. An instrument that is not in the database is skipped.
* **Employees and employers** (ADR-0014): on `/account/`, an organisation member opens their organisation (header link), invites an employee record by email, and another member verifies the claim. The invited person accepts from the emailed link (in `var/mail/`), then sees **Employers** (their record, correction requests, leave) and **My records** (qualifications, evidence upload and sharing). Evidence files go to `STORAGE_PATH` under `evidence/`.
* **Email and notifications** (ADR-0013): set `MAIL_DRIVER=file` and `MAIL_FROM=AwardWise <no-reply@awardwise.localhost>` in `.env`. The worker then writes every email (verification and reset links, notification emails) as an `.eml` file under `var/mail/`; open one in a mail client, or read the link in the text. Make sure `WORKER_QUEUES` includes `notify` (the default is `default,notify`). The notification board is at `/account/#/notifications` for everyone, and under **Notifications** in the staff console. To try SMTP locally, point `MAIL_SMTP_*` at a mail catcher (with `MAIL_SMTP_TLS=none` and no credentials; production refuses both `file` and `none`). After an intended parser change, bump its version and run `UPDATE_PARSER_FIXTURES=1 npm run test:unit`, then review the diff.

## Useful endpoints
* `GET /health/live`, `GET /health/ready`
* `GET /api/v1`, `GET /api/v1/openapi.json`

## Resetting the dev database

```sh
docker compose down -v        # deletes the pgdata volume
npm run db:up && npm run migrate
```

## Port clash
If 5432 is taken, set `POSTGRES_PORT=5433` in your shell before `docker compose up`, and update the URLs in `.env`.

## Investigations of award changes (ADR-0019)

Investigations run on a separate, local service: Evidence Desk, built on Speck, in its own repository (branch `awardwise-investigation-service`).

1. In the Evidence Desk repository, start the service with a random token of at least 32 characters:
   ```sh
   AWARDWISE_SERVICE_TOKEN=<token> REASONER=rules npm run awardwise:service    # listens on 127.0.0.1:4330
   ```
   For a local model, use `REASONER=nemotron MODEL_PROVIDER=ollama NEMOTRON_MODEL=<tag>`. Hosted providers are refused.
2. In AwardWise's `.env`, set `INVESTIGATION_SERVICE_URL=http://127.0.0.1:4330` and `INVESTIGATION_SERVICE_TOKEN=<the same token>`. Make sure `WORKER_QUEUES` includes `investigate`.
3. Investigations then start on their own when:
   * a version is published;
   * a draft passes validation;
   * a classification is confirmed;
   * an employer requests one;
   * an employee asks a question.

   Findings are under `/api/v1/organisations/:orgId/investigations` and `/api/v1/me/investigations`.

Without the service URL, each run is recorded as `not_configured` with its compiled input, and nothing is sent.
