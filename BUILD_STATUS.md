# AwardWise build status

_Last updated: 2026-12-18 (Milestone 015: closing an account, ADR-0029; backups, ADR-0030; automatic tests; monitoring, ADR-0031; Milestone 014 set aside)_

## Milestones

### ✅ Milestone 001 — Foundation
Config validation, redacting JSON logger, `node:http` pipeline, health/readiness, forward-only checksummed migrations, unprivileged app role, Postgres job queue and transactional outbox, worker, Docker, OpenAPI, ADRs 0001–0006.

### ✅ Milestone 002 — Database and tenancy
Global identity separate from employer records, sessions and authentication (ADR-0008), organisations, memberships, roles and permissions, workplaces, employee records, employments, audit events and row history, RLS on every domain table with a pinned SECURITY DEFINER allow-list (ADR-0007), declarative route protection.

### ✅ Milestone 003 — Knowledgebase
* **Official source investigation** (recorded in [external-dependencies.md](docs/architecture/external-dependencies.md)):
  * The FWC MAPD API exists. Its data is CC BY 4.0, subject to terms that bar redistributing the API itself and require indemnifying the FWC on re-supply. Access needs registration.
  * FWC website and award text licensing is still under review by the FWC.
  * FWO pay guides are CC BY-NC (non-commercial).
* **Migration `0003_knowledgebase`:**
  * Source registry with licence, terms and synthetic flag.
  * Append-only, content-addressed source documents.
  * Instruments with stable identity, and effective-dated instrument versions with commencement basis.
  * Clauses (database-computed content hash; `not_captured` status), definitions, cross-references, classifications, and pay components (decimal amounts or percentages, optional sub-ranges, clause citation required).
  * Staff roles (`identity.platform_admins`).
* **Integrity enforced in the database (ADR-0009):**
  * Content is editable only in draft; published versions are immutable (including for the schema owner).
  * Lifecycle draft → in_review → published → superseded / withdrawn.
  * Publisher role and four eyes required for publication.
  * Exclusion constraint against overlapping versions.
  * Withdrawal is terminal and preserves content.
* **Historical queries:** `kb.version_as_at(instrument, date, known_at)` (bitemporal) and `kb.pay_components_as_at`.
* **Object storage abstraction** with a filesystem driver: content-addressed, idempotent, refuses to overwrite.
* **API:**
  * User routes: instruments, version history, as-at, version content, compare, source document metadata and content (sandboxed CSP).
  * Staff routes under `/api/v1/admin`: sources, document upload (dedupe, type allowlist, PDF signature check), instruments, draft versions, content replacement (strict validation, decimal-string money), submit, return, publish, withdraw, platform audit log.
  * The admin API is invisible (404) to non-staff.
* **Admin console** (`/admin/`, vanilla JS, strict CSP, no `innerHTML`): sources and documents, instruments, versions, side-by-side original source and extracted content, version comparison, JSON content import, workflow actions, audit log.
* **CLI:** `npm run platform-admin -- grant|revoke|list` (owner credentials, audited).
* `KB_ALLOW_SYNTHETIC` must be false in production (enforced at startup).

### ✅ Milestone 004 — Source ingestion
**Done (everything that does not need external access):**
* **Migration `0004_ingestion`:**
  * `ingest.feeds`, `ingest.runs`, `ingest.retrievals` (append-only request log) and `ingest.changes` (review queue).
  * A feed can only be enabled once its source's terms of use have been reviewed (trigger).
* **System actor (ADR-0010):**
  * The worker writes as the NOLOGIN role `awardwise_ingest`. It is assumable by the app role but **not inherited** (PG16 `INHERIT FALSE`).
  * Its privileges are pinned: no tenant, identity, audit or knowledgebase-content access. It inserts documents only for sources with a feed.
* **Retrieval** (`packages/ingest`):
  * Conditional requests (ETag / Last-Modified → 304).
  * SHA-256 dedupe (same bytes → no new document; a revert reuses the earlier document).
  * Content-addressed preservation in `kb.source_documents`.
  * Bounded size, time and redirects; media-type allow-list with PDF and JSON checks.
  * Honest User-Agent.
* **Outbound request policy:**
  * https only (http only with a dev flag that production rejects).
  * Exact host allow-list `INGEST_ALLOWED_HOSTS`, empty by default.
  * No credentials in URLs; every redirect re-checked.
* **Failure handling:**
  * Network, 408/425/429 and 5xx failures are retried, honouring `Retry-After` (the job queue now supports `retryAfterMs`).
  * Other 4xx, policy, type and size failures are permanent.
  * Every attempt is logged.
  * Concurrent checks of one feed are refused, and abandoned runs are closed.
  * Re-running a succeeded job does nothing.
* **Change detection:**
  * Initial, content or format-only (canonical JSON). Line statistics with a short sample.
  * An `ingest.change_detected` outbox event is emitted for each change.
  * Staff acknowledge or dismiss changes; review is one-way and the reviewer is stamped by the database.
* **Scheduling:** the worker runtime gained periodic tasks. Due feeds are enqueued exactly once (SKIP LOCKED plus an idempotency key).
* **Connectors:**
  * `http_document`.
  * `fwc_mapd`: header key from `FWC_MAPD_SUBSCRIPTION_KEY`, never stored or logged, no redirects. Follows the API's paging (verified live 2026-11-25) and preserves the pages as one document, with one retrieval per page.
* **Staff API** under `/api/v1/admin/ingest`:
  * Connectors, feeds (create, update, enable, disable), check now, runs with retrievals, the change queue with acknowledge and dismiss.
  * New staff permissions `ingest.read`, `ingest.review` and `ingest.manage`.
  * Audited, documented in OpenAPI (53 paths, v0.4.0).
* **Admin console:** Ingestion overview (review queue, feeds, new feed), feed page, run page (every request), change page (previous and new document side by side).
* Shared document rules moved to `packages/knowledgebase/src/documents.js`. Staff uploads now also reject invalid JSON.

**First real source (2026-11-25):** the key was issued. `GET /api/v1/awards` was verified against the portal's documentation and live (see [integrations/fair-work-commission](integrations/fair-work-commission/README.md)). `scripts/mapd-live-check.js` harvested it through the connector: 2 pages, 156 awards, one preserved document, and a repeat run `unchanged`. The key was found in no table and no stored file. The feed (`fwc-mapd-awards`) is **disabled**, so nothing is scheduled until the product owner decides.

**Not done:**
* The six per-award MAPD operations (award, classifications, pay rates, wage and expense allowances, penalties) were documented and verified live the same day. The sample award's penalties were harvested in full: 41 pages, 2.1 MB. The MAPD "Documentation Guide" (rate type codes) has not been seen.
* fwc.gov.au award documents still lack confirmed reuse terms and a sanctioned retrieval method.
* MAPD rate limits and historical coverage are unknown.

### ✅ Milestone 005 — Extraction and validation (live MA000001 extracted and published, unreviewed)
Started ahead of order while 004 waits for external access. Decisions in [ADR-0011](docs/decisions/0011-extraction-and-validation.md).

**Done:**
* **Migration `0005_extraction`:**
  * `ingest.extractions` with a database-enforced lifecycle (`ingest.guard_extraction`): pending → failed | quarantined | ready; quarantined → ready (release with a note) | rejected; ready → proposed | rejected.
  * Only the ingest role records a result, and only once. Decisions need a staff user context and are stamped. A proposal must cite a draft of the same document.
  * `ingest.feeds.parser`: a feed can name a parser to run on every detected change.
  * The ingest role now reads instruments and, through RLS, **published** versions and content only (never drafts). It still writes no knowledgebase content.
* **Parser registry** (`packages/ingest/src/parsers`): pure, deterministic, named and versioned. Every extraction records the parser version.
  * First parser: `awardwise_content_json` 1.0.0, which reads AwardWise's own `awardwise.kb-content` format (not an official source format).
  * **Regression fixtures** in `tests/fixtures/parsers` (SYNTHETIC) pin exact outputs, parse errors and content problems.
* **Extraction jobs** (worker, ingest role):
  * `ingest.extract`, requested by staff for any preserved document.
  * `ingest.extract_change`, subscribed to `ingest.change_detected`.
  * Stored bytes are verified against their SHA-256 before parsing.
  * Document problems (unreadable format, invalid content, missing or corrupt bytes) are recorded as failed and not retried. Infrastructure errors are retried.
  * An `ingest.extraction_completed` outbox event is emitted.
* **Validation** (`packages/ingest/src/validation.js`, pure): issues of severity error, quarantine or warning.
  * The same rules as a staff import and as draft submission.
  * Synthetic mismatch; unknown or revoked instrument; start date not after the latest published version; zero minimum rates; rates falling with level (warning).
  * Against the published version in effect on the start date: decreases, increases above `INGEST_RATE_REVIEW_PERCENT` (default 10), removed components or classifications, redefined components.
  * Exact decimal arithmetic (BigInt fixed point).
* **Comparison and change class:** initial, identical, rate_only or structural, with a list of exact rate changes. Extracted and stored content compare equal (same 4-place decimals, same clause hash as the database).
* **Draft proposal:** a ready extraction becomes a DRAFT version (provenance: extraction, parser version, output hash, document hash) only when a staff member with `kb.edit` asks. It is refused if the published knowledgebase changed since validation. Publication stays four-eyes.
* **Co-signed automatic publication of rate-only increases** ([ADR-0012](docs/decisions/0012-co-signed-automatic-publication.md), migration `0006_publication_policies`; design chosen by the product owner):
  * `kb.publication_policies` for one instrument and one feed: a band (≤ the review threshold) and at most 366 days. One publisher creates a policy and a **different publisher approves it** (enforced by the database). Terms are immutable; any staff member can revoke (final). Approving a renewal replaces the active policy.
  * `kb.auto_publish()` is a SECURITY DEFINER function owned by the NOLOGIN role `awardwise_autopublish`, which nobody can assume. Only the worker may call it. It **re-verifies in SQL** that nothing but rates changed, that no rate fell and every increase is within the band, that the document was retrieved by the feed (never a staff upload), that there are no issues (even warnings), and that a published open-ended version precedes it. Only then does it publish and supersede the previous version.
  * The first version of an instrument is always published by people.
  * Every automatic publication records the policy (with its creator and approver), the extraction, the parser version and the document hash, plus a system audit event and a `kb.version_auto_published` outbox event. Refusals are recorded on the extraction with their reasons.
  * Console: a policies section on instrument pages (create, approve with confirmation, revoke), the decision on extraction pages, and an "auto published" note on version pages.
* **Staff API** under `/api/v1/admin/ingest`: parsers, extractions (list, request, get, output, diff, release, reject, propose). Audited. Policies under `/api/v1/admin/publication-policies`. OpenAPI v0.6.0, 64 paths.
* **Admin console:**
  * Extraction page: issues by severity, rate-change table, full comparison, original document beside the extracted output, release/reject/propose.
  * "Extractions awaiting a decision" on the Ingestion page; **Extract** on source documents; parser setting on feeds; a provenance link on version pages.

**First official-format parser (2026-11-25, [ADR-0015](docs/decisions/0015-mapd-award-bundles-and-parser.md), migration `0010_mapd_award_bundles`):**
* **Connector `fwc_mapd_award`:** one feed per award retrieves the six MAPD operations, each paged. Requests are paced by `MAPD_REQUEST_INTERVAL_MS` (default 1000 ms). Every page is logged with its hash, and the six are preserved as one bundle containing the API's exact bytes.
* **Parser `fwc_mapd_award` 1.0.0:** drafts the latest published year.
  * Numbers are read as their exact text.
  * Phased changes and carry-overs are dated.
  * Allowances whose payment wording is not a structured basis get the new basis **`as_stated`**: the wording is required, and the amount is never applied automatically.
  * Penalties are a percentage of the base rate (verified from the data).
  * Rate type codes are kept, not interpreted. Anything unrecognised fails the parse with the field named.
