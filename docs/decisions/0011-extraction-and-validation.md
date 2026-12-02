# ADR-0011: Extraction, validation and quarantine; ingest role reads published content

**Status:** Accepted (Milestone 005, source-independent part). Amends ADR-0010 (ingest role privileges). The open question on automatic publication is settled by [ADR-0012](0012-co-signed-automatic-publication.md).

## Context
Retrieved documents (ADR-0010) must become structured knowledgebase content without anyone retyping it, and without a parsing mistake reaching users. Extraction must be reproducible: the same bytes and parser must give the same result, and every published rate must trace back to the document, the parser and the version of the parser that produced it. Validation compares new content with what is already published, which the ingest role could not read.

No official source format has been verified yet (no MAPD key; FWC award text terms still under review), so no source-specific parser can be written honestly.

## Decision
* **Parsers are pure, named and versioned** (`packages/ingest/src/parsers`). No network, database, clock or randomness. Every extraction records `parser` and `parser_version`. Regression fixtures (`tests/fixtures/parsers`, all SYNTHETIC) pin the exact output; a changed output needs a version bump and a reviewed fixture diff.
* **The first parser reads AwardWise's own format** (`awardwise.kb-content` v1): instrument, version metadata and content in the admin import shape. It lets staff-prepared documents flow through the same pipeline. Parsers for official formats are added only from real, preserved responses.
* **Extraction runs in the worker as the ingest role.** Staff request one for any preserved document (`ingest.extract`), or a feed names a parser and every detected change is extracted automatically (`ingest.extract_change`, subscribed to `ingest.change_detected`). The stored bytes are checked against their SHA-256 before parsing.
* **Validation produces issues with three severities**: `error` (unusable → `failed`), `quarantine` (plausible but unusual → `quarantined`, needs a staff release with a note) and `warning`. Checks include: the same structural rules as a staff import and the draft-submission checks; synthetic content in a non-synthetic source; unknown or revoked instrument; a start date not after the latest published version; zero minimum rates; and, against the published version in effect on the extracted start date, rate decreases, increases above `INGEST_RATE_REVIEW_PERCENT` (default 10), removed components or classifications, and redefined components. These are review triggers, not legal rules. Rate arithmetic is exact (BigInt fixed point, ADR-0004).
* **Change classification**: `initial`, `identical`, `rate_only` (only amounts/percentages of existing pay components changed; clauses, definitions, classifications and cross-references identical), or `structural`.
* **Nothing is published automatically.** A ready extraction becomes a DRAFT version only when a staff member with `kb.edit` proposes it. The draft cites the document and records the extraction in its provenance, and then follows the normal four-eyes workflow (ADR-0009). A proposal is refused if the published knowledgebase changed since validation.
* **The database enforces the lifecycle** (`ingest.guard_extraction`): only `awardwise_ingest` records a result, once; release, rejection and proposal need a user context and are stamped; a proposal must cite a draft of the same document; terminal states are final. Column privileges split results (ingest role) from decisions (staff).
* **Ingest role privileges (amends ADR-0010).** The role may now read `kb.instruments` and, through RLS, only *published* versions and their content (the same material every signed-in user can read), plus documents that have an extraction requested. It still cannot read drafts, tenant, identity or audit data, and cannot write any knowledgebase content.

## Automatic publication of rate-only changes (settled by ADR-0012)
The milestone plan allows auto-publication "only for validated rate-only changes". It is **not implemented**. It needs a product and legal decision because it removes the second human from publication. A possible design, for the product owner to accept or reject:
1. A standing **publication policy** per instrument (or feed), created by one publisher and approved by another, so the four-eyes rule applies to the policy instead of each version.
2. Auto-publish only when: change class `rate_only`; zero issues of any severity; every changed rate within a policy band (e.g. 0–X % increase); source not synthetic; the policy is active and unexpired.
3. Publication by a dedicated system publisher identity recorded in the version's provenance with the policy id, and an immediate notification to staff, who can withdraw.

The product owner chose the co-signed policy design. It is implemented as described in ADR-0012.

## Consequences
* Every published draft can be traced to a document hash, a parser version and an output hash.
* A parser bug cannot silently change content: the regression fixtures and the version field make it visible.
* The ingest role's read access to published content is intentional and pinned by `tests/security/ingest.test.js`.
* Quarantine adds a human step for unusual changes; the threshold is configurable.
