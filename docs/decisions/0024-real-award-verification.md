# ADR-0024: Real-award verification, and refusing where a penalty family is silent

**Status:** Accepted (2026-11-27). Closes Milestone 006's exit criterion. Builds on ADR-0017 (rules engine), ADR-0023 (generated base rules). Engine `awardwise-rules/1.2.0`.

## Context
Milestone 006 required calculations for a real award to be checked against an independent source. MA000001 (Black Coal Mining Industry Award 2020) is published in dev from MAPD, with a generated rule set. Two constraints shape how the check is done:
* **Real MAPD data cannot be committed** while legal advice on the MAPD terms is pending (ADR-0015). So the CI suites cannot hold the data the cases run against.
* **The FWO pay guide is licensed CC BY-NC.** The FWO pay guides page also timed out when fetched. The expected values therefore come from the award itself: the FWC's consolidated text (incorporating amendments up to 1 July 2026, PR799282 and PR799439). That text is the legal instrument, a separate publication from the MAPD data. Its clauses state the rates and percentages, and its Schedules C and D give the FWC's own hourly figures as a cross-check.

Running the first ten cases found **two silent underpayments** in the generated-rules design (ADR-0023). Both had one cause: a family penalty skipped a classification the family had no row for, so the time was paid at the ordinary rate.
* **Casual production and engineering employees:** MAPD's casual rows (D.2) cover staff only. A casual Induction Level 1 weekday paid 249.20 instead of 311.50 (cl 11.2, 25% loading).
* **Staff on Sundays and public holidays:** MAPD lists staff Group A twice. `fwc-90513` carries the hourly rate (B.2.1, 33.39) and `fwc-90234` carries the penalty rows. A Group A Sunday paid 267.12 instead of 534.24.

## Decision
**Verification cases** live in `tests/real-awards/<instrument>.cases.json`.
* Each case records its input, the expected outcome, and the hand working with clause numbers.
* The file records the source (URL, currency, retrieval date) and the figures used. It holds figures and clause numbers only, not award text.
* A refused case also records what the award says the pay is (`awardSays`).
* `npm run verify:real-awards` runs the cases through the same service the API uses (published version and rule set in effect). It runs read-only against a database that holds the real data, and exits non-zero on any mismatch. It is not part of the CI suites, because those cannot hold the data.

**Engine 1.2.0: a silent family refuses.** A family penalty or refusal (`notModelled`) still applies only to classifications the family has a row for. The change is what happens otherwise: if a period carries family rules, and none covers the employee's classification, the calculation refuses with `component_family_missing`. Groups with their own families (production and engineering, staff) each still get their own. Outputs of the SYNTHETIC cases are unchanged apart from the engine string.

## Consequences
* MA000001 has 10 verified cases:
  * 7 calculate correctly: ordinary weekday, Sunday and public holiday (300%, cl 29.4(a)) for production and engineering; part-time Sunday; a week with water money and the tool allowance; staff weekday.
  * 3 now refuse, where they used to underpay or would have to guess: Saturday (hour counts), casual production and engineering, staff Sunday and public holiday.
* **Staff weekend and holiday pay for MA000001 stays refused** until the duplicate Group A classifications are linked. Linking them needs either people's rules or a confirmed explanation of the MAPD data, never a guess from matching titles.
* **Still not detectable per shift, and recorded as gaps:** shift workers on Sundays (230% instead of 200%) and overtime. The engine cannot see these in its input, so no refusal can fire.
* A real-award change that alters a result is caught only when someone runs `verify:real-awards`. Run it after every MA000001 publication; it reports what it compared.
