# ADR-0026: Employer portal: a permission-aware client over the APIs, read models, all-or-nothing CSV import, audited CSV reports

**Status:** Accepted (Milestone 011, 2026-12-08). No migration. Builds on ADR-0007 (RLS), ADR-0014 (employment links), ADR-0018 (classification), ADR-0020 (compliance) and ADR-0021 (progression).

## Context
Milestones 002–010 built the employer's capabilities as APIs. The only screen for employers was the organisation page in the account app (claims, corrections, invitations, shared evidence). Employers need one place to run their workforce: see what needs attention, keep employee records, classify, assess pay, put things right, and take records out as reports. Several things it needs had no API:
* knowing which actions the member's role allows, so the client can hide actions it cannot use;
* counts across areas for a dashboard;
* employments listed with their employee, classification and latest assessment (the existing lists are per resource);
* the duty and qualification catalogues needed to state coded classification facts (ADR-0018);
* adding many employees at once;
* reports.

## Decision
**A separate static app** at `/portal/` (`apps/portal/public`). It is vanilla ES modules with no build step, the same strict CSP (no inline script or style), and DOM built with `textContent`, as in the other apps. It is split by area into `js/views/*.js`.
* Routes are `#/o/<orgId>/<page>`. Without an organisation it lists the member's organisations and offers to create one.
* The account app keeps personal matters. Its organisation page is removed and redirects to the portal. Employer notifications (claims, corrections, shared evidence) now link to `/portal/#/o/<orgId>/people`.

**Permissions drive the screens, never the security.**
* `GET /organisations/:orgId` adds `myPermissions`, the role's permissions from the catalogue.
* The portal shows only the sections and actions those permissions allow.
* Every request is still checked by the API (route catalogue, RLS). A hidden button is a convenience, not a control.

**Read models** (`packages/workforce/src/overview.js`) run in the organisation's RLS context and also filter by organisation explicitly:
* `GET /organisations/:orgId/dashboard` (`organisation.read`) returns counts for workforce, classification, compliance and remediation.
  * **Gating:** each section is computed only when the role holds the permission guarding its records (`employees.read`, `classification.read`, `compliance.read`); otherwise it is `null`. The portal never shows a count the member could not open.
  * **Also counted:** current employments without a confirmed classification, assessments on unreviewed award data (ADR-0022), and reassessments in the last 30 days.
* `GET /organisations/:orgId/employments` (`employees.read`) lists employments with their employee and workplace, filtered by `status` (`current`, `future`, `ended` or `all`) and `q` (wildcards escaped). `status=none` lists employees with no employment.
  * With `classification.read`, each row also has the classification in force on `asAt`. It uses the same rule as compliance snapshots: the latest effective date, then the latest decision.
  * With `compliance.read`, each row also has the latest current assessment.
* `GET /organisations/:orgId/classification/criteria` (`classification.read`) returns, for an award on a date, the duty and qualification catalogues and the classifications with criteria. They come from the published rule set in effect, or `criteria: null` when it records none. These are published rule data; no employee data is involved.
* `GET /remediations` now includes the finding, the assessment and the employee for each remediation. The fields are additive.

**Bulk import is all or nothing.** `POST /organisations/:orgId/employees/import` (`employees.manage`) takes a CSV body field with a header row and at most 1,000 rows (`packages/workforce/src/import.js`, pure). Each row is an employee, optionally with an employment.
* **Every row is checked before anything is written:**
  * the same field rules as the single-record routes;
  * duplicate employee numbers within the file and against existing records;
  * workplace names (case-insensitive, active only);
  * end before start.
* **Problems are reported per line.** `dryRun: true` returns the check and writes nothing.
* **Otherwise a single problem refuses the whole file** (400, with details per line). A clean file is written in the request's one transaction and audited once as `employees.imported`.
* **Why all or nothing:** a partial import leaves the employer to work out which rows landed. A rerun of a corrected file would then collide on employee numbers.
* **CSV parsing** (`packages/platform/src/csv.js`) is RFC 4180 and refuses malformed quoting instead of guessing. Unknown, duplicate or missing columns are refused, never silently dropped.

**Reports are CSV attachments, audited.**
* **Reports:** `GET /organisations/:orgId/reports/workforce.csv` (`employees.read`), `assessments.csv` (`compliance.read`, `?status=current|all`) and `remediations.csv` (`compliance.read`).
* **Same gating as the read models:** classification columns appear only with `classification.read`, and assessment columns only with `compliance.read`.
* **Formula-safe:** text starting with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with an apostrophe, so a record cannot carry a formula into a spreadsheet (CSV injection). Plain negative numbers such as `-5.00` stay numbers.
* **Audited:** each download records `report.exported` (report, row count), because it takes personal information out of AwardWise.
* **Delivery:** reports are sent like any response, after the transaction commits (a new `RawResponse` in the HTTP layer), with `cache-control: no-store`. The portal links to them directly; the session cookie authenticates the download.

**Wording follows ADR-0020.** The portal names the categories "Discrepancy", "Possible discrepancy", "Needs interpretation", "Missing information" and "No discrepancy". It never says "breach" or "underpaid". Results on unreviewed award data or rules are marked provisional.

## Consequences
* **The exit criterion is met by an acceptance test** (`tests/integration/employer-portal.test.js`). It drives the core flows over HTTP as the portal does:
  * set-up and roles;
  * import (check, refusal, success, duplicates);
  * workforce and dashboard;
  * classification (catalogues, request, decision);
  * an assessment;
  * remediation;
  * reports (attachment headers, gating, audit, formula safety);
  * isolation from another organisation, and signed-out refusal.
* **It also checks the served assets and CSP.** No view writes markup from data (`innerHTML`, `insertAdjacentHTML`, `document.write`, `eval`).
* **The pure parts have unit tests:** the CSV reader and writer, and the import plan.
* **Browser-checked** in headless Chrome, light and dark, at phone width, with no JS exceptions. One defect was found and fixed: messages shown just before navigation were cleared by the router.
* **Bulk operations are employee import only.** Bulk invitations, bulk classification and bulk assessment (payroll import) are not built. Payroll import is Milestone 013.
* **List sizes:**
  * The employments overview returns at most 1,000 rows, and the assessment and remediation lists at most 200. There is no paging in the portal yet.
  * Reports stop at 10,000 rows.
* **The audit log page shows the latest 100 events**, without paging. Actors are named only when they are members the viewer can see (`members.read`).
* **Progression is loaded per employment on the employee page.** An employment without a classification shows the API's refusal as text.
