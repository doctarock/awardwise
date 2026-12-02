# ADR-0018: Classification: structured criteria, candidates, human decisions, AI as a labelled suggestion

**Status:** Accepted (Milestone 008, 2026-11-25). Migration `0012_classification`. Builds on ADR-0017 (rule sets) and ADR-0014 (employments).

## Context
An employer needs to know which award classification applies to an employment. Award classification definitions describe duties, qualifications and experience, often with overlap between levels, and usually decide by the employee's principal duties. AwardWise must:
* help an employer see which classifications fit;
* never decide automatically;
* keep a record of who decided what, on what facts;
* allow AI to help without letting it become the authority.

## Decision
**Criteria are rule data.** An optional `classification` section in a rule set (`awardwise.rules/1`, ADR-0017) holds:
* a duty catalogue (code, description, clause), and a qualification catalogue (code, description);
* per classification, requirements, each citing a clause:
  * `duties` (`anyOf` or `allOf` duty codes);
  * `qualification` (`anyOf` codes);
  * `experience` (`minMonths`).

This reuses the rule sets' dating, four-eyes publication and immutability. The criteria change only when the award's definitions do, not with annual rates.

**Facts are coded.** Duty and qualification codes come from the award's catalogues, plus months of experience. Free text and personal details are not facts. **An absent fact is unknown, never assumed false**; an empty list means "known: none".

**Candidates** (`packages/classification/src/candidates.js`, pure and deterministic):
* **Outcomes:** every classification with criteria is `meets` (all requirements satisfied), `possible` (none unsatisfied, some unknown) or `does_not_meet`. Each lists its satisfied, unsatisfied and unknown requirements, with clauses.
* **Ranking:** meets, possible, does not meet; then higher level first. This is an aid only.
* **`ambiguous`:** set when more than one classification meets the criteria, or none meets and more than one is possible.
* **Reported:** missing facts and classifications without criteria.
* **Validated against the version:** the criteria must match it (classifications and clauses exist), or the assessment is refused.

**Requests and decisions** (schema `classification`, tenant-isolated by RLS):
* **A request pins** the facts, the assessment, the rule set and the knowledgebase version in effect on its as-at date. Its facts and assessment cannot change, even for the schema owner.
* **Decisions are recorded by a signed-in person:** `confirmed` (an assessed classification and a start date), `rejected` (with a reason) or `needs_evidence` (with a reason; the request stays open).
  * The database sets `decided_by` from the session.
  * It refuses a decision without a person.
  * It refuses to confirm a classification that was not assessed.
  * It requires a reason to confirm one whose criteria are not all met.
  * It keeps a snapshot of the facts and assessment.
* **Decisions are append-only.** A request is confirmed or rejected only by recording a decision; a person may withdraw an open request. System roles (ingest, notify) cannot read or write classifications.
* **Permissions:** `classification.read` (owner, admin, HR, payroll, auditor) and `classification.manage` (owner, admin, HR).

**AI is a labelled suggestion** (`packages/ai`):
* **Provider interface:** a provider gets only the coded facts, the candidates and the catalogues; no names, emails or record contents.
* **Strict output check:** it must name one assessed classification, give a rationale, and cite clauses of the version, with no other fields. Otherwise it is discarded (HTTP 502).
* **Stored apart:** accepted output is stored as `ai_suggestion`, labelled by a database CHECK and recording who asked. It is never linked to a decision; a decision needs a person.
* **No provider is integrated** (`AI_PROVIDER=none`, the only value). The suggestion route answers 409 until a provider is chosen. Its terms and data handling must be reviewed first, because facts about employees would leave AwardWise.
  * **Superseded by ADR-0025:** `AI_PROVIDER=openai_compatible` connects any OpenAI-compatible server. Choosing a hosted or local provider is now a deployment setting.

## Consequences
* The exit criteria are tested:
  * multi-candidate ambiguity (several met, several possible, nothing stated);
  * nothing confirmed automatically: an assessment holds no decision, and requests stay open until a person decides;
  * AI output never becomes a decision: it is a separate table, needs a person to have asked, and is followed by no decision without a person.
* **No real criteria yet.** Real criteria have to be written from each award's classification definitions, cited clause by clause, and published by four eyes. None exist yet.
* **Coded facts can miss nuance.** A person reviews the duties, and the decision records the reason.
* **Employment terms come later.** A confirmed decision records the classification and its start date for an employment. Effective-dated employment terms (instrument, classification, rate) that the compliance assessments (009) will read are built with 009.
* **Not built:** progression between classifications (Milestone 010), evidence requests linked to personal evidence shares, and screens (employer portal, 011).
