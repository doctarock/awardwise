# ADR-0022: Review does not block publication: the unreviewed flag

**Status:** Accepted (decided by the product owner, 2026-11-26). Amends ADR-0009 (four eyes), ADR-0011 (nothing published automatically) and ADR-0012 (co-signed policies). Migration `0016_unreviewed_publication`.

## Context
Awards are made by the Fair Work Commission, not by AwardWise. What AwardWise publishes is its own structured copy of official data, so its calculations can use it. Requiring a person to propose, submit and publish every version before anything could use it meant official data sat idle. The first live award (MA000001, 1,813 components) showed how slow that is. The product owner decided: "the review shouldn't be blocking, it should just have an 'unreviewed' flag."

## Decision
**Automatic publication of official data.** `kb.auto_publish()` (still `SECURITY DEFINER`, owned by the un-assumable `awardwise_autopublish` role, callable only by the worker) is now offered every **ready or quarantined** extraction, whatever triggered it.

**Base conditions** (otherwise nothing is published, and the extraction waits for people):
* The document was retrieved automatically (`http`/`api`, no human uploader). **Staff uploads still go through four eyes**, so one person cannot publish their own document.
* Not synthetic, unless `KB_ALLOW_SYNTHETIC`.
* An open-ended version, newer than every published version of the instrument, with an unused label.
* Not identical to the version in effect.
* The published state still matches what validation compared against. An instrument created after validation makes the extraction stale.

**Which kind of publication:**
* If an active co-signed policy covers the feed and every ADR-0012 condition holds, the version is published as **reviewed**: the policy is the review.
* Otherwise it is published **unreviewed** (`review_status = 'unreviewed'`). The policy's failed conditions are recorded as `policyReasons`, and the extraction's issue codes and status go into the version's provenance.

**The instrument is created** when the knowledgebase does not have it: type, code and title come from the extraction, and authority and source from the document's source. The publishing role may insert only those columns.

**Unknown commencement basis.** `commencement_basis` may be NULL only while unreviewed (CHECK). MAPD does not state it, and AwardWise does not guess it.

**Review afterwards.** A publisher calls `POST /admin/versions/:id/review` with an optional note, and a commencement basis when the source did not state one. Enforced by the version guard:
* only publishers, and only with a user context;
* the reviewer and time are stamped by the database, not by the caller;
* it is the only change a published version accepts besides supersession and withdrawal;
* it cannot change a stated commencement basis, or any content;
* it is final.

Withdrawal (ADR-0009) remains the way to retract a wrong version.

**Everyone sees the flag.** It is read live from the pinned version, never copied into stored results, so it clears as soon as the version is reviewed:
* version DTOs carry `reviewStatus`;
* calculation responses, compliance assessments, classification requests and assessments, and progression carry `kbReviewStatus`;
* the admin console shows an "unreviewed" badge and the review form;
* staff are notified of each automatic publication (`kb.version_auto_published`, now with `reviewStatus`).

## Consequences
* Official data is in use within one worker cycle of retrieval. **Results can be based on data no person has checked.** The flag is the safeguard, together with withdrawal. Consumers (the employer portal, Milestone 011) must show it prominently.
* Quarantined extractions are published too (unreviewed), including rate decreases and large increases. The quarantine issues stay attached to the version for the reviewer. This follows the decision that review must not block.
* `as_stated` components are still never applied automatically by the rules engine (ADR-0015). Rule sets are still published by people (ADR-0016), so a calculation also needs a published rule set.
* Investigations (ADR-0019) treat an unreviewed published version as published. Passing the flag to the Evidence Desk changes the service contract and is a follow-up.
* The security tests now pin that a forged or out-of-band result never gets a reviewed (policy) publication, only an unreviewed one, and that staff can neither create an unreviewed version nor fake a review.
