# External dependencies and verification status

Rule: nothing in this list is to be treated as available until it has been
checked against the provider's current documentation **and** terms of use,
and then tested. Statuses are updated as each one is checked.

Status key: ✅ verified and in use · 🔍 to verify (named milestone) · ⛔ verified unavailable/unsuitable

## Runtime and tooling (Milestone 001)

| Dependency | Use | Status |
|---|---|---|
| Node.js 22 LTS | Runtime (`--env-file-if-exists` needs ≥ 22.9) | ✅ v22.14.0 locally; `node:22-alpine` image builds |
| `pg` 8.23.1 | PostgreSQL driver | ✅ installed, exercised by integration tests |
| PostgreSQL 16 | Database (`postgres:16-alpine`; supported upstream to Nov 2028) | ✅ in use; RLS, SKIP LOCKED, gen_random_uuid verified by tests |
| Docker / Compose v2 | Dev and deployment packaging | ✅ stack builds and runs |

## Official legal sources (Milestones 004–005)

| Source | What we hope to use | What must be verified | Status |
|---|---|---|---|
| Fair Work Commission: list of modern awards and award documents | Registry of award identifiers (e.g. MA000xxx), titles, current documents | **Copyright checked 2026-11-24:** the FWC website states the Commonwealth owns copyright and that it is *progressively reviewing* material for Creative Commons licensing. No CC licence is yet confirmed for award texts. Automated fetching of fwc.gov.au pages returned HTTP 403 to our tooling. Need: confirmed reuse terms for award text (or written permission) and a sanctioned retrieval method | 🔍 004 |
| FWC Modern Awards Pay Database (MAPD) API | Structured minimum rates, allowances, penalties by award/classification | **Key issued; awards list verified live 2026-11-25** (see below and [integrations/fair-work-commission](../../integrations/fair-work-commission/README.md)). Still to verify: classification, rate, allowance and penalty operations, historical coverage, rate limits | ✅ 004: awards list ingested live; other operations unverified |
| FWC award documents (HTML/PDF/Word) | Clause text, classification definitions, progression provisions | Formats per award, consolidated vs determination documents, how variations are published, anchors usable for clause references | 🔍 004–005 |
| Federal Register of Legislation (legislation.gov.au) | Fair Work Act 2009, Fair Work Regulations 2009, National Employment Standards | Whether a supported API exists or only web pages/downloads, identifiers for compilations, licence (expected Creative Commons but must be confirmed) | 🔍 004 |
| Fair Work Ombudsman pay guides | Cross-checking extracted rates; independent calculation test cases | **Licence verified 2026-11-24:** FWO material is CC BY-NC 4.0 (non-commercial). It must not be republished in AwardWise. At most it can be an internal verification aid, subject to legal advice | ⛔ for republication |
| Public holidays by state/territory | Public-holiday penalty rules | Authoritative source per jurisdiction (state government gazettes or a government open-data set), coverage of substitute days and part-day holidays | 🔍 006 |
| ABN Lookup (Australian Business Register web services) | Validating employer ABNs | Registration requirement (GUID), terms, rate limits | 🔍 002 (optional) / 011 |

### MAPD API: verified facts (2026-11-24)