* **Dry run on real data** (local, no API calls): the preserved MA000001 award, classifications, pay rates and allowances, with an empty penalties part because penalties could not be retrieved. Result: 161 classifications, 266 minimum rates and 23 allowances (12 `as_stated`). No content errors. Three warnings: two group-heading classifications without rates, and clause text not captured. One malformed MAPD clause number (`B.2.1*_Formatted`) fell back to `fwc-clause-22929`.
* **Tests:**
  * 4 SYNTHETIC regression cases in the verified layout;
  * an end-to-end feed → bundle → extraction test against a local stand-in, including pacing;
  * connector, content and database checks for `as_stated`;
  * 7 mutation checks, all caught.
* The admin console shows `as_stated` amounts as "(as stated)". Connectors carry a label. OpenAPI is at v0.9.0.

**Live run (2026-11-26):**
* **Access:** the API accepted the key again; one `limit=1` request returned 200.
* **The harvest:** `fwc-mapd-award-ma000001` took **132 requests**, all 200, at 1 per second (22 s of network time), and preserved a 6.9 MB bundle. Penalties alone are 93 pages.
* **A request cap:** `MAPD_MAX_REQUESTS_PER_CHECK` (default 150) stops a check before the roughly 160 requests after which the key was blocked. It fails clearly and stores nothing (tested).
* **Real data made the parser refuse twice, as designed.** It now handles both exactly (version **1.1.0**):
  * Percentages such as `"330.0000000000"`: extra decimal places are accepted only when all zeros (exact); `"250.00001"` is still refused.
  * A `penalty_fixed_id` is a penalty *definition* with one row per base pay rate. Components are now keyed per penalty and base rate. In MA000001 there are 1,524 such pairs, 16 pairs of rows identical even in their version stamp (merged), and no conflicting rows; a conflict would be refused, naming the rows.
  * Both behaviours have SYNTHETIC regression cases.
* **The extraction** (requested as the dev "Demo Owner" editor) is **ready**:
  * 161 classifications and 1,813 components (266 minimum rates, 23 allowances of which 12 are `as_stated`, and 1,524 penalties, all linked to a classification); 48 clauses (text not captured);
  * effective 2026-07-01; no errors.
  * Warnings: the instrument MA000001 does not exist yet; two group-heading classifications have no rate; clause text is not captured; and "rate lower than a lower level", because MAPD's level numbers restart in each classification group, so this is a review hint.

**Unreviewed publication (ADR-0022, 2026-11-26).** The product owner decided review must not block. Officially retrieved data is now published at once, flagged **unreviewed**, and a publisher reviews it afterwards:
* `kb.auto_publish()` takes every ready or quarantined extraction of an automatically retrieved document, creates the instrument when it is missing, and publishes. Under an active co-signed policy a qualifying rate-only increase is published as reviewed (ADR-0012). Staff uploads still need four eyes.
* The commencement basis may stay unknown while unreviewed (MAPD does not state it); the reviewer sets it.
* `POST /admin/versions/:id/review` (publishers only, stamped by the database, final). It is the only change a published version accepts besides supersession and withdrawal.
* The flag is shown live on version pages, calculations, compliance assessments, classification and progression (`kbReviewStatus`), and in staff notifications.
* **MA000001 in dev:** re-extracted, and published as `FWC MAPD 2026` (effective 2026-07-01), unreviewed, 1,813 components. The instrument was created automatically. The first extraction was rejected as superseded.

**Not done:**
* **Review MA000001** (optional, not blocking): admin console → the version page → set the commencement basis from the award text and mark it reviewed.
* Passing the unreviewed flag to the Evidence Desk (investigations): it changes the service contract.
* Importing history (2015 onwards) as superseded versions.
* Award text (HTML, XML or PDF) parsers: blocked on reuse terms. PDF parsing (needs a justified dependency).

Milestone 005 is closed: one live bundle was retrieved, extracted and published (unreviewed, per ADR-0022).

### ✅ Milestone 006 — Rules engine (real-award verification: ADR-0024)
Decisions in [ADR-0016](docs/decisions/0016-decimal-arithmetic.md) (arithmetic) and [ADR-0017](docs/decisions/0017-rules-engine.md) (engine). Migration `0011_rule_sets`. Package `packages/rules`.

**Done:**
* **Decimal arithmetic** (`decimal.js`): scaled BigInt with no dependency. Addition and multiplication are exact. The only inexact operation is a division that names its decimal places and rounding mode (half up, half even, down, up). Money is never a JavaScript number.
* **Rule sets as data** (`kb.rule_sets`, format `awardwise.rules/1`):
  * The rules cover: the ordinary rate (hourly, or weekly ÷ a divisor with stated rounding), line rounding, casual loading, penalties (days, public holidays, time windows, unique priorities), overtime (a daily threshold and tiers), minimum engagement, and claim-triggered allowances.
  * Rules reference knowledgebase **component keys** and cite clauses. They never contain amounts or percentages, so annual rate updates need no rule change.
  * Validation reports every problem and refuses ambiguity: duplicate priorities, two overtime rules for one employment type, windows crossing midnight, and fields such as a stray `hourlyRate`.
  * **Lifecycle:** draft → review → published by a different publisher → superseded or withdrawn. It is enforced by database guards (immutable once published, even for the schema owner), with no overlapping published rule sets and bitemporal `kb.rule_set_as_at()`. The definition hash is always computed by the database.
* **Evaluator** (`evaluate.js`): a pure, deterministic function from shifts to pay lines.
  * It covers ordinary time, penalties (split at midnight and at windows; the highest priority wins), overtime tiers, casual loading (stated per rule as `included` or `additional`), minimum-engagement top-ups, and allowances per occasion, km, shift, day, week or hour.
  * Component sub-ranges (phased changes) are respected.
  * It refuses rather than guessing, with a named reason: `as_stated` allowances, missing or ambiguous rates, components not in effect, uncited clauses, periods spanning a change.
* **Generated base rules (ADR-0023, 2026-11-27):** every newly published version gets a rule set generated from its own data, published **unreviewed**.
  * **What it reads:** hourly ordinary rates; whole-day ordinary-time penalties (Saturday, Sunday, public holiday) as per-classification **families**; structured allowances with claim codes.
  * **Gaps:** anything else is recorded with its reason. Ordinary-time gaps on known days (e.g. "Saturday - First 4 hours", casual pay without a casual loading) make calculations **refuse** those days (`rule_not_modelled`) instead of paying the ordinary rate.
  * **Engine 1.1.0:** adds `componentFamily` and `notModelled`; the outputs of existing cases are unchanged. **1.2.0** (ADR-0024): where a period carries family rules but none covers the classification, the calculation refuses (`component_family_missing`) instead of paying ordinary time.
  * **Publishing:** the database function `kb.publish_generated_rule_set()` checks every reference and that there are no amounts. People's rules always win, and publishing them for the same date replaces the generated set.
  * **Review:** publishers review afterwards. Calculations and compliance assessments carry `ruleSetReviewStatus`.
  * **Console:** the instrument page lists rule sets; a rule set page shows the rules, refusals, assumptions and gaps, with the review form.
  * **MA000001 in dev:** 4 penalty rules (Sunday and public holiday for production and engineering, and for staff), 11 allowances, 9 refusals, 99 penalty and 12 allowance gaps, and 54 classifications without an hourly rate. A Monday and Sunday shift for `fwc-1` gives 249.20 + 498.40; a Saturday shift is refused with the reason.
* **Explanation:** each line carries its rule, clauses, component (key and start date), minutes or quantity, rate, percentage, formula and rounded amount. The trace records each rate derivation, shift split and time segment (with the candidate rules and the one applied).
* **Reproducibility:** results carry the engine version and the definition, content and input hashes, and nothing from the run itself. Identical inputs give byte-identical canonical JSON, and a committed snapshot of every case's full result guards against silent changes.
* **Staff API** under `/api/v1/admin`: rule sets (list, create, get, edit, submit, return, publish, withdraw), evaluation with a given rule set (e.g. a draft), and evaluation with what is published. Audited. OpenAPI v0.10.0, 110 paths. Evaluation is side-effect free, but as a POST it is gated by `kb.edit` (route catalogue invariant).

**Verification:**
* **17 SYNTHETIC cases** (`tests/fixtures/rules/cases.json`), each with a hand-worked calculation recorded with the case, independent of the engine:
  * 11 calculations: overtime and its tiers, a shift across midnight into Saturday, casual loading included or additional, minimum engagement, public holidays (including one on a Saturday), weekly-rate rounding, allowances over a week, and a phased penalty change;
  * 6 refusals.
* **Every case passed on its first run.** The cases run in the unit suite, and again through the API against a published knowledgebase version, where they produced identical results.
* **Mutation checks:**
  * 8 engine mutations. 7 were caught at first. "Lowest priority wins" was missed because no case had competing penalties; the public-holiday-on-a-Saturday case was added and now catches it.
  * A defect found by a unit test and fixed: an unknown rounding mode was accepted whenever a division was exact.
* **Security tests** (7): drafts are invisible to users; only staff write; drafts only, in the rules format; the hash cannot be forged; four eyes; immutability, including for the owner, and no DELETE; no overlaps; as-at ignores drafts and respects "known at".

* **Real award (ADR-0024, 2026-11-27):** 10 MA000001 cases in `tests/real-awards/MA000001.cases.json`.
  * **Source:** expected values worked out by hand from the FWC consolidated award text (amendments to 1 July 2026, PR799282 and PR799439), with clause numbers and a cross-check against Schedules C and D. The FWO pay guide was not used (CC BY-NC, and the page timed out).
  * **Running them:** `npm run verify:real-awards` runs them read-only against real data in the database. They are not in CI, because real MAPD data is not committed (ADR-0015).
  * **Result:** all 10 match. 7 calculate correctly: ordinary, Sunday and public holiday (300%) for production and engineering; part-time Sunday; a week with water money and the tool allowance; staff weekday. 3 refuse, each recording the pay the award gives: Saturday; casual production and engineering; staff Sunday and public holiday.
  * **Defects found:** the first run found two silent underpayments, both fixed by engine 1.2.0.
    * Casual weekday paid 249.20 instead of 311.50.
    * Staff Sunday paid 267.12 instead of 534.24. MAPD lists staff Group A twice, with the rate on one and the penalties on the other.
  * **Mutation check:** disabling the new refusal fails 2 unit tests.

**Not done:**
* **Staff weekend and holiday pay for MA000001 is refused** until the duplicate staff classifications in MAPD are linked by people's rules or a confirmed explanation.
* **Not detectable per shift:** shift workers on Sundays and overtime are gaps, not refusals.
* Not modelled (ADR-0017): weekly or roster overtime, all-purpose allowances in the base rate, junior and apprentice percentages, breaks between shifts, shift allowances, time zones and daylight saving.

### ✅ Milestone 008 — Classification (AI provider: ADR-0025)
Decisions in [ADR-0018](docs/decisions/0018-classification.md). Migration `0012_classification`. Packages `packages/classification` and `packages/ai`.

**Done:**
* **Structured criteria as rule data:** an optional `classification` section in rule sets.
  * Catalogues: duties (with clauses) and qualifications.
  * Requirements per classification, each citing a clause: duties `anyOf` / `allOf`, qualification `anyOf`, experience `minMonths`.
  * Validated: catalogued codes only, no duplicates, exactly one of anyOf or allOf.
* **Candidate generation** (pure, deterministic, hashed):
  * coded facts, where an absent fact is unknown, never false;
  * outcomes `meets`, `possible` or `does_not_meet`, each listing satisfied, unsatisfied and unknown requirements with clauses;
  * a ranking aid; an `ambiguous` flag; missing facts and unassessed classifications reported;
  * criteria checked against the version.
