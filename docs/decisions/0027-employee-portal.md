# ADR-0027: Employee portal: own-record reads over a verified link, assessments only when shared, disputes, entitlements from the data, portable records

**Status:** Accepted (Milestone 012, 2026-12-10). Migration `0018_employee_portal`. Builds on ADR-0014 (links and personal records), ADR-0018 (classification), ADR-0020 (compliance), ADR-0021 (progression), ADR-0022 (unreviewed data) and ADR-0026 (employer portal).

## Context
Employees could already connect to an employer (ADR-0014), see that employer's record of them, keep qualifications and evidence, share evidence, and ask for corrections. The account app had a minimal page for each. Milestone 012 asks for an employee portal with a dashboard, rights and entitlements, progression, evidence, disputes and report downloads. The exit criterion is that an employee cannot change their employer's records.

Earlier ADRs deferred the employee's view:
* ADR-0020 deferred whether employees see compliance assessments.
* ADR-0021 deferred the employee's view of progression.

The employee could not read their own classification at all, because there was no RLS path to it.

## Decision
**A separate static app at `/my/`** (`apps/employee/public`), "My work".
* **Shared kit:** it reuses the employer portal's UI kit (`/portal/js/ui.js`, `/portal/portal.css`), the same strict CSP, and DOM built with `textContent`.
* **The account app keeps the account itself:** sign-in, registration, password, sessions, notifications, and accepting an invitation. Its Employers and My records pages redirect to `/my/`.
* **Notification links:** the person's notifications link into `/my/`.

**What an employee reads is decided by RLS, over their own VERIFIED link only** (`0018`):
* **Classification:** requests and decisions on their own employments (`requests_linked_read`, `decisions_linked_read`). The API shows the decisions:
  * outcome, classification, effective date and the reason (the employer's decision form says the employee sees the reason);
  * never who decided, and never AI suggestions or request notes.
* **Workplaces:** the workplaces of their own employments.
* **Pay assessments:** only those **shared** with them (next section), with their findings and the remediation of those findings. Each policy follows the policy of the table it names, so all access ends when the link ends.
* **Queries name the link too:** the employee read models also name the current user's verified link explicitly. A person who is also a member of the employer sees no more in `/me` than an employee would.

**Assessments are shared explicitly, and sharing is final** (product owner's choice: "only when released").
* **New table:** `compliance.assessment_releases` is append-only. The sharer is stamped by the database; a signed-in person is required; only a current assessment can be shared.
* **Sharing:** `POST /organisations/:orgId/assessments/:id/share` needs `compliance.manage`. It is idempotent and notifies the people with a verified link (`compliance.assessment_shared`).
* **Why the employer chooses:** employers run assessments while checking their own payroll, often on incomplete inputs. Showing every one automatically would discourage early checking.
* **Why sharing is final:** the employee may already have read or downloaded it, so taking it back would only hide history.
* **Reassessments stay shared:** an `AFTER INSERT` trigger shares a reassessment of a shared assessment (`carried_from_id`), whoever reassesses: a member, or the compliance system actor after a rule change.
* **Notifying a carried share:** a member's manual reassessment notifies the employee again. A rule-change reassessment does not yet, because the system actor cannot read employment links.
* **What the employee sees:** the hours and pay the employer recorded, the calculation lines, the findings in the ADR-0020 wording, and each remediation's status and amount. Not the employer's notes, and not who created it.

**Disputes** (`workforce.disputes`): the employee's statement that something about their employment is wrong.
* **Subjects:** classification, pay, progression, entitlement or other. A dispute can name one of the person's employments, a pay assessment shared with them, and a period.
* **Raised only over the person's own verified link**, as change requests are. The guard checks the link, that the employment is theirs, and that the assessment is one they can see (shared). The raiser is stamped.
* **Answered only by another member** of the organisation (`employees.manage`): agreed, partly agreed or not agreed, always with a response the employee sees. Nobody answers a dispute they raised (CHECK constraint plus guard). The employee can withdraw an open dispute. A closed dispute is final.
* **Why a new table, not change requests:** a change request edits a named field of the employer's record. A dispute changes nothing by itself: it asks the employer to look again, and records their answer.
* **Who is told:** members with `employees.manage` (`workforce.dispute_raised`), and the employee when it is answered (`workforce.dispute_resolved`). The notify role reads who to address, never the statement or the response.
* **Visibility:** the employer portal lists disputes under Claims, requests & disputes, and counts open ones on the dashboard. The employee keeps seeing their own disputes after leaving the employer.

**Entitlements come from the data, never invented** (`packages/rules/src/entitlements.js`, pure):
* **What is listed:** for the confirmed classification in force on a date and the employment's type:
  * minimum rates, and the ordinary hourly rate derived exactly as a calculation derives it;
  * casual loading, penalty windows with their percentages, and overtime tiers;
  * minimum engagement, and allowances the data states for everyone or for this classification;
  * what the award states but the rules do not calculate (`notModelled`).
* **Where each item comes from:** every amount comes from a knowledgebase pay component in effect on the date, and every rule from the rule set. Each item cites its clause.
* **Gaps:** what the data does not state is listed in `gaps`.
* **Provisional:** unreviewed award data or rules are flagged as provisional (ADR-0022).
* **Context shown in the portal:** these are award minimums, an agreement or contract may give more, and this is information, not legal advice.

**Progression for the employee** reuses the employer's evaluation (ADR-0021) through the linked policies, without reviewer identities.

**Reports for the person:** `GET /me/reports/my-records.json`, `employments.csv` and `pay-checks.csv`.
* **JSON:** a portable copy of the person's records (format `awardwise.my-records/1`).
* **CSV:** formula-safe, as in ADR-0026.
* **Audited:** each download is recorded as `report.exported`, with no organisation.

## Consequences
* **The exit criterion is tested** in `tests/integration/employee-portal.test.js`:
  * every employer write route in the route catalogue refuses a verified employee (404, not a member), and so does every employer read route;
  * a fingerprint of every employer table is unchanged afterwards;
  * at the database, the employee's own context cannot write any employer table.
* **The acceptance test also drives the core flows:**
  * invitation, claim and verification;
  * dashboard and employment;
  * classification with a request for evidence;
  * entitlements traced to components and clauses;
  * progression;
  * sharing, reading and reassessing a pay check;
  * remediation status without notes;
  * raising, withdrawing and answering disputes, with notifications;
  * reports;
  * isolation from another person, and leaving.
* **Other tests:**
  * `tests/security/employee-portal.test.js` checks the policies and guards directly;
  * the tenant-isolation suite covers both new tables;
  * `tests/unit/entitlements.test.js` covers the entitlements function.
* **Not built:**
  * notifying the employee when a rule-change reassessment carries a share;
  * attaching evidence to a dispute (the employee shares evidence separately, and the employer sees it in shared evidence);
  * a second round on a dispute (the employee raises a new one);
  * withdrawing a share;
  * an employee's own pay check from their own records of hours and pay (an employee-entered assessment).
* **Entitlements reflect the data:** an award whose generated rule set covers only some days (ADR-0023) shows those gaps plainly. The figures are minimums; agreements are not modelled.
