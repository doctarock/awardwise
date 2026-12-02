# ADR-0016: Decimal arithmetic with scaled BigInt and explicit rounding

**Status:** Accepted (Milestone 006, 2026-11-25). Settles the choice deferred by ADR-0004.

## Context
ADR-0004 requires decimal-exact money from end to end and deferred the arithmetic library to the rules engine. The candidates were `decimal.js` (a dependency) and fixed-point arithmetic on JavaScript `BigInt`. The project allows a new runtime dependency only with a written justification (overview, principle 6). Pay calculations need exact sums and products. They also need divisions (a weekly rate ÷ 38, minutes ÷ 60) whose rounding is stated, and some awards state it in their own text.

## Decision
* `packages/rules/src/decimal.js` represents a value as `{ int: bigint, scale }` (int ÷ 10^scale). No dependency is added.
* **Exact operations:** addition, subtraction and multiplication. Scales add, so nothing is lost.
* **The only inexact operation is `divRound(a, b, places, mode)`.** Every call names the number of decimal places and a rounding mode: `half_up` (away from zero), `half_even`, `down` (toward zero) or `up` (away from zero). An unknown mode is refused even when the division is exact.
* **Money is never a JavaScript number.** `dec()` accepts only decimal strings (or BigInt), so `dec(0.1)` throws. `toFixed` refuses to drop digits; a value must be rounded explicitly first.
* **Where rounding happens is rule data, not engine policy** (ADR-0017):
  * the ordinary hourly rate derived from a weekly rate (e.g. ÷ 38, 4 places, half up);
  * each pay line (e.g. 2 places, half up).
  * A line amount is computed exactly as minutes × rate × percentage, then divided by 6000 **once**, so a line is rounded exactly once.
* The ingestion review helpers (`packages/ingest/src/decimal.js`, 4-place scaled BigInt) stay as they are. They support review heuristics, not legal calculations.

## Consequences
* Results are exact and reproducible on every platform, with no floating-point edge cases.
* The total is the sum of the rounded lines, as payslips show it. Rounding the total of unrounded lines instead would be a different rule, and would have to be added as rule data.
* There is a small amount of arithmetic code to maintain. Unit tests cover every rounding mode on positive, negative and tie values, and mutation checks confirm the half-up tie is tested.
