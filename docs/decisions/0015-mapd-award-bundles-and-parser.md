# ADR-0015: FWC MAPD award bundles, the MAPD parser and `as_stated` rates

**Status:** Accepted (Milestones 004–005, 2026-11-25). Builds on ADR-0010 (ingestion), ADR-0011 (extraction and quarantine) and ADR-0012 (co-signed automatic publication). Migration `0010_mapd_award_bundles`.

## Context
The FWC MAPD API describes one award through six operations (the award, classifications, pay rates, wage allowances, expense allowances, penalties). Each is paged and carries every published year since 2015. Their paths, parameters and fields were verified from the developer portal and live (see [integrations/fair-work-commission](../../integrations/fair-work-commission/README.md)).

Extraction (ADR-0011) turns **one** preserved document into **one** draft instrument version. A complete award needs all six operations, so they must be retrieved together and treated as one document.

Facts that shape the design:
* Amounts are JSON numbers. Re-serialising them can change their text (`1000.50` becomes `1000.5`).
* Payment frequencies are often wording that is not a structured basis ("per day or shift", "for each meal", "minimum payment per day or shift").
* One year's snapshot can hold phased changes (penalties from 2026-12-01 inside the 2026 snapshot) and carry-overs (an allowance last changed in 2024).
* The meaning of `employee_rate_type_code` (AD, AA, AP, JN) is not documented anywhere seen so far.
* Penalty `rate` has no stated unit. For every one of the 40 base rates sampled (MA000003, 2026), `penalty_calculated_value` = base rate × `rate` / 100.
* The API blocked a key after about 160 requests in a short period. A full award with history is about 110 requests.

## Decision
**Connector `fwc_mapd_award`.** A feed targets `{FWC_MAPD_BASE_URL}/api/v1/awards/{code}`, with no query. One check:
* requests the six operations in a fixed order and pages each one (ADR-0010, update);
* logs every page as its own retrieval with its own hash;
* preserves all six as one document, `awardwise.mapd-award-bundle/1`, whose page bodies are the API's exact bytes.

A part that is not a paged result, or any inconsistency, fails the check as for single feeds. The combined document must fit `SOURCE_DOCUMENT_MAX_BYTES`.

**Pacing.** Consecutive MAPD requests within a check start at least `MAPD_REQUEST_INTERVAL_MS` apart (default 1000 ms). The value must be set from the subscription's published limits once they are known.

**Parser `fwc_mapd_award` 1.0.0.** It drafts the **latest published year** in the bundle, and every rule rests on a verified fact:
* **Exact numbers:** numbers are read as their exact source text, never through floating point.
* **Version start:** the most common pay-rate `operative_from` of that year. A row starting earlier is a carry-over and applies from the version start. A row starting later keeps its own date.
* **Clauses:** one per MAPD clause, with text `not_captured`, because MAPD has no clause text. The clause number is the key when it is usable and unambiguous; otherwise the key is `fwc-clause-<id>`, and the number is kept as the source location.
* **Classifications:** one per `classification_fixed_id`. The level and parent group are kept.
* **Minimum rates:** the base rate (`Weekly` → per week) and the calculated rate (`Hourly` → per hour) are separate components. Any other rate type fails the parse.
* **Allowances:** the dollar `allowance_amount`. The basis comes from the payment frequency when that is exactly a structured basis; otherwise the basis is **`as_stated`**, with the wording kept.
* **Penalties:** `percentage_of_rate` = `rate`, from the verified relation above. They link to a classification through `base_pay_rate_id`.
* **Codes kept, not interpreted:** `employee_rate_type_code`, `is_all_purpose`, MAPD ids and calculated values are recorded as data in `conditions` and `externalIds`. They are never turned into employment types or other rules.
* **No guessing:** an unrecognised value, missing part, unknown reference or over-long text fails the parse with a problem naming the field. The extraction is then quarantined (ADR-0011).

**`as_stated` rate basis** (migration 0010). An amount whose basis is only source wording. `conditions_text` is required (CHECK constraint and content validation). The rules engine (Milestone 006) must never apply an `as_stated` component automatically: a person structures it first.

**Test data.** Real MAPD responses are not committed while legal advice on the terms' re-supply indemnity is pending. Parser fixtures are SYNTHETIC bundles that copy the verified layout exactly (`tests/fixtures/parsers/fwc_mapd_award/make-fixtures.mjs`). The parser was also run locally on the preserved real MA000001 data, with the outcome recorded in BUILD_STATUS.
  * **Update (ADR-0025):** the product owner decided on 2026-11-30 not to seek legal advice at this stage ("we are building an app not running a company"; ADR-0025). Real MAPD responses may now be committed as fixtures, with their provenance (source, retrieval date, CC BY 4.0 attribution).

**Parser 1.1.0 (2026-11-26), after the first live award:**
* **Long decimals:** decimal places beyond four are accepted only when all zeros (exact).
* **Penalty keys:** penalties are keyed `fwc:penalty:<penalty_fixed_id>:<base_pay_rate_id>`, one per base rate.
* **Repeated rows:** rows identical in meaning are merged; conflicting rows are refused.

**Request cap:** `MAPD_MAX_REQUESTS_PER_CHECK` (default 150) stops a check before the volume after which the key was blocked.

## Consequences
* A draft from MAPD still goes through review and the four-eyes publication workflow. Automatic publication applies only under a co-signed policy (ADR-0012).
* Only the latest year is drafted. History (2015 onwards) is preserved in every bundle, but importing it as superseded versions is not built.
* Each classification gets two minimum-rate components (weekly and hourly). Which one a calculation uses is a rules-engine decision.
* `commencementBasis` is left empty: MAPD does not state it. Reviewers must check the award text, e.g. "first full pay period on or after 1 July".
* Group-heading rows (classifications without rates) produce "no minimum rate" warnings. Every clause produces a "text not captured" warning.
* The penalty-percentage rule was verified on one award (MA000003). Each new award's preserved data should be checked the same way before publication.
* A full award check is about 110 requests. Daily checks of many awards need the subscription's limits, and perhaps webhooks (deferred until deployment).