* **Requests and decisions** (schema `classification`, RLS per organisation):
  * Requests pin the facts, the assessment, the rule set and the version, and cannot be changed.
  * Decisions — confirmed (with a classification and start date), rejected, or needs evidence — are made only by a signed-in person. The database stamps the decider, refuses an unassessed classification, requires a reason for one not fully met, and keeps a snapshot.
  * Decisions are append-only; requests close only through a decision. System roles have no access.
  * Permissions `classification.read` and `classification.manage`.
* **AI suggestions** (ADR-0018):
  * A provider interface that sends only coded facts and criteria.
  * Strict output validation: an assessed classification, a rationale and cited clauses, with no extra fields.
  * Stored as `ai_suggestion` (database CHECK), never linked to decisions.
  * **No provider is integrated** (`AI_PROVIDER=none`), so the route answers 409.
* **API** under `/api/v1/organisations/:orgId`: assess (nothing stored), requests (list, create, get with decision history and suggestions, withdraw), decisions, AI suggestions. Audited. OpenAPI v0.11.0, 116 paths.

**Verification:**
* **Unit (13):**
  * one met; several met (ambiguous); nothing stated (ambiguous, missing facts named);
  * duties not stated means unknown for every classification;
  * an empty list versus an absent fact;
  * unassessed classifications; invalid facts and criteria; determinism;
  * criteria validation; the provider's view of the data; AI output validation.
* **Integration (8),** end to end through the API, staff and employer:
  * ambiguity shown and nothing stored on assessment;
  * a pinned request with no decision until a person acts;
  * read-only roles and other organisations refused;
  * AI unavailable (409); a test-provider suggestion labelled and leaving the request undecided;
  * needs evidence, then confirm with a reason;
  * history and audit; withdraw and filters.
* **Security (6, plus the tenant-isolation suite now covering the `classification` schema):**
  * no decision without a person, and the decider cannot be supplied;
  * only assessed classifications, with a reason when not met;
  * append-only decisions and suggestions;
  * fixed facts and assessment (even for the owner), and closing only through a decision;
  * the AI label is enforced and a person is required;
  * system roles are refused.
* **Mutation checks:** 8 (generator, AI validation and three database guards). 7 were caught at first. "Duties not stated treated as not performed" was missed; a test was added and now catches it.

* **AI provider (ADR-0025, 2026-11-30):** `AI_PROVIDER=openai_compatible` connects any server with the OpenAI Chat Completions API (OpenAI, OpenRouter, Ollama, LM Studio, vLLM), set by `AI_BASE_URL`, `AI_MODEL` and the secret `AI_API_KEY`.
  * Temperature 0 and JSON mode (`AI_RESPONSE_FORMAT=none` for servers without it); a ``` fence is tolerated. The answer still passes the same validation, and is stored labelled.
  * Plain http only for loopback or private addresses; no credentials in the URL; no redirects; a timeout (`AI_TIMEOUT_MS`).
  * Failures answer 502 `ai_provider_failed` and never include the key or the provider's error text.
  * **Tests:** 6 unit tests against a local imitation server (request shape, key handling, errors, timeout, fences, configuration).

**Not done:**
* **No model has been run** against classification cases. Which model, hosted or local, is a deployment setting.
* **Real classification criteria** for any award, which have to be written from the award text and published by four eyes.
* **Effective-dated employment terms** (with Milestone 009); progression (010); employer screens (011).

### ✅ Milestone 010 — Progression
Decisions in [ADR-0021](docs/decisions/0021-progression.md). Migration `0015_progression`. Package `packages/progression`.

**Done:**
* **Structures as rule data:** an optional `progression` section in rule sets. Paths go from one classification to another, and every path and requirement cites a clause. The mechanisms are `service_at_level`, `service_with_employer`, `qualification` (catalogued codes) and `competency`. The validator refuses requirements without a clause, unknown mechanisms and uncatalogued codes.
* **Eligibility** (pure, hashed): each requirement is satisfied, unsatisfied or unknown, with its clause, evidence and explanation.
  * Absent evidence is unknown, never unsatisfied.
  * Path status: eligible, not yet, unknown or not eligible.
  * Clauses or classifications missing from the version are refused ("no invented requirements").
* **Estimated dates only when determinable:** only when every requirement that is not time-based is met; otherwise the reason names what is open.
* **Evidence reviews** (`progression.reviews`):
  * append-only, the latest counts; accepted, rejected or more needed (a note unless accepted);
  * reviewer and time stamped by the database; optionally the employee's own effective share over a verified link;
  * only qualification and competency requirements; audited; the employee can read their own.
* **API:** `GET /organisations/:orgId/employments/:id/progression?asAt` and `POST …/progression/reviews` (classification permissions). OpenAPI v0.14.0, 135 paths.

**Verification:**
* **Unit (13):** each mechanism, its edge cases and the estimate rules; the latest review counting; "no invented requirements" in the definition, against the version and in the output; determinism.
* **Integration (5):**
  * paths with clauses, and no date while unknown;
  * the employee records a coded qualification, uploads and shares evidence, and the employer accepts it: the date becomes determinable (2027-01-01) and the path is eligible on that date;
  * a competency rejected, then accepted;
  * refusals for time requirements, invented requirements and a withdrawn share;
  * no classification gives a 422 with a reason.
* **Security (4, plus the isolation suite now covering `progression`):** append-only; the reviewer cannot be supplied; a person is required; evidence must be the employee's own effective share; the employee sees only their own reviews.
* **Mutation checks:** 9 (clause checks in the definition and the evaluator, absence treated as unmet, competency assumed, estimate rules, latest-review order, reviewing time requirements, reviewer stamp, revoked shares). All caught.

**Not done:**
* An employee view (012) and screens (011).
* Real progression rules for any award.
* Qualification codes match exactly, with no mapping.

### ✅ Milestone 009 — Compliance
Decisions in [ADR-0020](docs/decisions/0020-compliance-assessments.md). Migration `0014_compliance`. Package `packages/compliance`.

**Done:**
* **Assessments** (one employment, one pay period of at most 62 days):
  * an input snapshot (employment type, the confirmed classification in force with its assessed outcome, shifts, public holidays, pay items by category);
  * the rule set and knowledgebase version pinned;
  * the calculation by the rules engine, and the reconciliation;
  * input and result hashes.
  * Immutable except for supersession, even for the owner.
* **Reconciliation and five finding categories,** by rule:
  * `confirmed_discrepancy`: itemised pay and a fully met classification;
  * `potential_discrepancy`: a lump-sum record, or a classification not fully met, saying why;
  * `missing_information`: no classification, a classification change mid-period, no hours or pay, or something missing for the engine;
  * `unresolved_interpretation`: `as_stated` allowances, ambiguous rates, or a category short while the total is not (set-off);
  * `no_discrepancy`.
  * Rounding tolerance of one cent per calculated line. Per-category comparisons.
* **Wording:** fixed templates. No legal conclusions ("breach", "unlawful", etc.), and "underpaid" never appears for a potential discrepancy; both are enforced in code and tested.
* **Reassessment on rule change:** on `kb.version_published`, `kb.version_auto_published` and `kb.rule_set_published` (new), every current assessment whose pinned rules are no longer in effect for its period is reassessed with the same input. This is done by the system actor `awardwise_compliance`, which reads assessments and published rules only. The supersession records what changed. Employers can also reassess manually.
* **Remediation** for discrepancies: open → in progress → resolved or dismissed (a note is required), stamped by the database, final once closed, one per finding, row history and audit.
* **API** under `/api/v1/organisations/:orgId`: assess, list, get (`?full=true` for input and result), reassess, open remediation, start / resolve / dismiss, list remediation. `compliance.read` and `compliance.manage`. OpenAPI v0.13.0, 133 paths.
* The worker has a new `compliance` queue, included in the default `WORKER_QUEUES`; your `.env` is updated.

**Verification:**
* **Unit (12):** every category on the hand-verified SYNTHETIC case ($190.00 ordinary + $15.00 overtime = $205.00); the tolerance edge (2 cents versus 3); set-off; paid above; engine refusals; missing inputs; wording across all categories; determinism; pay item validation.
* **Integration (7):**
  * an assessment pinned to the published rules finds the $5.00 shortfall, with its input and calculation lines;
  * identical input gives identical input and result hashes;
  * missing information; shifts outside the period refused;
  * remediation from open to resolved, with refusals and row history;
  * **a published rule set (overtime after 8 h) reassesses the period automatically:** the same input hash, the new rule set pinned, $200.00 now calculated, the previous "confirmed discrepancy" now "unresolved interpretation" (set-off), the change recorded;
  * a manual reassessment under unchanged rules records "no change";
  * cross-organisation refusal.
* **Security (6, plus the isolation suite now covering `compliance`):** immutability; supersession only by the naming reassessment; a person or the system actor as appropriate; findings written once; remediation rules; the system actor's narrow access and non-inheritance; the role-switch source scan.
* **Mutation checks:** 9 (tolerance, uncertainty rules, set-off, wording, stale detection, three database guards). All caught.

**Not done:**
* Correctness for real awards rests on the rules engine, which is verified on SYNTHETIC cases only.
* Pay items are entered as JSON (payroll import is 013).
* There is no history of employment type.
* No employee view (012) or screens (011).

### ✅ Investigations of award changes (ADR-0019; product owner request, 2026-11-26)
AI-assisted, evidence-backed predictions of award changes for employees, shown to employers and employees. Migration `0013_investigations`. Package `packages/investigations`. Service: Evidence Desk + Speck, in its own repository (branch `awardwise-investigation-service`: commits `64c1b04` and `939c357`).

**Done:**
* **The service** (Evidence Desk, `npm run awardwise:service`):
  * local, token-authenticated, browsers refused;
  * stateless replay of each whole case; result, trace and input/result hashes;
  * jobs queued one at a time and kept on disk;
  * **local models only** (rules; Ollama or an OpenAI-compatible endpoint on a loopback or private address; Meterless and NVIDIA refused).
  * Its own tests: 7 service tests and 4 contract tests. Its full suite, 193 tests, passes.
* **Case compilers** (deterministic, no personal data):
  * `award_change` covers the wage review and new rates, and award variations. It runs on publication or on a validated draft, comparing the classification's rate, its other terms and whether the classification still exists.
  * `progression` assesses the classification now and projects the date experience alone brings a higher level within reach.
  * Employer requests and **employee questions** start either kind.
  * A reviewed publication replaces a draft only where they disagree; otherwise both count.
* **Pipeline:** subscriptions to `kb.version_published` (new), `kb.version_auto_published`, `ingest.extraction_completed` and `classification.decided` (new). These feed a fan-out to every employment classified under the award. Each run is recorded with its exact input, submitted, polled, and recorded with its result, trace, hashes and model. `investigation.completed` is emitted. The jobs run on their own `investigate` queue.
* **Integrity** (system role `awardwise_investigate`):
  * read-only access to just what the compilers need: published material and validated drafts only, no personal fields;
  * writes only to investigations and the outbox;
  * finished runs, and the input of any run, are immutable even for the owner;
  * a result for a different input hash is refused; a lost job is resubmitted, at most three times.
* **API:**
  * employers: list, case, full run (input, result, trace, hashes), and request (`investigations.read` / `investigations.manage`);
  * employees, over a verified link: list, case, run, and ask a question.
  * Every finding carries the label "a prediction, not legal advice, and it does not change anyone's pay". Each evidence record states what it is in AwardWise and whether it supports, contradicts, gives context or no longer counts. OpenAPI v0.12.0, 124 paths.

**Verification:**
* **Live against the real service:** four AwardWise-compiled SYNTHETIC cases went through AwardWise's own client.
  * The input hashes agreed in every case.
  * Conclusions: a draft alone is *leading*; a draft with the agreeing publication is *supported*; a corrected draft is *unresolved*, pointing to "no change", with the replaced draft not counted; a progression stays now and points to the move at the projected date.
* **Unit (9):** facts, corrections, projections, data minimisation, the label, the local-only configuration.
* **Integration (6):** events to findings for employer and employee, the employee question, cross-organisation refusal, read-only roles, a lost job resubmitted, a wrong-hash result refused, and `not_configured` sending nothing. These use a STUB stand-in for the service.
* **Security (7, plus the isolation suite now covering `investigation`):** app role read-only; role not inherited; immutability; the system role writes nothing else; published-only and validated-only reads with no personal fields; employee access ends with the link; source scan of role switching.
* **Mutation checks:** 8 in total. 7 caught at first. The unvalidated-extraction read was missed; a test was added and now catches it. The verified-link condition is also enforced by the employments policy, so removing it alone changes nothing (two layers of protection).

**Not done:**
* No local model has been run against award cases. Only the rules reasoner has been verified; model judgments vary between runs and are recorded.
* No notifications or screens for findings yet (011, 012).
* Award-text reasoning, allowance and penalty eligibility, and enterprise agreements are not covered.

### ✅ Notifications, email delivery and email links (ADR-0013; built at the start of Milestone 007)
Requested by the product owner ("a notification board, and email too"). Decisions in [ADR-0013](docs/decisions/0013-notifications-and-email.md).
* **Migrations `0007_notifications` and `0008_email_tokens`:**
  * `notify.notifications` (one row per recipient; same-origin links only; idempotent per user, event and kind), `notify.preferences` (email on or off per kind), `notify.email_messages` (delivery log, no bodies or tokens).
  * System role `awardwise_notify` (assumable, not inherited; privileges pinned). It cannot read passwords, tokens, sessions, tenant or audit data, or knowledgebase content.
  * `identity.email_tokens` and two SECURITY DEFINER functions, `identity.verify_email` and `identity.reset_password`, added to the reviewed allow-list.
* **Fan-out** (`notify.deliver`, subscribed to outbox events): staff are told about automatic publications (email on by default), extractions waiting for a decision, and new source documents (in-app by default). Renderers re-read the current state. An extraction from a feed waits up to a minute for the automatic-publication decision.
* **Email:** `MAIL_DRIVER` disabled (default) | file (development) | smtp. A dependency-free SMTP client: STARTTLS or implicit TLS with certificate verification, no downgrade, no credentials in clear, AUTH PLAIN. Notification emails only go to verified addresses of people who want them. Retries with backoff; 5xx is permanent. A separate `notify` queue.
* **Email links:** verification is sent on registration and can be re-sent; password reset gives the same answer for unknown addresses. Tokens are minted at send time and stored only as SHA-256. Links are in the URL fragment and removed from the address bar before use. Reset signs out everywhere. All requests are throttled.
* **Account page** `/account/` (for everyone): sign in, create account, forgotten password, reset, email confirmation, the **notification board** (unread and all, mark read or unread, mark all, load more, unread count in the header), and email settings per kind. **Staff console:** a Notifications page with an unread count.
* API: 4 identity routes, 7 notification routes, and `/api/v1/admin/email-messages` (platform administrators). OpenAPI v0.7.0, 76 paths.

**Not done:** no email provider has been chosen or tested. SMTP is tested only against a local test server, and delivery to a real mailbox has not been verified. MFA is still deferred.

### ✅ Milestone 007 — Workforce and identity
Decisions in [ADR-0014](docs/decisions/0014-employment-links-and-personal-records.md). No external data needed.
* **Migration `0009_employment_links`:**
  * `workforce.invitations` (token minted at send time, inviter stamped, at most 30 days, one open per record), `workforce.employment_links` (claimed → verified / rejected / withdrawn; verified → ended), `workforce.change_requests`, and the `personal` schema: `qualifications`, `evidence_items`, `evidence_shares`.
  * Guard triggers stamp every actor from the context. **Nobody decides their own claim or request**: the triggers refuse it, and CHECK constraints refuse it even for the schema owner. Reasons are required to reject, decline, or end a link as the employer.
  * `workforce.accept_invitation()` (SECURITY DEFINER, added to the reviewed allow-list) creates a **claimed** link, which grants nothing.
  * RLS: a **verified** link lets the person read their own employee record and employments; the employer sees claimants' names and emails; personal records are the owner's; an employer sees evidence only while it is shared, the link is verified and the item is not archived.
  * The notify role reads who to address (memberships, organisation names, link and request status), never record contents, request values or token hashes.
* **Invitation emails** with single-use links (14 days). Re-inviting withdraws the earlier invitation.
* **Evidence files:** PDF, PNG, JPEG or plain text, checked against their bytes, at most `EVIDENCE_MAX_BYTES` (default 10 MB), stored per item (never content-addressed), served with a sandboxing CSP and `no-store`. Opening shared evidence is audited.
* **Change requests:** the database snapshots the current value. Accepting applies the change; row history keeps the old value.
* **Notifications:** claim submitted, request submitted, evidence shared, and a person leaving (to members with the right permission); claim decided, link ended, request resolved (to the person).
* **API:** 11 employer routes under `/api/v1/organisations/:orgId` (existing `employees.read` / `employees.manage` permissions), 14 person routes under `/api/v1/me`. Audited. OpenAPI v0.8.0, 102 paths.
* **Account page:** accepting an invitation (signed out: sign in or register, then accept), **Employers** (status, own record and employment while verified, correction requests, withdraw or leave), **My records** (qualifications, evidence upload, share and stop sharing, archive), and for members an **organisation page** (claims to verify or reject, correction requests, employees with invite and end link, shared evidence).

**Exit criteria met:** workflow tests including "an invitation alone grants nothing" (database and API) and "leaving an employer retains personal access" (database and API).

**Not built in 007 (recorded in ADR-0014):** effective-dated employment terms (need classifications, Milestone 008); claiming by organisation code; encrypted personal profile fields (Milestone 015); the full employer and employee portals (Milestones 011 and 012).

### ✅ Milestone 011 — Employer portal
Decisions in [ADR-0026](docs/decisions/0026-employer-portal.md). No migration.
* **The portal** (`/portal/`, `apps/portal/public`): vanilla ES modules split by area, strict CSP, DOM built with `textContent`.
  * **Organisations:** choose or create one. Each page is `#/o/<orgId>/<page>`.
  * **Navigation:** only the sections the member's role can use.
  * **Dashboard:** what needs attention, with counts for workforce, classification, compliance by category, and remediation with amounts.
  * **Workforce:**
    * current, future, ended or all employments, or employees without one; search; "only without a classification";
    * add employees; import from CSV; export.
  * **Employee page:**
    * details and edit; the AwardWise account and invitation;
    * per employment: edit, classification requests, assessments and progression (record competency and qualification reviews);
    * add an employment.
  * **Claims & requests:** moved from the account app (claims, corrections, connected accounts, invitations with revoke, shared evidence).
  * **Classification:**
    * requests by status;
    * a new request in two steps: employment, award and date, then coded facts from the award's catalogues ("not known" stays unknown), with a candidates preview;
    * the request page: candidates with every requirement, a labelled AI suggestion on request, and decisions (confirm, ask for evidence, reject, withdraw).
  * **Compliance:**
    * assessments filtered by result;
    * a new assessment: a shift table with overnight shifts and unpaid breaks, itemised pay, public holidays, and a JSON mode for allowance claims;
    * the assessment page: findings in ADR-0020 wording, the provisional note for unreviewed data, comparison by category, what a reassessment changed, reassessing, and the inputs and calculation lines on demand;
    * remediation opened from a finding.
  * **Remediation:** by status, with the employee, finding and period; start, resolve or dismiss.
  * **Reports:** CSV downloads.
  * **Users & roles:** add, change role, suspend, reinstate or remove; the roles explained.
  * **Organisation:** details and workplaces (add, archive, restore).
  * **Audit log:** the latest 100 events.
