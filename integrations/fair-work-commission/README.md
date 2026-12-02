# Fair Work Commission: Modern Awards Pay Database (MAPD) API

What AwardWise knows about the API, and where each fact comes from. Only facts
recorded here may be relied on in code (connector: `packages/ingest/src/connectors.js`).
Terms, licence and access history: [external-dependencies.md](../../docs/architecture/external-dependencies.md).

Access: subscription key issued to the product owner, held only in `.env` as
`FWC_MAPD_SUBSCRIPTION_KEY`, sent in the `Ocp-Apim-Subscription-Key` header.

## GET /api/v1/awards: list of awards

**Source:** the developer portal's operation page (developer.fwc.gov.au,
API `fwc-maapi-v1`), copied by the product owner on 2026-11-25.

Request: `https://api.fwc.gov.au/api/v1/awards[?name][&page][&limit][&award_operative_from][&award_operative_to][&sort]`

| Query parameter | Type | Documented meaning |
|---|---|---|
| `name` | string | Words in the award title. `+` joins keywords with AND (`Mining+Black`). |
| `page` | integer | Page requested. Default 1. |
| `limit` | integer | Results per page. Default 10, **maximum 100**. |
| `award_operative_from` | string | Date the award came into operation, `YYYY-MM-DD`. |
| `award_operative_to` | string | Date the award ceased (was revoked), `YYYY-MM-DD`. |
| `sort` | string | Any of `code, name, award_fixed_id, award_operative_from, award_operative_to, published_year, version_number, last_modified_datetime`, with `asc`/`desc`, comma-separated. Default `code` ascending. |

Responses: `200` `GetAwardsResponse` (`_meta`: PagedResultMetaModel, `results`: object[], `_links`: object[]);
`400` `ApiError` (`errors`: object[]). Media types offered: JSON and XML.

`PagedResultMetaModel`: `current_page`, `page_count`, `limit`, `result_count`
(int32), and the read-only `first_row_on_page`, `last_row_on_page` (int32),
`has_more_results`, `has_previous_results` (boolean).

## Live verification (2026-11-25)

Made with the issued key, from a development machine, outside CI.

* `GET /api/v1/awards?limit=3` → `200`, `application/json; charset=utf-8`.
  The response matched the documented shape. `_links` holds `first`, `last` and `next`
  objects (`href`, `rel`, `method`). Each award in `results` had `award_id`,
  `award_fixed_id`, `code`, `name`, `award_operative_from`, `award_operative_to`,
  `version_number`, `last_modified_datetime` and `published_year`.
* **No `ETag` or `Last-Modified`**, and `Cache-Control: no-store, must-revalidate, no-cache`.
  Conditional requests therefore cannot help, and change detection relies on the content hash.
* Full harvest through the connector (`node --env-file=.env scripts/mapd-live-check.js`):
  2 pages at `limit=100`, 156 results matching `result_count`, preserved as one
  document (`awardwise.paged-api-response/1`, 55,719 bytes). A second run was
  `unchanged`. The key was found in no database table and no stored file.

The response bodies are **not** committed to this repository: re-supplying
MAPD data is subject to the terms' indemnity (cl. 6), pending legal advice.
The test fixtures are SYNTHETIC records that only copy the field names and the paging shape.

## Per-award operations

**Source:** the portal's operation pages, copied by the product owner on 2026-11-25.
`{id_or_code}` is the `award_fixed_id` (`12`) or the award `code` (`MA000012`).
Every operation takes `page` and `limit` (default 10, maximum 100) and returns
`_meta` / `results` / `_links` exactly as above. `400` returns `ApiError`.

| Operation | Path | Other documented query parameters | Documented default sort |
|---|---|---|---|
| One award (all its published versions) | `/api/v1/awards/{id_or_code}` | `award_operative_from`, `award_operative_to`, `sort` | `published_year` desc |
| Classifications | `/api/v1/awards/{id_or_code}/classifications` | `classification_level`, `classification_fixed_id`, `operative_from`, `operative_to`, `sort` | `published_year` desc, `classification_level` asc |
| Pay rates | `/api/v1/awards/{id_or_code}/pay-rates` | `classification_level`, `classification_fixed_id`, `employee_rate_type_code` (comma-separated, e.g. `AD,TN`), `operative_from`, `operative_to`, `sort` | `published_year` desc, `classification_level` asc, `employee_rate_type_code` asc |
| Wage allowances | `/api/v1/awards/{id_or_code}/wage-allowances` | `is_all_purpose`, `allowance`, `operative_from`, `operative_to`, `sort` | `published_year` desc, `allowance` asc |
| Expense allowances | `/api/v1/awards/{id_or_code}/expense-allowances` | `is_all_purpose`, `allowance`, `operative_from`, `operative_to`, `sort` | `published_year` desc, `allowance` asc |
| Penalties | `/api/v1/awards/{id_or_code}/penalties` | `penalty_fixed_id`, `classification_level`, `employee_rate_type_code`, `penalty_description`, `base_pay_rate_Id`, `operative_from`, `operative_to`, `sort` | not stated |

The `employee_rate_type_code` categories are defined in the portal's "Documentation
Guide" (Classification and Penalty tabs), which has **not** been seen yet.

Other operations listed by the portal but not used: four "current individual …
using a fixed identifier" lookups (classification, pay rate, wage allowance, expense
allowance), and five WebhookSubscription operations (subscribe, list, get, update,
delete). Webhooks need a public callback address, so they are deferred until deployment.

### Live verification of the per-award operations (2026-11-25)

