# ADR-0010: Source ingestion as a restricted system actor

**Status:** Accepted (Milestone 004). The ingest role's privileges are amended by [ADR-0011](0011-extraction-and-validation.md) (read-only access to published content; extraction results).

## Context
Ingestion runs in the worker, with no user session. Every knowledgebase table is protected by RLS keyed on a staff user (`app.is_platform_admin()`), so the worker can't write preserved documents as itself. The options were:

1. Give the worker a fake staff user. That would blur the audit trail, and the worker would hold every staff privilege, including editing instruments.
2. Add SECURITY DEFINER functions for ingestion writes. That would widen the reviewed bypass allow-list (ADR-0007) for a whole subsystem.
3. Use a database role scoped to exactly what ingestion needs.

Ingestion also makes outbound HTTP requests to URLs that staff configure. That is an SSRF and data-exfiltration risk unless it is bounded.

## Decision
* **System actor role.** Migration 0004 creates `awardwise_ingest`: NOLOGIN, NOSUPERUSER, NOBYPASSRLS. It is granted to `awardwise_app` `WITH INHERIT FALSE, SET TRUE` (PostgreSQL 16), so the app role holds none of its privileges unless a transaction runs `SET LOCAL ROLE awardwise_ingest`. Only `packages/ingest/src/runner.js` does this, and a security test enforces it.
* **Least privilege.** The table-level privileges below are pinned by `tests/security/ingest.test.js`.

  | Object | Privileges |
  |---|---|
  | `ingest.*` | Read, insert runs, retrievals and changes. Update only feed *state* columns and run status. |
  | `kb.sources` | Read. |
  | `kb.source_documents` | Read and insert, **only for sources that have a feed**, only with retrieval method `http` or `api`, and never attributed to a user. |
  | `platform.jobs` | Insert (the scheduler). |
  | `platform.outbox_events` | Insert (the scheduler). |

  It cannot read tenant, identity or audit data, or knowledgebase content. It cannot change feed configuration, and it cannot update or delete anything append-only.
* **Records instead of user audit events.** Every run (`ingest.runs`) and every request made (`ingest.retrievals`, append-only) is recorded, with conditional request headers only. Credentials are never stored. Staff actions on feeds and changes go to `audit.events` as usual.
* **Outbound request policy** (`packages/ingest/src/url-policy.js`, applied at feed creation, before each request and to every redirect target):
  * https only; http is allowed only with `INGEST_ALLOW_INSECURE_HTTP`, which production forbids.
  * The host must exactly match `INGEST_ALLOWED_HOSTS`. The default is an empty list, so nothing can be retrieved until an operator lists hosts.
  * No credentials or secret-looking query parameters in URLs.
  * Bounded redirects, size (`SOURCE_DOCUMENT_MAX_BYTES`) and time (`INGEST_FETCH_TIMEOUT_MS`).
  * Accepted media types only; PDF signature and JSON validity are checked.
* **Sanctioned basis.** A feed can't be enabled until its source's terms of use have been reviewed (`kb.sources.terms_reviewed_on` is set). This is enforced by a trigger.
* **Connectors don't invent APIs.**
  * `http_document` fetches one URL.
  * `fwc_mapd` uses only what has been verified: the server origin, and a subscription key sent in the `Ocp-Apim-Subscription-Key` header. Staff set the exact request URL from the portal documentation once access is granted. The key is never sent to a redirect target (the connector does not follow redirects), never stored, and is redacted from logs.
* **Change detection is mechanical.** A new hash produces an `ingest.changes` row (`initial`, `content`, or `format_only` when the JSON is identical in canonical form) and an `ingest.change_detected` outbox event. Staff acknowledge or dismiss changes; review is one-way and stamped by the database. Detection never alters the knowledgebase: extraction and publication remain Milestone 005 and four-eyes (ADR-0009).

## Consequences
* Each new kind of system work should get its own scoped role rather than reuse this one.
* The `SET LOCAL ROLE` boundary is enforced by code review and a source scan, not by the database, since the app role can assume the role. The same trust already applies to `app.user_id`. RLS defends against forgotten filters, not against hostile application code.
* Operators must maintain `INGEST_ALLOWED_HOSTS`. Removing a host stops its feeds at the next check (permanent failure, visible in the run log).
* Pagination and multi-request API harvesting are not supported. The MAPD connector makes one request per feed until the real API's paging is verified.
  * **Update (2026-11-25):** MAPD paging was verified live (`page`/`limit` and a `_meta` object). A connector may now supply a pager. The runner requests every page and checks each one: page number, unchanged totals, and the result count adding up. A failure is retryable when the data changed mid-harvest, permanent otherwise. Each page is logged as its own retrieval with its own hash, and the pages are preserved together as one document (`awardwise.paged-api-response/1`, each page body embedded byte for byte) within `SOURCE_DOCUMENT_MAX_BYTES`. A feed URL that names a `page` gets exactly one request.
