# ADR-0023: Generated base rule sets

**Status:** Accepted (requested by the product owner, 2026-11-27: "we need a system that automatically creates a base set of rules"). Builds on ADR-0017 (rules engine), ADR-0022 (unreviewed publication). Migration `0017_generated_rule_sets`, engine `awardwise-rules/1.1.0`.

## Context
A calculation needs a published rule set as well as a published award version. Rule sets were written only by people, so a newly published award, including MA000001, could not be used for any calculation. Part of a rule set can be read straight from the award data: MAPD gives an hourly rate per classification, and labels penalties per classification and employment type ("Full-time and part-time … ordinary and penalty rates — Sunday", 200%). Much cannot:
* hour-count conditions ("Saturday - First 4 hours");
* shift types and rosters;
* overtime thresholds and minimum engagement;
* the casual loading (MA000001 has none in the data);
* allowances stated only in words.

## Decision
**A deterministic generator, never a model** (`packages/rules/src/generate.js`, `awardwise-base-rules/1.0.0`). It is a pure function of one version's content. It produces only what the data states exactly:
* **Ordinary rate:** `per_hour`, from the hourly minimum rates.
* **Whole-day ordinary-time penalties:**
  * the description is exactly "Saturday", "Sunday" or "Public holiday";
  * the clause is described as ordinary and penalty rates;
  * the clause description states the employment type;
  * the public holiday outranks Sunday.
* **Allowances with a structured basis:** each with its own claim code.

Everything else is recorded as a **gap** with its reason, and becomes no rule. Two choices that the data does not state are recorded as assumptions: the week starts on Monday, and lines are rounded half up to 2 places.

**Engine 1.1.0 adds two rule features.** Existing outputs are unchanged apart from the engine string.
* **`componentFamily` on a penalty:** a key prefix (`fwc:penalty:1792`) instead of one key. MAPD has one penalty component per base pay rate. The rule applies to an employee only if the family has a component for their classification, and then uses exactly that one; more than one is refused. So the employee's own row is used and cited, and penalty groups (production and engineering vs staff) follow the data.
* **`notModelled`:** a penalty the award states but the rules do not express, for given days and employment types. Ordinary time on those days is **refused** (`rule_not_modelled`), never paid at the ordinary rate. The generator emits one for each ordinary-time gap on known days, and for casual ordinary hours when there is no casual loading. Gaps the engine cannot detect per shift, such as shift type, roster or overtime, stay listed as gaps.

**Publication** follows ADR-0022:
* **Trigger:** every publication of a version (`kb.version_published`, `kb.version_auto_published`) queues `ingest.generate_base_rules` on the new `rules` queue. Staff can also request it (`POST /admin/versions/:id/base-rules`) or preview it (`GET`, nothing stored).
* **Who runs it:** the worker generates the rules as the ingest role.
* **The database checks it itself.** `kb.publish_generated_rule_set()` is `SECURITY DEFINER`, owned by the un-assumable publishing role, and only the ingest role may execute it. It checks that:
  * the version is the published one;
  * the definition holds no amount or percentage;
  * every component key, family and clause exists in that version;
  * the generation record names the generator and lists the gaps.
* **What it publishes:** the rule set is published **unreviewed** from the version's start date, with its generation record. It supersedes an earlier generated set, or replaces one for the same start. Identical content is `unchanged`.
* **People's rules always win:**
  * Generation never runs over a rule set written by people that covers the version, and never changes one (guard).
  * Publishing people's rules for the same start date withdraws the generated set ("Replaced by rules written by people").
* **Review:** a publisher reviews afterwards (`POST /admin/rule-sets/:id/review`). The database stamps the reviewer, the review is final, and the rules do not change. Staff cannot create a generated or unreviewed rule set.
* **The flag is shown live:**
  * calculations carry `ruleSetReviewStatus` next to `kbReviewStatus`, and so do compliance assessments;
  * the console's instrument page lists the rule sets;
  * a rule set page shows the rules, the refusals, the assumptions, every gap, and the review form.

## Consequences
* A newly published award is calculable at once for what its data states, and refuses what it cannot express on known days.
* **Results can still be wrong where a gap cannot be detected per shift.** A shift worker on a Sunday gets the general Sunday rate, and overtime is not calculated. The gaps list says so, and both flags stay "unreviewed" until a person checks. For MA000001 the generator produced:
  * 4 penalty rules, 11 allowance rules and 9 refusals;
  * 99 penalty gaps and 12 allowance gaps;
  * 54 classifications without an hourly rate (apprentice, junior and weekly-only rates), for which calculations are refused.
* Better coverage means writing people's rules (which replace the generated ones), or extending the generator with new, versioned, tested patterns. It is never extended by guessing.
* The `rules` queue must be in `WORKER_QUEUES` (now the default).
* **Superseded in part by ADR-0024:** skipping a family that has no row for the classification paid ordinary time where the award pays more (casual production and engineering employees, and staff on Sundays and public holidays, in MA000001). Engine 1.2.0 refuses instead.