Source: [developer.fwc.gov.au](https://developer.fwc.gov.au/) and its [terms of use](https://developer.fwc.gov.au/terms-of-use) (last updated 13 Feb 2023).

* The API exists ("fwc-maapi-v1"), with a developer portal, a status page (api.fwc.gov.au/status), and data dictionaries for awards, classifications, wage allowances, expense allowances and penalties.
* Access requires creating an account and registering (terms cl. 1.1). The FWC announced in 2023 that access is granted after a letter of intent. Whether that is still required must be confirmed during registration.
* **Data licence:** CC BY 4.0, "except that any express term of this agreement prevails" (cl. 2).
* **Restrictions:** no redistribution or sublicensing of *the API*, no framing or mirroring (cl. 1.2). If AwardWise re-supplies the information and a third party claims against the FWC, AwardWise indemnifies the FWC (cl. 6).
* **Precedence:** "If there is an inconsistency between the data and the modern award, the modern award prevails" (cl. 5.1). Updates may lag changes (cl. 5.2). There is no liability, and access can be terminated without notice (cl. 7.1).
* **Design consequences:** MAPD-derived pay components keep a pointer to the preserved API response (`pay_components.source_document_id`) and a clause reference. MAPD data is treated as a structured *aid* that must reconcile with the award text. The re-supply indemnity needs legal review before AwardWise shows MAPD-derived rates to customers.

**Access status (2026-11-24):** the product owner registered on developer.fwc.gov.au, but subscribing to the API product created no subscription, so no key was issued. The FWC's 2023 announcement says access follows a letter of intent, which is consistent with what happened. A letter of intent is being prepared.

**What exists without the key (Milestone 004):** the `fwc_mapd` connector (ADR-0010) uses only the verified facts:
* the server `https://api.fwc.gov.au` (`FWC_MAPD_BASE_URL`);
* the key, sent in the `Ocp-Apim-Subscription-Key` header, read from `FWC_MAPD_SUBSCRIPTION_KEY`, never stored or logged, and never sent to a redirect target.

Staff configure the exact request URL per feed from the portal's documentation. Without a key, MAPD feeds fail permanently with a clear message.

**Key issued (2026-11-25).** Verified the same day, live, outside CI ([details](../../integrations/fair-work-commission/README.md)):
* `GET /api/v1/awards` with `page` and `limit` (maximum 100), and a `_meta` paging object beside `results`;
* no `ETag` or `Last-Modified`, and `Cache-Control: no-store`, so change detection relies on the content hash;
* a full harvest through the connector: 2 pages, 156 awards, preserved as one document, with a repeat run `unchanged`. The key appeared in no database table or stored file.

The connector now follows paging when a response carries `_meta`, and logs each page as its own retrieval with its own hash. All six per-award operations were verified the same day. The `fwc_mapd_award` connector and parser (ADR-0015) retrieve and read a whole award.

**Access block (2026-11-25):** after about 160 requests in one session the API refused the key (403 "AccessDenied") for every request. The subscription's rate limits and quota are not published where we have looked. Requests are now paced (`MAPD_REQUEST_INTERVAL_MS`).

**Still to do:** verify the classification, pay rate, allowance and penalty operations (their paths are not known yet), rate limits and historical coverage. Response bodies stay out of the repository until legal advice on the re-supply indemnity is received.

**Decision (ADR-0025):** the product owner decided on 2026-11-30 not to seek legal advice at this stage ("we are building an app not running a company"; ADR-0025). The MAPD rate type codes were confirmed from the FWC developer portal on 2026-11-30: AD Adult, JN Junior, AP Apprentice, AA Adult apprentice, TN Trainee rates, XT Exited from trainee-ship but not an Adult, CA Cadet. The field is nullable; the portal does not say what null means.

## Payroll and workforce providers (Milestone 013)

No integration will be described as available until it is implemented and
tested against the provider's current API.

The employer chooses a provider from a list (ADR-0037). Sign-in (OAuth 2.0 with PKCE),
encrypted tokens and read-only syncs are shared by all of them; each provider needs
its own adapter, written and tested against its sandbox, and an API client registered
with the redirect address `https://<host>/portal/`. Until then the list shows it as
not available yet.

| Provider | Datasets of interest | What must be verified | Status |
|---|---|---|---|
| Xero (Payroll AU) | Employees, pay runs, payslips, earnings rates, timesheets, leave | Current AU payroll API scope and OAuth 2.0 scopes, app certification/partner requirements, rate limits | 🔍 013 |
| MYOB | Employees, pay history | Which MYOB products expose payroll data via API, and access requirements | 🔍 013 |
| Employment Hero (incl. the former KeyPay payroll platform) | Employees, pay runs, pay categories, timesheets, leave balances | Current API product names and endpoints after the KeyPay rebrand, auth model, partner terms | 🔍 013 |
| Deputy | Rosters, timesheets, employee details | API auth, data available per plan, webhook support | 🔍 013 |
| CSV import (any system) | Pay lines and timesheets, through a column mapping (ADR-0028) | — (we define the canonical fields) | ✅ 013 |

## Platform services (later milestones)

| Service | Use | Notes | Status |
|---|---|---|---|
| S3-compatible object storage | Preserved source documents, evidence files | Abstraction with a filesystem driver for dev; S3 driver needs either a small SigV4 implementation or `@aws-sdk/client-s3` (decide in an ADR) | 🔍 003 |
| Email delivery | Invitations, verification, notifications | Provider-neutral interface built (ADR-0013): `file` driver for development, an SMTP client (STARTTLS / implicit TLS, AUTH PLAIN) tested against a local test server. **No provider chosen or tested yet**; the operator picks an SMTP submission service and reviews its data-handling terms | 🟡 interface ready |
| Billing provider (e.g. Stripe) | Checkout, subscriptions, webhooks | AU GST handling, tax invoices, webhook signature verification | ⏸ 014 set aside |
| AI provider(s) | Extraction assistance, plain-English explanations | Provider abstraction; structured outputs; data-handling terms for personal information (APP 8 cross-border disclosure) | 🔍 005 / 008 |
| Error reporting / monitoring | Production operations | Must support PII scrubbing | 🔍 015 |