* **API** (OpenAPI v0.15.0, 145 paths):
  * `GET /organisations/:orgId` adds `myPermissions`;
  * `GET …/dashboard` and `GET …/employments` (read models gated by permission);
  * `GET …/classification/criteria`;
  * `POST …/employees/import` (all or nothing, `dryRun`);
  * `GET …/reports/{workforce,assessments,remediations}.csv`;
  * the remediation listing now carries its finding, assessment and employee.
* **Platform:**
  * `#platform/csv.js`: RFC 4180 reading, refusing malformed quoting; writing that neutralises formulas;
  * `RawResponse` / `attachment()`: non-JSON bodies sent after the commit.
* **Every report download is audited** (`report.exported`), and an import is audited once (`employees.imported`).
* **Account app:**
  * its organisation page now redirects to the portal, and its header links to the portal for members;
  * employer notifications (claims, corrections, shared evidence) link to the portal's claims page.

**Exit criteria met:** acceptance tests of the core employer flows (`tests/integration/employer-portal.test.js`, 13 tests):
* set-up and roles;
* import: check, refusal with nothing written, success, duplicates; only a managing role may import;
* the workforce overview and its filters;
* the dashboard as data changes;
* classification: catalogues, request, decision by a person;
* an assessment with a discrepancy;
* remediation through to resolved;
* reports: attachment headers, gating, audit, a formula exported as text;
* another organisation sees none of it (404), and signed-out requests are refused.

The same file checks the served assets and the CSP, and that no view writes markup from data. Unit tests cover the CSV reader and writer and the import plan.

**Browser check** (headless Chrome over the DevTools protocol, dev database, API on the current code, SYNTHETIC data):
* signed in; CSV import (problems shown, then a clean import);
* a name containing `<img onerror>` was displayed as text;
* the workforce filters, the employee page, the classification first step, an assessment from the shift table (missing information, as there was no classification), the calculation detail, and every section page;
* a report download, the dark theme, phone width (no sideways scroll), an unknown organisation, and signing out.

No JS exceptions, console errors or dialogs. The only failed requests were expected:
* the browser's `/favicon.ico` 404 (predates this milestone);
* the progression refusal for an unclassified employment, shown as text;
* the 404 for the unknown organisation.

**Defects found in the browser check and fixed:**
* a message shown just before navigating (for example "Imported 3 employees") was cleared by the router. Messages for the next page are now queued;
* the assessment trigger showed the raw value "employer". Only reassessments are now described.

**Not built (ADR-0026):**
* bulk invitations, bulk classification and payroll import (Milestone 013);
* paging in the portal's lists;
* employer notifications for reassessments that change a result.

