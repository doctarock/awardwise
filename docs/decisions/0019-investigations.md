# ADR-0019: AI-assisted investigations of award changes, with evidence and an audit trail

**Status:** Accepted (2026-11-26). Migration `0013_investigations`. Uses Evidence Desk, built on Speck (its own repository, branch `awardwise-investigation-service`), as a separate local service. Builds on ADR-0015 (MAPD), ADR-0017 (rule sets) and ADR-0018 (classification).

## Context
The product owner wants AwardWise to investigate and predict award changes for employees, with evidence behind every conclusion and an audit trail. The changes are new rates (the annual wage review), award variations, progression and reclassification, and questions employees raise. The findings are shown to employers and employees. The product owner chose:
* local models only;
* a separate service;
* findings visible to employers and employees.

**Evidence Desk** (a Speck plugin) investigates a case as competing explanations with fact rules, and evidence records released in stages. When a source corrects a record, it revises its belief and records why. Its conclusion is `supported`, `leading` or `unresolved`, with the records it rests on and an execution trace. It runs on deterministic fact rules or on a model, and Speck caps the weight of model-judged evidence.

## Decision
**A separate, local service.** Evidence Desk gains an AwardWise service (`npm run awardwise:service`):
* **Access:** it is bound to loopback and requires a bearer token of at least 32 characters. Browsers are refused.
* **Stateless:** it replays each whole case from scratch, as `npm run investigate` does, and returns the result, the trace, and SHA-256 hashes of the input and result.
* **Local models only:**
  * The deterministic rules reasoner is allowed.
  * Ollama, or an OpenAI-compatible endpoint on a loopback or private address, is allowed.
  * Meterless is refused even on 127.0.0.1, because it routes calls to hosted models. NVIDIA is refused as a hosted API.
* **Checked on AwardWise's side as well:** AwardWise refuses a service URL that is not loopback or private, or that lacks a token.

AwardWise keeps its single runtime dependency (`pg`). The service is not imported.

**Cases are compiled by AwardWise, deterministically** (`packages/investigations/src/compile.js`). There are two kinds; they cover all four requested topics.
* **`award_change`** (wage review and new rates, award variations), triggered by:
  * a published version (`kb.version_published`, `kb.version_auto_published`);
  * a validated draft extraction (`ingest.extraction_completed`), which is a prediction before publication.

  Evidence: each newer version or draft, compared with the version in effect *for the employment's classification*. The facts are `rate.direction`, `terms.other` and `classification.status`. The explanations: the rate rises (with the amounts), nothing changes, other terms change, or the classification has gone and must be reviewed.
* **`progression`**, triggered by a confirmed classification (`classification.decided`).
  * Evidence: the decision, the assessment now (experience counted from the employment start date, and the facts recorded for the decision), and a **projection** at each date when experience alone brings a higher classification within reach (labelled PROJECTION).
  * Explanations: the classification stands, or the employee is due to move to each higher classification.
* **Employee and employer questions** (`POST /me/employment-links/:linkId/questions`, `POST /organisations/:orgId/employments/:id/investigations`) start either kind for that employment, once per kind per day.

**Corrections are stated, never inferred.**
* A newer draft for the same date replaces the earlier draft.
* A reviewed publication replaces the draft it came from **only where they disagree**; where they agree, both count, as independent agreement.
* Every assessment restates every criterion, so a later one makes the earlier out of date.

**Data minimisation.** A case contains:
* an opaque case reference;
* the award, the classification titles, dates, amounts and coded facts.

It never contains names, emails, employee records or the employment ID.

**The system actor** `awardwise_investigate` (NOLOGIN, assumed but never inherited) does all the writing:
* it reads only what the compilers need: employments (no personal fields), classification requests and decisions, *published* knowledgebase material and rule sets, and *validated* draft extractions;
* it writes only to `investigation.*` and the outbox.

The app role only reads:
* an organisation's own cases (`investigations.read`);
* an employee's own cases, over a verified link.

**Auditability.**
* Each run keeps the exact input sent, its SHA-256 (computed on the stored form, so it equals the service's hash of what it received), the result, the trace, the reasoner and model, and the service version.
* A result whose input hash differs from AwardWise's is refused.
* A lost job is resubmitted, at most three times.
* Finished runs, and the input of any run, cannot be changed, even by the owner.
* Requests and questions are audited.
* Every finding states, with each record:
  * what it is in AwardWise (version, draft, decision, assessment or projection);
  * whether it supports the conclusion, contradicts it, is context, or no longer counts (and why).

**Labelled, never authoritative.** Every finding carries the label "An AI-assisted investigation of AwardWise's own evidence. It is a prediction, not legal advice, and it does not change anyone's pay." Investigations never feed pay calculations (ADR-0017) or classification decisions (ADR-0018).

## Consequences
* **Verified against the real service:** the four compiled SYNTHETIC cases gave the expected conclusions, and the input hashes agreed:

  | Case | Conclusion |
  |---|---|
  | Draft alone | Leading |
  | Draft, then the agreeing publication | Supported |
  | Draft corrected to no change | Unresolved, pointing to no change |
  | Progression | Stays now; points to the move at the projected date |

  The same cases are a contract test in the service's own suite.
* **The model has not been exercised:** with the rules reasoner the result is reproducible from the input. No local model has been run against award cases yet, and with a model, conclusions vary between runs; the trace records the model's judgments.
* **Notification is still to come:** employers and employees see findings through the API. Notifications for completed investigations (`investigation.completed` is emitted) and the portal screens (011, 012) are still to come.
* **Not covered:**
  * award text reasoning (no reuse terms yet);
  * allowance or penalty eligibility beyond the classification's components;
  * enterprise agreements;
  * a pay period that spans several rule sets.
* **Operation:** run the service beside the worker. The worker must run the `investigate` queue (`WORKER_QUEUES` includes it by default). Without `INVESTIGATION_SERVICE_URL`, runs are recorded as `not_configured` and nothing leaves AwardWise.