Each was called with `limit=2` for a sample award (MA000003, used only to see
shapes; not a product decision). All returned `200`, `application/json; charset=utf-8`,
no `ETag`, `Cache-Control: no-store`, and the `_meta` paging object.

Fields of each result as returned (the portal lists `results` only as `object[]`):

* **Award:** `award_id`, `award_fixed_id`, `code`, `name`, `award_operative_from`, `award_operative_to`, `version_number`, `last_modified_datetime`, `published_year`. One row per published version (12 for the sample).
* **Classification:** `classification_fixed_id`, `clause_fixed_id`, `clauses` (clause number, e.g. `"15.2"`), `clause_description`, `parent_classification_name`, `classification`, `classification_level`, `next_down_classification_fixed_id`, `next_up_classification_fixed_id`, `operative_from`, `operative_to`, `version_number`, `last_modified_datetime`, `published_year`.
* **Pay rate:** `classification_fixed_id`, `base_pay_rate_id`, `base_rate_type`, `base_rate`, `calculated_pay_rate_id`, `calculated_rate_type`, `calculated_rate`, `parent_classification_name`, `classification`, `classification_level`, `employee_rate_type_code`, `operative_from`, `operative_to`, `version_number`, `published_year`, `last_modified_datetime`.
* **Wage allowance:** `wage_allowance_fixed_id`, `clause_fixed_id`, `clauses`, `parent_allowance`, `allowance`, `is_all_purpose`, `rate`, `rate_unit`, `base_pay_rate_id`, `allowance_amount`, `payment_frequency`, `operative_from`, `operative_to`, `version_number`, `last_modified_datetime`, `published_year`.
* **Expense allowance:** `expense_allowance_fixed_id`, `clause_fixed_id`, `clauses`, `parent_allowance`, `allowance`, `is_all_purpose`, `allowance_amount`, `payment_frequency`, `last_adjusted_year`, `cpi_quarter_last_adjusted`, `operative_from`, `operative_to`, `version_number`, `last_modified_datetime`, `published_year`.
* **Penalty:** `penalty_fixed_id`, `clause_fixed_id`, `clause_description`, `classification_level`, `penalty_description`, `rate`, `employee_rate_type_code`, `penalty_calculated_value`, `calculated_includes_all_purpose`, `base_pay_rate_id`, `operative_from`, `operative_to`, `version_number`, `published_year`, `last_modified_datetime`.

Observations that matter for a parser (Milestone 005):
* Amounts and rates are JSON **numbers** (`47.9`, `162.64`). The preserved document embeds each page's text exactly as sent, so a parser can read every number as a decimal string without going through floating point.
* Some rows carry nulls where a value might be expected, e.g. a pay-rate row with all rate fields null and a penalty row with `classification_level` null. Their meaning must be checked against the award text, not assumed.
* Text values can have trailing spaces (`"per occasion "`).
* Results span several `published_year`s, so a full harvest includes history. Sample sizes: 268 classification rows, 268 pay-rate rows, 41 wage allowances, 72 expense allowances, **4,048 penalty rows**.
* A full penalties harvest through the connector: 41 pages, all `200`, 6.5 s in total, preserved as one 2.1 MB document (feed `fwc-mapd-sample-ma000003-penalties`, disabled).

### Initial award feeds: MA000001 (2026-11-25)

The product owner chose MA000001 (Black Coal Mining Industry Award 2020) as the first
award. Six disabled feeds `fwc-mapd-ma000001-{award,classifications,pay-rates,wage-allowances,expense-allowances,penalties}`:

| Feed | Pages at limit=100 | Preserved bytes |
|---|---|---|
| award | 1 | 3,702 |
| classifications | 17 | 771,791 |
| pay-rates | 17 (1,641 rows, published years 2015–2026) | 818,102 |
| wage-allowances | 3 | 139,424 |
| expense-allowances | 1 | 16,123 |
| penalties | **failed at page 62 with 403** | — |

**Access block:** after about 160 requests in a short period that day, every request,
even `limit=1`, returned `403` with the body `{"errors":[{"id":"AccessDenied","detail":"Access Denied","code":"403"}]}`
(declared as `text/html`). This looks like an undisclosed rate limit or quota.
No further requests were made. The subscription's limits must be confirmed on the
portal before feeds are enabled, and the connector should then pace its page requests to match.

Codes seen in the MA000001 pay rates: `employee_rate_type_code` ∈ {`AD`, `AA`, `AP`, `JN`, null};
`base_rate_type` ∈ {`Weekly`, null}; `calculated_rate_type` ∈ {`Hourly`, null}. The
meaning of the `employee_rate_type_code` values is **not** documented anywhere seen so far and must not be assumed.

## Full award harvest (2026-11-26)

`MA000001` as one `fwc_mapd_award` bundle: 132 requests (award 1, classifications 17, pay rates 17, wage allowances 3, expense allowances 1, penalties 93), all 200, at 1 request per second. No block followed.

Findings, all in the published year 2026:
* **Long decimals:** penalty `rate` values are written with 10 decimal places (`330.0000000000`).
* **Penalty IDs:** `penalty_fixed_id` identifies a penalty definition; there is one row per `base_pay_rate_id` it applies to (1,540 rows, 105 penalty IDs, 1,524 distinct penalty and base-rate pairs).
* **Repeated rows:** 16 pairs of rows are identical in every field, including `version_number`.
* **Level numbers:** `classification_level` restarts within each classification group, so levels are not comparable across groups.

## Not yet verified

The "Documentation Guide" (rate type codes and other categories), rate limits,
how far back history goes, and what the null-valued rows mean.
