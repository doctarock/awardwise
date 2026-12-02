# ADR-0020: Compliance assessments, findings, remediation and reassessment

**Status:** Accepted (Milestone 009, 2026-11-26). Migration `0014_compliance`. Builds on ADR-0016 and ADR-0017 (calculation) and ADR-0018 (classification).

## Context
An employer needs to know whether what they paid for a period meets the award minimum. They need it in words that do not overstate certainty, with a record they can rely on later, and with a way to track putting things right. When the rules covering a past period change (a correction, a late publication), earlier assessments must be revisited, not silently kept or silently changed.

## Decision
**An assessment** covers one employment and one pay period of at most 62 days.
* **The input snapshot:** the employment type, the confirmed classification in force at the start of the period (decision, key, the outcome its criteria were assessed at, any reason given), the shifts, public holidays and pay items, and whether the classification changes during the period.
* **Calculation:** the rules engine (ADR-0017), with the rule set and knowledgebase version in effect on the first shift. Both are pinned on the assessment.
* **Reconciliation** (`packages/compliance/src/reconcile.js`, pure).
* **Stored** with SHA-256 hashes of the input and the result. The assessment and its findings are written in one transaction.
* **Immutable**, even for the schema owner, except for supersession.

**Pay items** carry a category: `ordinary`, `penalty`, `overtime`, `casual_loading`, `minimum_engagement`, `allowance`, or `unitemised` for a lump sum. Amounts are 2-decimal strings.

**Five finding categories, decided by rule:**

| Category | When |
|---|---|
| `confirmed_discrepancy` | The calculated minimum exceeds what was paid. Pay is itemised by category, and the classification's criteria were all met |
| `potential_discrepancy` | The same shortfall, but pay was recorded only as a total, or the classification was confirmed although its criteria were not all met. The finding says which |
| `missing_information` | No confirmed classification at the start of the period, the classification changes during it, no hours, no pay, or the engine lacks something (e.g. no rule set in effect). Nothing is calculated from a guess |
| `unresolved_interpretation` | The engine needs interpretation (an `as_stated` allowance, an ambiguous rate), or a category is short while the total is not. Whether one payment offsets another (set-off) depends on the award and the contract, so a person decides |
| `no_discrepancy` | Paid at or above the minimum (saying by how much above) |

**Tolerance.** Each calculated line is rounded to the cent independently, so up to one cent per calculated line is treated as rounding.

**Wording.** Findings come from fixed templates. They never say "breach", "unlawful", "illegal", "violation", "wage theft" or "non-compliance". A potential discrepancy never says "underpaid" or "underpayment": its title begins "Possibly". This is enforced in code (a broken rule throws) and in tests.

**Reassessment.**
* **Triggers:** a published version (`kb.version_published`, `kb.version_auto_published`) or rule set (`kb.rule_set_published`, new).
* **What it does:** it finds the current assessments of that instrument whose pinned version or rule set is no longer the one in effect for their period. It reassesses each with **the same input snapshot**, as the NOLOGIN system actor `awardwise_compliance`.
* **Supersession:** the new assessment names the old one, and only then can the old one be marked superseded. The change is recorded: the previous category, pins and expected total, and whether the result changed.
* **The actor's access:** it reads assessments and published rules only, never employments, classifications or remediation.
* **Manual reassessment:** an employer can reassess manually (`manual_reassessment`).

**Remediation** applies to discrepancy findings only. It goes open → in progress → resolved or dismissed (a note is required). Closing is stamped by the database and is final. One remediation per finding, every change kept in row history, and every action audited.

**Permissions.**
* `compliance.read`: owner, admin, HR, payroll, auditor.
* `compliance.manage`: owner, admin, HR, payroll. Payroll officers assess the pay they run.

## Consequences
* **The exit criteria are tested:**
  * reproducibility: the same input and rules give byte-identical results;
  * reassessment: a rule change supersedes with the same input, and a manual reassessment under unchanged rules records "no change";
  * wording.
* **Correctness rests on the rules engine.** It has been verified only on SYNTHETIC hand-worked cases; real-award verification is still open (Milestone 006).
* **Pay items are entered as JSON.** Payroll import (CSV and providers) is Milestone 013.
* **Employment type** is the employment's current type, with no history yet. A change of type within a period is not detected.
* **No employee view of assessments yet** (Milestone 012). No screens (011).
* **One calculation per assessment:** a period spanning a rule set or version change gets a `missing_information` finding asking to split it.
