# ADR-0021: Progression: structures as rule data, eligibility, determinable dates, evidence review

**Status:** Accepted (Milestone 010, 2026-11-26). Migration `0015_progression`. Builds on ADR-0017 (rule sets), ADR-0018 (classification) and ADR-0014 (shared evidence).

## Context
Awards move employees between classifications in different ways: time at a level, time with the employer, gaining a qualification, being assessed as competent, or a mix. An employer and an employee need to know, for each possible move, what is met, what is not, what is not yet known, and when the move can be expected. AwardWise must never invent a requirement, never assume evidence, and never give a date that cannot be worked out.

## Decision
**Structures are rule data:** an optional `progression` section in a rule set (`awardwise.rules/1`). It holds paths `{ id, from, to, clauseKey, requirements }`, each requirement one of:

| Type | Parameters | How it is judged |
|---|---|---|
| `service_at_level` | `minMonths` | Months since the confirmed classification decision's effective date |
| `service_with_employer` | `minMonths` | Months since the employment start |
| `qualification` | `anyOf` codes from the classification section's qualification catalogue | A matching coded qualification the employee has shared with the employer, accepted in an employer review |
| `competency` | `description` | An employer review only |

**No invented requirements.**
* **In the definition:** every path and every requirement must cite a clause (the validator refuses one without), with known mechanisms and catalogued codes only.
* **At evaluation:** a clause or classification missing from the knowledgebase version in effect is refused (`criteria_mismatch`).
* **In the output:** every requirement carries its clause.

**Eligibility** (`packages/progression/src/evaluate.js`, pure and hashed): each requirement is `satisfied`, `unsatisfied` or `unknown`, with its evidence and an explanation.
* **Unsatisfied needs evidence against:** absent evidence is **unknown**. A qualification or competency is unsatisfied only when the latest review rejects it, and only if no other matching shared evidence is still to be reviewed.
* **Path status:**

  | Status | When |
  |---|---|
  | `eligible` | Every requirement is met |
  | `not_yet` | Only time remains |
  | `unknown` | Something is not yet known |
  | `not_eligible` | A requirement that is not time-based was rejected |

**Estimated dates only when determinable.** A date is given only when every requirement that is not time-based is satisfied. It is the day the last time requirement is met, assuming the employment continues in the classification. Otherwise there is no date, and the reason names the open requirements.

**Evidence reviews** (`progression.reviews`, append-only; the latest review of a requirement counts):
* outcomes: accepted, rejected (note required), or more information needed (note required);
* stamped with the reviewer and time by the database; a signed-in person is required;
* optionally linked to the employee's own share, which must still be in effect, over a verified link to this employment;
* only qualification and competency requirements can be reviewed, since time requirements are computed;
* reviews count across the award's rule sets for the same path and requirement IDs, so a rates update does not erase them, and each shows the rule set it was made under;
* audited;
* the employee can read reviews of their own employment.

**Permissions:** progression is movement between classifications, so it uses `classification.read` (to view) and `classification.manage` (to review).

## Consequences
* **Both exit criteria are tested:**
  * per mechanism: service at level, service with the employer, qualification (none, shared, accepted, rejected, rejected with other evidence pending), competency (unknown, latest review counts, more needed);
  * no invented requirements: in the definition, against the version, and in the output.
* **Qualification codes** must match exactly the codes the employee records (`qualificationCode`). Real criteria should use national codes so employees can record them; there is no mapping or fuzzy matching.
* **A withdrawn share** cannot support a new review. An earlier accepted review keeps counting, because the employer verified the qualification; that is recorded with the review.
* **Not built:**
  * an employee view (Milestone 012);
  * screens (011);
  * real progression rules for any award;
  * hours-worked and time-in-training mechanisms, which would need new requirement types with tests.
* **Overlap with investigations:** investigations (ADR-0019) separately project experience-based moves from classification criteria. Progression is the award's own structure and the employer's review.
