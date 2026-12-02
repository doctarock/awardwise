# ADR-0012: Co-signed automatic publication of rate-only increases

**Status:** Accepted (Milestone 005; decided by the product owner, 2026-11-24). Settles the question left open in ADR-0011. Refines the four-eyes rule of ADR-0009 for one narrow case.

## Context
Award minimum rates change every year (annual wage review), usually by a uniform percentage, with no change to the award's wording. Requiring two people to review and publish each such version is slow, but publishing without a person removes the four-eyes control that protects legal data (ADR-0009). The milestone plan allows automatic publication only for validated rate-only changes.

## Decision
**Four eyes moves from the version to a standing policy.**
* A **publication policy** (`kb.publication_policies`) covers one instrument and one feed. It states the largest permitted increase (`max_increase_percent`), a validity period of at most 366 days, and a rationale.
* One publisher creates it and a **different publisher approves it**. This is enforced by the database (guard trigger and a CHECK constraint). Its terms cannot change after creation: revoke it and create another. Any staff member can revoke it (with a reason), and revocation is final. Approving a renewal revokes the previous active policy in the same transaction.
* The API refuses a band above `INGEST_RATE_REVIEW_PERCENT`, since larger increases are always quarantined anyway.

**Only a narrow class of change qualifies.** A version is published automatically only when *all* of these hold:
1. The extraction came from a **feed change** (`trigger = 'change'`), and the document was retrieved automatically (`retrieval_method` http/api, no human uploader). Staff uploads never qualify, so one person cannot use a policy to publish alone.
2. An **active, approved, unexpired policy** exists for that instrument and feed.
3. The extraction is `ready` with **no issues at all**, warnings included, and classed `rate_only`.
4. A published, open-ended version is in effect, and the new version starts after it. **The first version of an instrument is always published by people.**
5. The **database's own comparison** (below) finds that clauses, definitions, cross-references, classifications and every non-rate field of every pay component are identical, at least one rate changed, no rate decreased, and every increase is within the band (exact `numeric` arithmetic).
6. The document states a version label and commencement basis, the label is unused, the version is open-ended, and the source is not synthetic (unless `KB_ALLOW_SYNTHETIC`, which production forbids).

**The database decides, independently of application code.**
* `kb.auto_publish(extraction, allow_synthetic)` is a `SECURITY DEFINER` function owned by the NOLOGIN role `awardwise_autopublish`. No role can assume or inherit that role (checked at migration and by tests).
* Only the ingest role (the worker) may execute it.
* It re-derives condition 5 from the stored extraction output and the published content in SQL, so a forged or buggy validation result cannot publish anything.
* The version triggers allow the publishing path only for that role. Staff cannot set `auto_published_policy_id` themselves.
* The function records its decision on the extraction once (`auto_publication`: outcome, policy, reasons). If the change is not eligible, the extraction stays `ready` for the normal human path, and the reasons are shown.

**Publication is attributable and reversible.**
* The new version records `auto_published_policy_id`, and its provenance names the policy's creator and approver, the extraction, the parser version and the document hash.
* `published_by` and `submitted_by` are NULL: no individual published it.
* A system audit event (`kb.version.auto_published`) and an outbox event (`kb.version_auto_published`) are recorded. Notifications will subscribe to that event when they exist.
* An automatically published version is as immutable as any other. To undo one, withdraw it (ADR-0009).

## Consequences
* Annual rate updates from a trusted feed can go live without waiting for two reviewers. Anything unusual still waits for people.
* The policy approval *is* the second pair of eyes. Publishers approving a policy are approving every qualifying update from that feed for up to a year. The console makes this explicit, and approval asks for confirmation.
* Until notifications exist (Milestone 007 or later), staff learn of automatic publications from the audit log, the extraction list and the version pages.
* No real feed exists yet (Milestone 004), so the path has been exercised only against SYNTHETIC documents served locally.
