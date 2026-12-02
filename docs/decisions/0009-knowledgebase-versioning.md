# ADR-0009: Knowledgebase versioning, immutability and provenance

**Status:** Accepted (Milestone 003)

## Context
AwardWise must never overwrite historical legal information. It must reconstruct which rules applied on any historical date, and link every rule to the exact instrument version, clause and source document. Errors in extracted data will happen and must be correctable without destroying the record of what was previously published.

## Decision
* **Identity vs content.** `kb.instruments` is the stable identity (type + code, e.g. a modern award ID). All legal content hangs off `kb.instrument_versions`, which are effective-dated (`effective_from` inclusive, `effective_to` exclusive).
* **Lifecycle** (enforced by trigger `kb.guard_version_update`):
  `draft → in_review → published → superseded`, and any non-withdrawn state `→ withdrawn` (terminal).
  * Content (clauses, definitions, cross-references, classifications, pay components) can change only while the version is a **draft**. This applies even to the schema owner.
  * Once published, only the transition fields can change: `effective_to` (once, from NULL), `superseded_*` and `withdrawn_*`.
  * Publishing, superseding and withdrawing need the `kb_publisher` or `platform_admin` role, checked in the database. The publisher must not be the person who submitted the version ("four eyes").
* **No overlaps.** An exclusion constraint (`btree_gist`) guarantees that published and superseded versions of one instrument never overlap. Publication supersedes the version in effect on the new start date, atomically.
* **Corrections** are withdrawals plus replacements, never edits. A withdrawn version and its content remain stored.
* **Bitemporal queries.** `kb.version_as_at(instrument, date, known_at)` answers "what applied on *date*, according to what AwardWise had published at *known_at*". Later supersessions and withdrawals are ignored for earlier `known_at`, so past assessments can be explained exactly.
* **Commencement semantics.** `commencement_basis` records whether a version applies from a calendar date or from the first full pay period on or after it, as award variations commonly do. Per-employee resolution belongs to the rules engine (Milestone 006).
* **Provenance.**
  * Every version cites a preserved `kb.source_documents` row: append-only, SHA-256 content-addressed, with retrieval metadata.
  * Every classification and pay component cites a clause key of the same version (composite FK).
  * A pay component may additionally cite its own source document (e.g. a structured pay-rate API snapshot).
  * Clause text that hasn't been captured yet is marked `not_captured` rather than invented.
  * Clause content hashes are computed by the database.
* **Stable keys** (`clause_key`, `classification_key`, `component_key`) let versions be compared structurally.
* **Synthetic data** is flagged at the source (`kb.sources.is_synthetic`). `KB_ALLOW_SYNTHETIC=false`, which production requires, hides it from users and blocks its submission and publication.

## Consequences
* Corrections are slower (withdraw, replace, review), by design.
* A withdrawn published version can leave a gap in coverage until a replacement is published. The API reports this.
* Pay components are scoped to their version. A rate change means a new version, which matches how awards are varied by determination.
* Automatic publication of validated rate-only changes (Milestone 005) will need a system publisher identity that satisfies the four-eyes rule (e.g. an automated validation plus a recorded human approval policy). That design is deferred to Milestone 005.