### ✅ Milestone 012 — Employee portal
Decisions in [ADR-0027](docs/decisions/0027-employee-portal.md). Migration `0018_employee_portal`.
* **The portal** (`/my/`, "My work", `apps/employee/public`): it reuses the employer portal's UI kit and stylesheet, with the same strict CSP, and the DOM is built with `textContent`.
  * **Home:** what needs attention (classification evidence requested, shared pay checks with a discrepancy, claims waiting), where you work, at a glance.
  * **Employers:** each link and its status, the employer's record of you, employments, correction requests, and leaving.
  * **Employment:**
    * the classification in force and why, with the history of decisions;
    * entitlements as at any date;
    * progression;
    * the pay checks shared for this employment;
    * raising a dispute.
  * **Entitlements:** minimum rates, the ordinary hourly rate and how it is derived, casual loading, penalty windows, overtime tiers, minimum engagement and allowances. Each cites its clause. What the rules do not calculate, and any gaps, are said plainly. Provisional data is flagged.
  * **Pay checks:**
    * the list, and each check: result, findings in ADR-0020 wording, remediation status (not the employer's notes);
    * by kind of pay, the hours and pay recorded, and the calculation lines;
    * disputing a check.
  * **Requests & disputes:** disputes with the employer's answer, correction requests, and withdrawing either.
  * **Qualifications & evidence:** moved from the account app.
  * **Downloads:** all my records (JSON), employments (CSV) and pay checks (CSV).
* **Database** (`0018`):
  * the employee reads, over a verified link only: classification requests and decisions, the workplaces of their own employments, and shared assessments with their findings and remediation;
  * `compliance.assessment_releases`: append-only, the sharer stamped, carried automatically to reassessments;
  * `workforce.disputes`: raised over the person's own verified link, answered by another member, final once closed.
* **API** (OpenAPI v0.16.0, 161 paths):
  * `/me`: `dashboard`, `employments`, `employments/:id` with `entitlements` and `progression`, `assessments`, `disputes` (raise, list, withdraw), and the three `reports`;
  * employer: `POST …/assessments/:id/share`, `GET …/disputes`, `POST …/disputes/:id/resolve`;
  * assessments carry `sharedWithEmployee`, and the employer dashboard counts `openDisputes`.
* **Entitlements** (`packages/rules/src/entitlements.js`, pure): from pay components and the rule set only, with the same component selection and rate derivation as the evaluator.
* **Notifications:**
  * `workforce.dispute_raised` (employer) and `workforce.dispute_resolved` (employee);
  * `compliance.assessment_shared` (employee; also on a member's reassessment of a shared check);
  * the person's links now point into `/my/`.
* **Employer portal:**
  * disputes, with answers, on Claims, requests & disputes, and on the dashboard;
  * "Share with the employee" and a shared marker on the assessment page;
  * the decision form says the employee sees the reason.
* **Account app:** Employers and My records redirect to `/my/`; after accepting an invitation the person lands there.

**Exit criteria met** (`tests/integration/employee-portal.test.js`, 16 tests):
* **Every employer route refuses a verified employee.** All 32 write routes and every read route answer 404 (not a member), and a fingerprint of every employer table is unchanged.
* **The database refuses too.** The employee's own context cannot update, insert or delete any employer table (employee records, employments, decisions, remediation, shares, reviews, or answering their own dispute).
* **The core flows are covered:**
  * invitation, claim and verification; the dashboard and employment;
  * a request for evidence, then confirmation;
  * entitlements traced to components and clauses; progression;
  * a pay check invisible until shared, then shared, notified, read, reassessed and shared again;
  * remediation status without notes;
  * disputes raised, withdrawn and answered, with notifications;
  * downloads, audited;
  * another person sees nothing, and leaving ends the view.

**Also:**
* `tests/security/employee-portal.test.js` (10) tests the policies and guards directly, and the isolation suite covers both new tables.
* `tests/unit/entitlements.test.js` (5) tests the entitlements function.

**Browser check** (headless Chrome over the DevTools protocol, dev database, API on the current code, a SYNTHETIC award published by four eyes):
* signed in as the employee; home; employers;
* the employment page: a markup probe in the position title and the employer name was shown as text;
* entitlements as at another date; the pay check list and page (no employer note, no forbidden wording);
* a dispute raised from the pay check; a qualification added; a download;
* the dark theme, phone width (no sideways scroll), an unknown pay check;
* signed in as the employer: the dispute answered, and the shared marker on the assessment.

No JS exceptions, console errors or dialogs. The only failed requests were expected: the browser's `/favicon.ico` 404, and the progression refusal for a date before the classification (shown as text).

**Defects found in the browser check and fixed:**
* the progression section printed "null" (the DOM's `replaceChildren` writes null as text);
* negative amounts read "$-5.00", now "−$5.00" (the shared kit, so the employer portal benefits);
* the employer page heading still said "Claims & requests".

**Not built (ADR-0027):**
* notifying the employee when a rule-change reassessment carries a share;
* evidence attached to a dispute;
* a second round on a dispute;
* withdrawing a share;
* an employee's own pay check from their own records.

### 🟡 Milestone 013 — Payroll integrations (all but a first live provider)
Decisions in [ADR-0028](docs/decisions/0028-payroll-data.md). Migration `0019_payroll`. Package `packages/payroll`.
* **Read-only:** data comes in from payroll; nothing is written to a payroll system. Employees see none of it.
* **Database** (schema `payroll`, eight tables, all under tenant RLS):
  * connections; sync runs (history); raw payloads (the exact bytes, hashed by the database, never changed even by the schema owner);
  * pay codes (unmapped until a person maps them; never created mapped); employee matches;
  * pay runs, pointing at the imports whose lines and timesheets are current; pay lines and timesheet entries, immutable, each citing its payload and line.
* **CSV import** through a column mapping, for pay lines and timesheets:
  * all or nothing, with a check that reports every problem by line and field;
  * DD/MM/YYYY or ISO dates, 24-hour times with overnight shifts, break times (not minutes), amounts never rounded;
  * a re-import of a pay run replaces its rows and keeps the earlier ones and the earlier file;
  * the mapping that worked is saved for the next file.
* **Pay code mapping** to an assessment category or `excluded` (super, tax, reimbursements), by a person, stamped and in row history.
* **Employee matching** by employee number when one employment fits; otherwise by a person.
* **Assessing a pay run:** each matched employment through the ADR-0020 path; an unmapped code, no match, a period over 62 days or a code below zero stops that employment only. The snapshot records the source (pay run, sync runs, payload hashes, the mapping used).
* **Connectors and capability discovery:** a connector declares capabilities; discovery reports what the source allows, never claiming an undeclared capability or a failed probe. Only the CSV connector exists.
* **API** (OpenAPI v0.17.0, 177 paths): 18 routes under `/organisations/:orgId/payroll/…`; permissions `payroll.read` and `payroll.manage`. The dashboard counts unmapped codes and unmatched employees.
* **Employer portal:** a Payroll section: connections; a connection page (what it reads, pay codes, employees, pay runs, import history with each file to download); an import page with column mapping; a pay run page with per-employee blockers and an Assess action.

**Exit tests:**
* **Import fixtures:** SYNTHETIC files in `tests/fixtures/payroll` (canonical and export shapes).
* **Capability discovery:** `tests/unit/payroll.test.js` (17 tests, including an HTTP-probed stand-in connector, an undeclared capability and a failed discovery).
* **Raw payload preservation:** the file downloads byte for byte; its hash is the database's; the earlier file survives a replacing import; changes are refused.
* `tests/integration/payroll.test.js` (18 tests) drives the whole flow over HTTP. `tests/security/payroll.test.js` (10) tests the guards; the isolation suite covers all eight tables; the employee-portal exit test covers the new routes.

**Browser check** (headless Chrome, dev database migrated to 0019, SYNTHETIC award and data): connect; import pay lines through a mapping (check, then import); import timesheets with no mapping; the pay run's blockers; map codes; match an employee by hand; assess (a $5.00 discrepancy shown as "−$5.00", an unclassified casual shown as missing information); the dashboard; dark theme; phone width; disconnect. A markup probe in employee and pay code names showed as text. No JS exceptions, console errors or dialogs; the only failed request was the expected `/favicon.ico` 404.

**Defects found in the browser check and fixed:** the import page scrolled sideways on a phone (a long select option; grid items and selects now shrink); capabilities showed raw keys, now labels in a fixed order.

**Not built (ADR-0028):**
* **a first live provider**: chosen by the employer since ADR-0037 (below), with sign-in and encrypted tokens built; each provider needs a sandbox to verify its current API;
* public holidays from payroll data; break minutes without times; leave modelling; payroll data retention and deletion (015).

### 🟡 Milestone 013 — Payroll integrations (choosing a provider)
Decisions in [ADR-0037](docs/decisions/0037-payroll-providers.md). Migration `0029_payroll_providers`. OpenAPI v0.26.0. Product owner's decision (2027-01-01): the employer chooses their payroll provider.

**What was built:**
* **A list of providers** (CSV, Employment Hero, Xero, MYOB, Deputy), each available, not set up on this server, or not built yet, with the reason. The portal shows the ones that cannot be chosen, greyed out with the reason. All four are "not built" until each is tested against the provider's live system.
* **Signing in to a provider:** OAuth 2.0 authorisation code with PKCE. The state is single-use, lasts 10 minutes, is stored only as a hash, and works only for the person who started it (row policy and code). The provider sends the person back to `/portal/`, which clears the code from the address bar and finishes the sign-in.
* **Tokens** encrypted with `DATA_ENCRYPTION_KEY`, never returned, kept out of row history, jobs and the audit log, refreshed shortly before they expire and saved at once, deleted on disconnect.
* **Requests to providers:** HTTPS to the provider's own origins only, no redirects, 5 MB and a time limit per response, at most 500 requests per sync, errors without the provider's answer.
* **Syncs** (`Sync now`, and after sign-in) run in the worker for the person who asked, checked again there. Every response is kept as a raw payload (encrypted); the rows go through the same checks and writes as a CSV import, all or nothing. Only new or changed pay runs are read, up to 26 a sync.
* **A stand-in provider** for tests and development, refused in production.

**Tests:** `tests/integration/payroll-providers.test.js` (14, against a stand-in provider on a loopback port: the list; sign-in end to end; another member, a reused or late state; tokens encrypted and never returned; refresh; a sync, a re-sync reading only changes, a bad record failing everything; a member who lost the permission; disconnect), `tests/unit/payroll-providers.test.js` (8: the request guards, OAuth helpers, settings). The isolation fixtures cover both new tables. **Mutation checks**, all 22 caught and reverted (two only after a test aimed at each layer was added): another member finishing a sign-in (code, then row policy); a state used twice or late; no PKCE; a token stored in the clear; no refresh, or refreshed tokens not kept; redirects followed; any origin, or plain HTTP; no size cap; the provider's answer in an error; the worker skipping the permission check; rows written despite problems; responses not kept; every pay run re-read; disconnect keeping tokens; the stand-in allowed in production; an unbuilt provider offered; who signed in not stamped; a sync without signing in.

**Not built:** the four adapters (each needs a sandbox and an API client registered with the provider); scheduled syncs; revoking at the provider on disconnect; webhooks; choosing among several provider accounts.

### ⏸ Milestone 014 — Billing (set aside)
Set aside for now by the product owner on 2026-12-16. Everything but a payment provider was built and tested; it is kept on the local branch `billing` and is not part of this branch. Resuming means rebasing and renumbering its migration and ADR.

### 🟡 Milestone 015 — Production readiness (closing an account)
Decisions in [ADR-0029](docs/decisions/0029-account-closure.md). Migration `0020_account_closure`.

**What was built:**
* **Closing an account:** `GET` and `POST /identity/closure` (OpenAPI v0.18.0, 178 paths) and a page at `/account/#/close-account` that says what is erased, what stays and what stands in the way, then asks for the password.
* **Erased:** sign-in details, sessions, notifications, email log, qualifications, evidence and its files (worker job `personal.delete_files`), and network addresses in the sign-in history.
* **Kept:** the employer's records, open corrections and disputes, and the names of people who acted for an organisation. Employers are told that the link ended.
* **Refused:** for the only owner of an organisation with other members or employee records, and for staff.
* **Storage** can now delete, but only evidence: one item or one person's folder. An upload that is refused no longer leaves a file behind.
* **Your data** on the account page links to the records download.

**Tests:** `tests/integration/account-closure.test.js` (13), `tests/security/account-closure.test.js` (6) and a storage unit test. One test searches every table for the person after closing, and first checks that the search finds them before.

**Mutation checks**, each caught and reverted: no lock on owners; email log kept; closed accounts still notified; network addresses kept; files never deleted.

**Browser check** (headless Chrome, test database, SYNTHETIC): the blocked page and its link to Users and roles; the preview, also dark and at phone width; the tick box; a wrong password; closing; the sign-in refused afterwards; the employer's view of the open dispute. A markup probe in the organisation name showed as text. No exceptions or console errors beyond the expected 401s and the `/favicon.ico` 404.

**Defects found and fixed:** the new guard told someone writing to another person's records that "this account is closed" (found by an existing test; they were refused either way). In the staff console, the key fields of the source and feed forms had a pattern browsers reject, so it was never applied there (the API always checked).

### 🟡 Milestone 015 — Production readiness (backups)
Decisions in [ADR-0030](docs/decisions/0030-backups.md); how to run them in [Backups and restores](docs/operations/backups.md). Migration `0021_publishing_function_privileges`.

**What was built:**
* **`npm run backup`** with `create`, `list`, `status`, `verify`, `drill` and `restore`: the database and the stored files it refers to, as of one moment, encrypted, deleted after 30 days. A `backup` container does the same for the Docker stack.
* **Restore** only into an empty database and folder. The copy must match the original in every table's rows and every policy, trigger, constraint, function, owner and privilege. Then everyone is signed out and accounts closed since are closed again.
* **The page for closing an account** says how long backups keep a copy (OpenAPI v0.19.0).

**Found and fixed: the documented production setup could not install AwardWise.** With a schema owner that is not a superuser, migrations stopped at 0004 or 0006; past that, any role could have run the two publishing functions and the worker could not. The migration runner and `0021` fix this, the provisioning steps are corrected, and a test installs AwardWise that way. Development was not affected.

**Tests:** `tests/integration/backup.test.js` (13, with the real `pg_dump` and `pg_restore`) and `tests/unit/backup.test.js` (6).

**Mutation checks**, each caught and reverted: functions not handed back; sessions kept; closed accounts left open; missing files not reported; files not bound to their name; newest backup deleted; no handover in the migration runner; `0021` emptied.

**First drill (2026-12-17, development data):** 4,354 rows, 2,002 rules and 33 files in 2.3 seconds, then again onto an empty server with a limited owner, where the API started on the copy. One 44-byte SYNTHETIC document was reported missing: it was uploaded through the container and is in the Docker volume, as the local development guide describes.

**Not built (015, the remainder):** copying backups off the machine and scheduling them (deployment); ~~retention limits~~ (built, ADR-0033) and ~~deleting an organisation~~ (built, ADR-0035, with the 7-year limit); ~~encryption at rest~~ (payroll uploads and evidence files, ADR-0034); load tests; time-limited support access.

### 🟡 Milestone 015 — Production readiness (automatic tests)
`.github/workflows/ci.yml` runs every suite on each push to `main` and each pull request, and separately builds the containers, starts the stack and rehearses a restore ([what it covers](docs/operations/local-development.md#automatic-tests)). No secrets, no live services.

**Checked before publishing (2026-12-18):** the same steps were run from a clean checkout on Linux in Docker: 253 unit, 281 integration and 170 security tests passed on Node 22.24. A broken migration and a crashing worker each failed the container steps, as they should. It has not yet run on GitHub: that starts when it is published.

### 🟡 Milestone 015 — Production readiness (monitoring)
Decisions in [ADR-0031](docs/decisions/0031-monitoring.md); how to use it in [Monitoring](docs/operations/monitoring.md). Migration `0022_monitoring`. OpenAPI v0.20.0.

**What was built:**
* **Error reports:** a failing request (unexpected error or 5xx), a job that gives up, a failing periodic task or worker poll, and an uncaught exception each become one report per kind of failure, with a count. A report holds the route pattern or job type, the error's name and code and AwardWise source lines, never the message, path or values. Written in batches every five seconds; kept in memory while the database is down.
* **Worker check-ins** every 30 seconds, removed on a clean stop.
* **`GET /health/checks`** for an uptime monitor, with `MONITOR_TOKEN`: database, schema, worker, late jobs or events, and recent open reports. 200 or 503, names only. Off without a token.
* **Operations page** in the staff console, for platform administrators (`operations.read`, `operations.manage`): checks, workers, queues, waiting events, jobs that gave up, error reports; **Mark dealt with** is audited, and a report opens again if the failure recurs.
* CI now also checks `/health/checks` on the started containers.

**Tests:** `tests/unit/monitoring.test.js` (9) and `tests/integration/monitoring.test.js` (6). **Mutation checks**, each caught and reverted: requests not reported; message stored as the error name; real path stored instead of the route pattern; retries reported; check-in left behind on stop; any token accepted; unserved queues counted as late; stopped workers counted as running; resolving not audited; recurrence left dealt with; publishers given operations.

**Tried live (2026-12-18, development):** with the API and worker running, `/health/checks` answered 200. After the worker was killed without a clean stop, it answered 503 with `worker: problem` once the 120 seconds had passed. The Operations page itself has not been viewed in a browser.

**Not built:** an uptime monitor and who it alerts (deployment); a hosted error service; metrics for Prometheus.

### 🟡 Milestone 015 — Production readiness (security and privacy review)
The findings, what was reviewed and where personal information is held and goes: [review-2026-12](docs/security/review-2026-12.md). An internal code review, not an independent penetration test; that still needs an outside tester against a deployed copy.

**Fixed:**
* **Client address behind a proxy (medium):** with `TRUST_PROXY=true` the address was the first `X-Forwarded-For` entry, which the client writes, so inventing one per request got round the per-address limits on sign-in, registration and reset and put false addresses in the audit log. It is now read from the entries the proxies wrote (`TRUST_PROXY_HOPS`, default 1). A forwarded value that is not an address no longer makes sign-in fail with a 500.
* **Static files:** dotfiles are refused after percent-decoding too (no public folder has one).
* **Isolation suite:** fails if the database gains a schema the suite does not check.
* **Data-model document:** no longer describes unbuilt tables (profiles with date of birth, MFA, record-access log) or address prefixes as if they existed.

**Tests:** `tests/security/client-address.test.js` (2) and 2 in `tests/unit/http-utils.test.js`; each failed on the code before the fix (request 21 was accepted, and registration answered 500). The schema check failed when `payroll` was taken out of its list.

**Open, in order of importance:** ~~no second sign-in factor~~ (built next, see below); ~~nothing personal expires~~ (built, ADR-0033); ~~payroll uploads kept in full, unencrypted at the application level~~ (encrypted, ADR-0034); ~~full IP addresses kept~~ (shortened after 90 days); ~~registration reveals that an address has an account~~ (hidden, ADR-0036); no breached-password screening; throttle keys are unsalted hashes. Before launch: a privacy policy and collection notice naming the mail provider and hosting (product owner, with legal advice).

### 🟡 Milestone 015 — Production readiness (two-step verification)
Decisions in [ADR-0032](docs/decisions/0032-two-step-verification.md). Migration `0023_two_factor`. OpenAPI v0.21.0. New settings `MFA_ENCRYPTION_KEY` (secret; required in production), `MFA_ISSUER`, `MFA_REQUIRE_STAFF` (must be true in production).

**What was built:**
* **Authenticator codes** (RFC 6238, no dependency) with ten single-use **recovery codes**. The secret is encrypted with a key outside the database and bound to the person; each code works once.
* **Signing in:** with it on, the password gives a 10-minute session that can only finish signing in or sign out; the code replaces it with a new session. All four sign-in pages (account, employer portal, employee pages, staff console) ask for the code.
* **Staff:** no staff powers, in staff routes or in row policies, until the session has passed the second factor. The staff console says so and links to the account page.
* **Account page:** turn it on (setup key and an `otpauth://` link), replace recovery codes, turn it off. Turning it on signs out other devices. Changing the password, closing the account and turning it off ask for a code. Closing erases the authenticator and codes.
* **Support:** `platform-admin reset-second-factor <email>`, audited, for a lost phone and lost codes.

**Tests:** `tests/unit/totp.test.js` (6, including the RFC 6238 and RFC 4226 test values), `tests/integration/second-factor.test.js` (10), `tests/security/second-factor.test.js` (3). **Mutation checks**, all 17 caught and reverted: a waiting session reaching other routes; staff powers without verification (in the route definer and in the database function); a code used twice, one after another or at the same moment; older codes accepted; recovery codes reusable or kept when replaced; other sessions kept on turning it on; the password change, closing or turning off without a code or password; closing keeping the authenticator; codes not limited; the waiting session upgraded instead of replaced; the secret not bound to the person; sign-in skipping the code; a waiting session lasting as long as a full one. The same-moment case first survived; a test of three simultaneous sign-ins with one code was added.

**Tried in a browser (2026-12-23, development data, headless Chrome):** on a SYNTHETIC account, turned it on from the account page, saw ten recovery codes, signed out, signed in with a wrong code (refused) then the right one, signed in to the employer portal with a recovery code, and opened the staff console as a non-staff account. No JS exceptions, console errors or dialogs. The reset command was then tried on the same account.

**Not built:** a QR code for setup (text key and link only); passkeys; employers requiring it of their members; a support page for resets (part of time-limited support access).

### 🟡 Milestone 015 — Production readiness (retention limits)
Decisions in [ADR-0033](docs/decisions/0033-retention-limits.md). Migration `0024_retention`. Periods agreed by the product owner on 2026-12-25. No new settings and no API change.

**What was built:**
* **`platform.apply_retention()`**, a reviewed SECURITY DEFINER function with the periods written into it: ended sessions, expired email links and sent-email records are deleted after 90 days; throttle counters a day after their window; finished jobs and delivered outbox events after 30 days. Audit addresses are shortened to /24 (IPv4) or /48 (IPv6) after 90 days; the events stay.
* **The worker runs it every 6 hours** (and at start), in batches of 5,000 per kind, one sweep at a time across workers. A sweep that changed something is recorded as `platform.retention_applied`, with counts only.
* Sessions in use, emails waiting to be sent, jobs waiting or running and undelivered events are left alone. Employee, employment and pay records and an organisation's row history are not touched (7 years, Fair Work Act s 535).

**Tests:** `tests/integration/retention.test.js` (12): each kind on both sides of its limit, IPv4 and IPv6 shortening, the audit record, batches, the lock, the worker task, and that employee and pay tables are not named. **Mutation checks**, all 17 caught and reverted: each period lengthened or shortened; session end read from the wrong column; pending emails, waiting jobs or undelivered events deleted; a link deleted while its email record is kept; addresses removed instead of shortened, or shortened to /64, or shortened when recent; no lock; no audit record; no batch limit; the worker stopping after one batch; the task not registered; the function left off the reviewed list.

**Not built:** ~~deleting employee and pay records 7 years after employment ends, and payroll uploads~~ (built, ADR-0035, below); in-app notifications and never-verified accounts are kept; keyed hashes for throttle counters (P4, now a day's worth at most).

### 🟡 Milestone 015 — Production readiness (encryption at rest: payroll uploads)
Decisions in [ADR-0034](docs/decisions/0034-encryption-at-rest.md). Migration `0025_encrypted_payroll_uploads`. OpenAPI v0.22.0 (the payload download can answer 503). New settings `DATA_ENCRYPTION_KEY` (secret; required in production) and `DATA_ENCRYPTION_PREVIOUS_KEYS`.

**What was built:**
* **Payroll uploads are encrypted by the application** (AES-256-GCM, key outside the database), bound to their organisation, sync run and position. The hash and size of what was received are kept; the database checks the size, the application checks the hash on every read. Downloads are unchanged for people; a server without the key answers 503 `encryption_key_missing`.
* **The database still keeps uploads unchanged:** only the schema owner may encrypt one, or re-encrypt it under a different key, and nothing that describes it may change. Never back to plain.
* **`platform-admin encrypt-stored-data`** encrypts uploads from before the key and finishes a key change, in batches, audited as `payroll.uploads_encrypted`.
* A shared helper (`packages/platform/src/encryption.js`) for the next fields.

**Tests:** `tests/unit/encryption.test.js` (4), `tests/integration/payroll-encryption.test.js` (5), 2 more in `tests/security/payroll.test.js`, and the payroll acceptance test now checks the stored file is encrypted (the test API has a key). **Mutation checks**, all 17 caught and reverted: stored plain despite a key; the routes not given the key; no binding to organisation and place; the hash not checked, or taken of the ciphertext; an unknown key replaced by the current one; previous keys ignored; production without the key; the database letting the hash change, turning back to plain, rewriting under the same key, accepting a wrong size, or letting the application update; the command skipping plain uploads, not auditing, or passing over one it cannot read.

**Not built:** imported payroll rows stay readable by the database (they are queried and assessed in SQL, behind row policies). Evidence files: below.

### 🟡 Milestone 015 — Production readiness (encryption at rest: evidence files)
Decisions in [ADR-0034](docs/decisions/0034-encryption-at-rest.md). Migration `0026_encrypted_evidence`. OpenAPI v0.23.0 (both evidence downloads describe their responses, including 503). No new settings: the same `DATA_ENCRYPTION_KEY`.

**What was built:**
* **Evidence files are encrypted by the application before they reach storage**, bound to the person and the item, and stored as `evidence/<user>/<item>.<key id>`. The database checks that the name, owner, item and key agree. Downloads are decrypted, checked against the recorded hash (plain files too, now), and sent as before.
* **Backups need no new key:** each row keeps the hash of the stored object (`stored_sha256`), and backups check files against it. A restored copy opens its files with the same data key.
* **Only the schema owner may move a file to ciphertext under another key**, and nothing describing the file may change; never back to plain. The application role cannot update the storage columns.
* **`platform-admin encrypt-stored-data`** now does evidence files too: new object, switch the row, then delete the old one, so an interrupted run never leaves a row naming a file it cannot read. Audited as `personal.evidence_encrypted`.
* **Fixed on the way:** a server without the key answered 503 with the generic `internal_error` code, payroll downloads included; it now gives `encryption_key_missing`, without naming the key.

**Tests:** `tests/integration/evidence-encryption.test.js` (6), 2 more in `tests/security/employment.test.js`, a keyless-server check in the payroll acceptance test, and the backup restore test now opens a restored file through the API and checks it is still stored encrypted. **Mutation checks**, all 18 caught and reverted: stored plain despite a key; the routes not given the key; no binding to person and item; the hash not checked; the stored hash taken of the plain bytes; backups using the plain hash; the missing key hidden as an internal error; the command leaving the old copy, keeping a new copy after a failure, skipping plain files, or not auditing; the name not tied to the key; a key without a stored hash; the database letting the hash change, turning back to plain, rewriting under the same key, or letting the application update; encrypted names not deletable.

### 🟡 Milestone 015 — Production readiness (closing an organisation; the 7-year limit)
Decisions in [ADR-0035](docs/decisions/0035-organisation-closure.md). Migration `0027_organisation_closure`. OpenAPI v0.24.0 (closing, reopening, the records download). Product owner's choices (2026-12-28): lock at once and delete after 30 days; linked employees told and able to download; records of people who left more than 7 years ago deleted automatically.

**What was built:**
* **Owners close an organisation** from its Organisation page: what is affected, a download of everything it holds (every table, audit log, row history, payroll uploads decrypted), the 7-year duty stated, then name, password and second-factor code. Audited as `organisation.closed`.
* **Locked at once:** its routes answer 404 (they used to answer with empty pages for a closed organisation). Members and linked employees are notified and emailed; the owner who closed it is not. Linked employees keep reading their records and see when they will be deleted; new corrections, disputes and evidence shares are refused.
* **Reopen for 30 days** from the organisation list, which shows the deletion date. The dates are set by the database and cannot be moved.
* **Then deleted whole**, with its row history; its audit events are kept (identifiers only). Closed accounts that kept their name for it lose it.
* **In open organisations:** employee records 7 years after their last employment ended, with everything about them; pay runs 7 years after their period; unreferenced sync runs and uploads after 7 years. Each organisation's log records the counts.
* `tenancy.apply_record_retention()` runs with the other retention limits, every 6 hours, one sweep at a time. A restore deletes again any organisation deleted since the backup.

**Tests:** `tests/integration/organisation-retention.test.js` (7; the fixtures fill every organisation table, so a new table that is not deleted fails), `tests/integration/organisation-closure.test.js` (6, over HTTP with the worker), `tests/security/organisation-closure.test.js` (4), one more restore test in `tests/integration/backup.test.js`, and reopening as a reviewed exception in the route catalogue test. **Mutation checks**, all 28 caught and reverted (two only after the HTTP test gained an administrator, who can manage the organisation but not close it): close or reopen by a non-owner; 31 days; reopening after the date; dates moved by hand; disputes, evidence shares or corrections accepted for a closed organisation; the organisation's or an employee's history kept; a closed account keeping its name; the employment limit at 9 years, or open employments ignored; the pay-run limit at 9 years; a sync run deleted while a pay code names it; deleted before its date; no lock; no audit record; the task not running it; routes accepting a closed organisation; the name not confirmed; the preview or download open to non-owners; the download without uploads; the closer notified, or employees not; a restore not deleting again; backups not listing deleted organisations.

**Not built:** reopening by AwardWise staff; deleting audit events of deleted organisations; splitting a large download.

### 🟡 Milestone 015 — Production readiness (signing up without revealing accounts)
Decisions in [ADR-0036](docs/decisions/0036-registration-without-enumeration.md). Migration `0028_registration_links`. OpenAPI v0.25.0. Product owner's decision (2027-01-01): signing up should hide whether an address already has an account. Closes S6 of the security review.

**What was built:**
* **Sign-up always answers "check your email"** (202, the same body either way) and creates no account or session. It stores a pending registration with the password already hashed, and queues one email. It does not look up whether the address has an account.
* **The sender decides:** a new address gets a single-use link valid for 24 hours (minted at send time, only its hash stored); an address with an account gets a notice with sign-in and reset links and no token. Neither repeats the name typed in.
* **Opening the link** (`POST /identity/register/complete`, after a button press on the account page) creates the account with the address verified and signs the person in. Other pending sign-ups for the address are withdrawn. A late or reused link, or an address taken since, gets the usual 400.
* The application **can no longer create accounts directly** (insert grant and policy on `identity.users` removed). It can add a pending registration but not read one; the notify role never sees the password hash.
* Limits: 20 sign-ups an hour per client address, as before, plus 5 an hour per email address. Without email, sign-up answers 503. `.env.example` now uses the file mail driver.
* Pending registrations are deleted a day after they expire (retention sweep).

**Tests:** 6 in `tests/integration/api-identity.test.js`, replacing 2 (no account or session before the link; same answer and nothing changed for a taken address; two links, only one account; expired link; per-address limit; 503 without email), 4 new in `tests/integration/notifications.test.js` (the link email and token hash; the notice, with no token; suppressed without mail; the app role refused). The test helper now signs up through the link. The verification tests use accounts that ask for a link, as accounts made before this change do. One more retention test. **Mutation checks**, all 15 caught and reverted: a taken address answered differently; no per-address limit; sign-up without mail; the link not verifying the address; an expired link working; other sign-ups for the address kept; a taken address's password replaced; the app keeping its insert on accounts or reading pending registrations; the notify role reading the password hash; a link sent to a taken address; the new-account email sent to everyone; the token in the job result; registrations never deleted.

**Not built:** a sign-up that continues an invitation opened in another tab (the person opens the invitation link again).

## Current milestone
**Milestone 015** (production readiness) has started: people can close their account (ADR-0029), backups can be made, restored and rehearsed (ADR-0030), CI runs on GitHub Actions, failures are recorded and watched (ADR-0031), the code has had a security and privacy review, accounts can use two-step verification, required for staff (ADR-0032), personal information past its period is deleted on a schedule (ADR-0033), and payroll uploads and evidence files are encrypted at rest (ADR-0034), an organisation can be closed and is then deleted, with records past 7 years deleted in open ones (ADR-0035), and signing up no longer reveals whether an address has an account (ADR-0036). **Milestone 014** (billing) is set aside. **Milestone 013** (payroll data, ADR-0028 and ADR-0037) is built except the providers themselves: CSV import through a column mapping, raw payloads kept, pay codes mapped by a person, pay runs assessed; employers choose a provider from a list, and sign-in, encrypted tokens and read-only syncs are built against a stand-in. **Milestone 012** (employee portal, ADR-0027) is complete at `/my/`: employees see their own records, entitlements, progression and the pay checks employers share, raise disputes, and download their records. **Milestone 011** (employer portal, ADR-0026) is complete at `/portal/`. **Milestones 004 to 010** are complete. **Investigations of award changes** (ADR-0019) are built on the local Evidence Desk service and verified live with the rules reasoner. **Milestone 008** (classification) is complete, with an OpenAI-compatible provider (ADR-0025). **Milestone 006** is complete: SYNTHETIC hand-worked cases in CI, and 10 MA000001 cases from the award text run against real data (ADR-0024). Official data is published at once, flagged unreviewed (ADR-0022), with a generated base rule set (ADR-0023); MA000001 is calculable in dev, unreviewed. See "Next recommended task".

## Test results (2027-01-01, Windows 11, Node 22.14.0, PostgreSQL 16 in Docker)

| Suite | Command | Tests | Result |
|---|---|---|---|
| Unit (incl. parser regression fixtures; SMTP client against a local test server; CSV and import plan; entitlements; monitoring; authenticator codes; data encryption; payroll provider requests and sign-in) | `npm run test:unit` | 283 | ✅ 283 pass |
| Integration (real DB and HTTP; local fixture server, no live network; employer and employee portal acceptance; payroll; account closure; backups and restores; monitoring; two-step verification; retention limits; encrypted payroll uploads and evidence files; closing an organisation and the 7-year limit; signing up through an emailed link; payroll providers against a stand-in) | `npm run test:integration` | 357 | ✅ 357 pass |
| Security (tenant isolation, route catalogue, knowledgebase integrity, ingest role, extractions, publication policies, unreviewed publication and generated rule sets, notify role and email links, employment links and personal records, employee access, sharing and disputes; payroll guards; account closure; client address behind a proxy; two-step verification and staff powers; encrypted payroll uploads and evidence files; closing an organisation) | `npm run test:security` | 184 | ✅ 184 pass |
| Syntax | `npm run check` | 248 files | ✅ |

**Milestone 007 verification:**
* **Mutation checks**, each caught and then reverted:
  * letting a member verify their own claim;
  * letting a claimed (unverified) link reveal the employee record;
  * letting shared evidence stay visible after the link ends;
  * not snapshotting the current value of a change request;
  * accepting expired invitations;
  * leaving an employer without withdrawing shares;
  * letting `employees.read` (payroll) verify claims.
* **Manual end-to-end** (dev database migrated to 0009, API and worker as host processes, `MAIL_DRIVER=file`, headless Chrome, all SYNTHETIC):
  * the owner invited from the organisation page; the person opened the emailed link signed out, signed in, and accepted;
  * nothing of the employer's was visible to the claim; HR was notified, saw who claimed, and verified;
  * the person saw their record and employment, asked for a correction, recorded a qualification, uploaded a PDF and shared it;
  * the employer saw and opened the evidence, and accepted the correction, which was applied;
  * the person left: the employer lost the evidence (the file link returned 404), and the person kept their qualification and evidence;
  * no JS exceptions, console errors or unexpected dialogs, light and dark.
* **Defects found and fixed during the milestone:**
  * the new trigger functions were executable by PUBLIC (caught by the catalogue test; revoked);
  * a nested array in the employees table rendered as "[object HTMLSpanElement]" (the page's element helper now flattens fully);
  * an earlier browser run hit a stale API process left over from the previous check; all host processes are now stopped by command line, not only their npm wrappers.

**Notifications and email verification:**
* **Mutation checks**, each caught and then reverted:
  * accepting a server that does not offer STARTTLS;
  * emailing unverified addresses (this mutation was first *missed*; the test was strengthened);
  * allowing off-site notification links;
  * verifying an address that has changed since the link was sent;
  * letting people rewrite notification text;
  * a reset that leaves sessions alive.
* The verification test searches jobs, outbox events, the delivery log and the audit log for the emailed token, and finds nothing.
* **Manual end-to-end** (dev database migrated to 0008, API and worker as host processes, `MAIL_DRIVER=file`, headless Chrome, all SYNTHETIC):
  * registered in the browser; the emailed link confirmed the address while signed out, the token was removed from the address bar, and the link did not work twice;
  * “Forgot your password?” → emailed link → new password → signed in with it;
  * a feed retrieval auto-published a rate update: every staff member was notified, and the verified publisher was emailed with a link to the version. Extractions waiting for a decision, and document changes, appeared on the board;
  * the unread count in both headers; mark read, Open (marks read, goes to the staff console), mark all read, and an email setting saved from the page;
  * no JS exceptions or unexpected dialogs, light and dark. The only logged errors were expected responses (401 from `/me` while signed out; 400 on reusing a spent link);
  * none of the 9 emailed tokens appears in the API or worker logs.
* **Defect found in the browser check and fixed:** the unread badge showed “0” instead of disappearing, because its CSS `display` overrode the `hidden` attribute. The check now tests what is displayed.

**Co-signed automatic publication verification:**
* **Forged results are refused by the database:** extraction rows marked "rate_only" with no issues, but with changed clause text, a decrease, a +6% rise on a 5% band, a changed employment type, a staff upload, a warning, or a synthetic source when not allowed, are each refused with the right reason.
* **Mutation checks**, each caught and then reverted:
  * letting the policy creator approve their own policy (guard and constraint);
  * ignoring non-rate pay component differences;
  * ignoring clause differences;
  * ignoring the band;
  * accepting staff uploads;
  * letting staff set `auto_published_policy_id`;
  * granting `kb.auto_publish` to the app role.
* **Manual end-to-end** (dev database, API and worker as host processes, a local SYNTHETIC feed):
  * the second publisher approved the policy in the console (the creator is offered no Approve button);
  * v1 was held for people ("first version");
  * v2 (+3.5%, 5% band) was published automatically;
  * v3 (+8% on one rate) stayed ready, with both reasons shown (over the band, plus the rate-order warning).
  * No JS exceptions, console errors or unexpected dialogs, light and dark.

**Milestone 005 verification:**
* **Mutation checks**, each caught by the new tests and then reverted:
  * letting staff record extraction results (guard no longer requiring the ingest role);
  * letting the ingest role read drafts;
  * skipping the SHA-256 check of stored bytes;
  * letting proposals ignore changes to the published knowledgebase;
  * ignoring cross-reference changes when classifying rate-only changes;
  * downgrading rate decreases from quarantine to a warning.
* **Manual end-to-end** (dev database migrated to 0005, API and worker as host processes, SYNTHETIC documents):
  * an uploaded document was extracted (ready, initial), proposed as a draft by the editor and published by a different publisher;
  * a rate change with one decrease was quarantined. In the console, release without a note was refused, and release with a note succeeded;
  * "Show full comparison" rendered the diff;
  * the **Extract** button on the source page queued an extraction.
* **Admin console** in headless Chrome, light and dark: no JS exceptions, console errors or dialogs. A `<script>`/`onerror` payload inside extracted clause text was displayed as text.
* **Defect found in the browser check (pre-existing since 003) and fixed:** views passed `null` optional sections to `replaceChildren`, which rendered a stray "null" (or "0") at the bottom of the version and instrument pages. All views now render through one helper that skips empty sections.

**MAPD paging and live check (2026-11-25):**
* 3 unit and 7 integration tests against a local stand-in that copies the live response shape (SYNTHETIC records). They cover: every page sent with the key and logged with its own hash; a repeat `unchanged`; the maximum page size by default; a named page fetched exactly; data changing mid-harvest (retryable); missing results (retryable); a misnumbered page (permanent); a failing later page (retryable, logged); and the size limit across pages.
* **Mutation checks**, each caught and reverted:
  * dropping the result-count check;
  * dropping the size budget across pages;
  * dropping the mid-harvest consistency check;
  * stopping after the first page.
* **Live:** see Milestone 004 above.

**Milestone 004 verification:**
* **Mutation checks**, each caught by the new tests and then reverted:
  * letting the app role inherit the ingest role;
  * letting ingested documents be attributed to a user;
  * writing the MAPD key into the retrieval log;
  * removing the content-type check.
* **Manual end-to-end** (dev database migrated to 0004, API and worker as host processes, a local SYNTHETIC document server):
  * the scheduled check stored the document;
  * **Check now** with the same ETag gave 304, `not_modified`;
  * changing the document opened a `content` change with the expected line sample.
* **Admin console** in headless Chrome, light and dark: the ingestion pages rendered with no JS exceptions or CSP errors. A `<script>` line in the retrieved document was displayed as text and no dialog fired. (The only console error was the browser's automatic `/favicon.ico` 404, which predates this milestone.)
* The smoke-test feed was disabled afterwards.
* **Problems found by the new tests and fixed:**
  * The feed triggers raised `check_violation`, which the API deliberately maps to a generic message, hiding why enabling failed. They now raise SQLSTATE 55000, giving a 409 with the explanation.
  * MAPD target validation reported a generic host error instead of the MAPD origin rule.

**Milestone 003 results (for the record):**

**Defects found by tests during this milestone:**
1. Withdrawing a *published* version failed a CHECK constraint because the trigger didn't stamp `withdrawn_at`/`withdrawn_by` on that path. Fixed in `0003` before it was applied to any persistent database.
2. Found in the browser check: plain-text source documents rendered invisibly (white on white) in dark mode. Fixed in CSS.

**Manual verification:**
* Dev database migrated to 0003.
* Staff roles granted via the CLI; an unknown email was correctly refused (exit 1).
* A SYNTHETIC award was seeded through the API (editor → different publisher).
* The admin console was driven in headless Chrome over the DevTools protocol. All pages rendered with no JS exceptions or CSP violations, in light and dark themes.
* A `<script>` payload in clause text was displayed as text, and no dialog fired.
* Signed-out users see the login screen.

## Architectural decisions
[docs/decisions/](docs/decisions/README.md): 0001–0006 (foundation), 0007 RLS allow-list, 0008 sessions, 0009 knowledgebase versioning, immutability and provenance, 0010 ingestion system actor and outbound request policy, 0011 extraction, validation and quarantine (ingest role reads published content), **0012 co-signed automatic publication**, **0013 notifications and email**, **0014 employment links and personal records**, **0015 FWC MAPD award bundles, parser and `as_stated` rates**, **0016 decimal arithmetic**, **0017 rules engine**, **0018 classification**, **0019 investigations of award changes**, **0020 compliance assessments**, **0021 progression**, 0022–0025 (unreviewed publication, generated rules, real-award verification, providers), **0026 employer portal**, **0027 employee portal**, **0028 payroll data**.

## Outstanding work
* **Sources, the remainder:**
  * MAPD: rate limits, and what null-valued rows mean. Rate type codes are confirmed (ADR-0025): AD adult, JN junior, AP apprentice, AA adult apprentice, TN trainee, XT exited traineeship (not adult), CA cadet.
  * Award-text retrieval needs confirmed reuse terms and a sanctioned retrieval method (automated fetches of fwc.gov.au returned 403).
* **Investigations, the remainder:** run a local model (Ollama) against award cases and evaluate it; notifications and screens for findings.
* **008, the remainder:** real criteria per award, employment terms (with 009). An OpenAI-compatible provider is built (ADR-0025); choosing a model is a deployment setting.
* **006, the remainder:** the cases ADR-0017 does not model (listed per award as generation gaps, ADR-0023); linking MA000001's duplicate staff classifications; more real awards in `tests/real-awards`.
* **005, the remainder:**
  * One live MAPD award bundle through the pipeline (blocked by the 403 access block).
  * History import; award-text parsers; PDF parsing.
* S3-compatible storage driver (the filesystem driver is single-node only).
* `kb.progression_paths` (Milestone 010) and structured classification criteria (Milestone 008).
* Deferred from 002: MFA, workplace-scoped memberships.
* Deferred from 007 (ADR-0014): effective-dated employment terms (008), claiming by organisation code, encrypted personal profile fields (015).
* 015, the remainder: listed under Milestone 015 above.
* Email: verify delivery to a real mailbox. The provider is a deployment setting: any SMTP provider (presets in `.env.example`, ADR-0025).

## Known limitations
* **No real legal data has been loaded.** The only knowledgebase content anywhere is clearly labelled SYNTHETIC test data.
* The source-document content endpoint streams inside a database transaction (holds a pooled connection while streaming). Fine for admin-scale use; move streaming out of the transaction before high-volume public use.
* The JSON content editor in the admin console is a raw JSON textarea, which is suitable for staff but not friendly.
* Comparison is structural (field-level); there's no word-level text diff of clause bodies yet.
* Ingestion has no per-host rate limiting beyond the feed interval (minimum 15 minutes) and one check per feed at a time.
* Each feed is a single request; there is no multi-page harvesting.
* Change detection reads the previous document from storage. If it is missing, the change is still recorded, with `previous_document_unavailable`.
* Extractions are validated against the knowledgebase as it was when they ran. A proposal re-checks only that the version in effect is unchanged; other later changes need a new extraction.
* Extraction runs the whole document in memory (bounded by `SOURCE_DOCUMENT_MAX_BYTES`).
* Version comparison does not diff cross-references field by field. Any cross-reference change makes the change structural.
* Notification emails go only to verified addresses. Accounts created before 2026-11-25 are unverified until their owner asks for a link on the account page.
* SMTP is not transactional: a crash between acceptance and recording can send one duplicate email.
* Staff cannot see each other's names (identity RLS), so policies show "you" or a short user id.
* The employer portal's organisation switcher is a single list; with many organisations it is long. The account header now shows one "Employer portal" link instead of every organisation.
* Archived evidence is kept until the account is closed (ADR-0029); a single item cannot be deleted.
* All limitations listed for 001–002 still apply (in-memory global rate limit, etc.). Registration no longer reveals accounts (ADR-0036).
* Every backup is complete on its own, so time and space grow with the stored files. AwardWise does not copy backups off the machine.

## Next recommended task
1. **Product owner actions:**
   * Initial award chosen: **MA000001** (Black Coal Mining). Five of its six feeds were harvested live and are disabled. Penalties failed: the API began refusing every request (403) after about 160 requests in one session. Confirm the subscription's rate limits and quota on the portal.
2. **Then:**
   * MA000001 is published (unreviewed) and its generated rule set is reviewed. Review the version when convenient: the version page → commencement basis → Mark reviewed.
   * MA000001's staff weekend and holiday pay is refused: MAPD lists staff Group A twice (`fwc-90513` with the hourly rate, `fwc-90234` with the penalties). Confirm what the duplicates mean, or write people's rules for staff.
3. **Legal check:** not being sought at this stage (product owner, 2026-11-30; ADR-0025).
4. **After every MA000001 publication:** run `npm run verify:real-awards`. Add cases to `tests/real-awards` for new awards as they are published.
5. **Investigations:** start the service (`npm run awardwise:service` in Evidence Desk) with a shared token, and set `INVESTIGATION_SERVICE_URL` and `INVESTIGATION_SERVICE_TOKEN` in AwardWise's `.env`. Optionally choose a local Ollama model and evaluate it on SYNTHETIC cases before relying on its judgments.
   * The classification AI suggestions (ADR-0018) could use the same local service; that is not built.
6. **Try the employer portal** at `/portal/` (sign in, create or choose an organisation). Real classification needs criteria in the award's rule set; MA000001's generated rule set has none, so the portal explains that instead of listing candidates.
7. **Try the employee portal** at `/my/`. An employee sees a pay check only after the employer shares it from the assessment page (final; a reassessment stays shared).
8. **Try payroll import** at `/portal/` → Payroll: connect a CSV source, import a pay run export, map its pay codes, then assess the pay run.
9. **Product owner actions for 013:** for each payroll provider to offer (Employment Hero, Xero, MYOB, Deputy), a sandbox or test account and an API client registered with the redirect address `https://<host>/portal/`. Each is then built and tested against it (ADR-0037). Until then only CSV import can be chosen.
10. **Next in order:** the rest of 015: load tests and time-limited support access (an outside penetration test and the deployment items need people and hosting); or 013's providers once a sandbox is available.
