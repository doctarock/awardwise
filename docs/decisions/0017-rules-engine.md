# ADR-0017: The rules engine: rule sets as data, a pure evaluator, explanation traces

**Status:** Accepted (Milestone 006, 2026-11-25). Migration `0011_rule_sets`. Uses ADR-0016 for arithmetic.

## Context
AwardWise must calculate award entitlements deterministically and explainably, with no hard-coded award rules and no LLM in the calculation. The knowledgebase already holds each award version's clauses, classifications and pay components (amounts and percentages), and annual rate changes arrive as new versions (MAPD, ADR-0015). What it does not hold is *how* those components apply: which hours attract which penalty, when overtime starts, minimum engagements, which claims trigger which allowances.

## Decision
**Rule sets are data** (`kb.rule_sets`, format `awardwise.rules/1`, validated by `packages/rules/src/definition.js`):
* **Effective-dated per instrument,** and independent of knowledgebase versions. A rule set says how components apply and references them by **component key**. It never contains an amount or a percentage, so annual rate changes need no rule change.
* **Each rule cites a clause,** and evaluation refuses a rule whose clause is not in the version in effect.
* **Thresholds and windows** the award states ("after 7.6 hours", "19:00 to midnight", "3 hours minimum") are rule fields.
* **Ambiguity is refused when the rule set is validated:**
  * every penalty has a unique priority;
  * at most one overtime rule and one minimum-engagement rule per employment type;
  * time windows do not cross midnight (split them into two rules).
* **Casual loading must be stated explicitly** on each penalty and overtime rule: `included` (the component's percentage already contains it, as MAPD casual rows do) or `additional`. Minimum-engagement rules state it too (`additional` or `not_applied`).
* **Lifecycle:** the same as knowledgebase versions, enforced by dedicated database guards. Drafts are edited by staff, submitted, and published by a *different* publisher. Publishing supersedes the rule set in effect. Published rule sets are immutable, even to the schema owner, and never overlap. `kb.rule_set_as_at()` gives bitemporal selection. The definition's SHA-256 is always computed by the database.

**The evaluator** (`packages/rules/src/evaluate.js`) is a pure function of (definition, rule set metadata, knowledgebase version and its content, input). It uses no database, clock, randomness or floating point. Its semantics are fixed by the engine:
* **Shift times:** local wall-clock times. Unpaid breaks are explicit intervals.
* **Overtime:** worked minutes beyond the daily threshold, in time order, split across the tiers. They are paid at the overtime rate only, attributed to the shift's start date.
* **Penalties:** ordinary minutes are split at midnight and at the windows of that day's penalty rules (weekday, or public holiday). The highest priority applies; with none, the rate is 100 %.
* **Casual loading:** a separate line on ordinary minutes, and on penalty, overtime or top-up minutes whose rule says `additional`.
* **Minimum engagement:** a short shift is topped up at the ordinary rate.
* **Allowances:** the basis comes from the component.
  * Per occasion and per km take a claimed quantity.
  * Per shift, per day and per week count shifts, dates or weeks (`weekStartsOn`).
  * Per hour uses the worked hours.
  * `as_stated`, `per_year` and percentage allowances are refused, never guessed.
* **Rounding:** each line is rounded once, by rule data. The total is the sum of the lines.
* **Refusal, not a guess:** the engine stops with a named reason (HTTP 422 `calculation_refused`). Examples: a missing or ambiguous ordinary rate, a component not in effect on the date, a wrong component kind, an uncited clause, a period spanning a rule set or version change.

**Explanation.** Every line records:
* its rule, the clause the rule cites, and the component's key, start date and clause;
* the minutes or quantity, the hourly rate and the percentage;
* the formula and the rounded amount.

The trace records each ordinary-rate derivation, each shift's worked and overtime split, and each time segment with the candidate rules and the one applied.

**Reproducibility.** The result carries the engine version, the definition hash, the content hash and the input hash, and contains no time or identifier from the run. The same inputs give byte-identical canonical JSON. A committed snapshot of every case's full result (`tests/fixtures/rules/results.json`) fails the tests if any output changes, so an engine change must bump `ENGINE` and be reviewed.

**Verification.** `tests/fixtures/rules/cases.json` holds SYNTHETIC cases. Each has a hand-worked calculation from the synthetic award's figures, independent of the engine code, recorded with the case. They are checked in the unit suite and again through the API against a published knowledgebase version.

**API** (staff, `/api/v1/admin`):
* rule sets: list, create, get, edit, submit, return, publish, withdraw;
* evaluation with a given rule set (e.g. a draft under review);
* evaluation with what is published as at the first shift's date.

Evaluation stores nothing. Assessments that store pinned results belong to Milestone 009.

## Consequences
* **Real verification is still to come.** The synthetic cases prove the arithmetic and semantics. Milestone 006's exit criterion of *independently verified* cases for a real award needs that award's published rules and rates, and an independent source, such as the FWO pay guides or calculator for the same dates, recorded per case.
* **Not modelled yet** (each would be added as rule data with tests):
  * weekly or roster-cycle overtime;
  * all-purpose allowances added to the base rate;
  * junior and apprentice rate percentages (MAPD's rate type codes are not interpreted, ADR-0015);
  * breaks between shifts, shift allowances by start time, annualised salaries, leave loading;
  * time zones and daylight-saving transitions (inputs are wall-clock times).
* **One version, one rule set per request:** a pay period that spans a rule set or version change must be split by the caller.
* **No console screen yet:** the admin console has no rule set screen; the API is the interface. The employer and employee portals (011, 012) and assessments (009) will consume the engine.
