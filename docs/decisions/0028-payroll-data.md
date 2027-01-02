# ADR-0028: Payroll data, read-only: CSV import through a column mapping, raw payloads kept, pay codes mapped by a person, pay runs assessed

**Status:** Accepted (Milestone 013, 2026-12-11). Migration `0019_payroll`. Builds on ADR-0002 (outbox), ADR-0020 (compliance assessments), ADR-0026 (employer portal and CSV) and ADR-0027 (employee access).

## Context
Assessments (ADR-0020) took hours and pay as JSON typed in by hand. Employers keep that data in a payroll system. Milestone 013 asks for:
* a canonical payroll model;
* CSV import with a column mapping;
* sync history, with the raw payloads kept;
* unknown pay codes flagged;
* a first provider connector, read-only, only after its API is verified.

`docs/architecture/external-dependencies.md` says no integration is described as available until it has been built and tested against the provider's current API. Testing against a live API needs an account with that provider.

## Decision
**Read-only.** Payroll data comes in; nothing is ever written to a payroll system. Employees do not see payroll data. They see only an assessment their employer shares (ADR-0027).

**The canonical model** (schema `payroll`, `0019`):

| Table | Holds |
|---|---|
| `connections` | A source: provider (`csv` for now), name, status (active, or disconnected, which is final), the column mappings last used, and the discovered capabilities |
| `sync_runs` | One import, kept as history: kind, status, who asked, counts, warnings |
| `raw_payloads` | The exact bytes an import received |
| `pay_codes` | Each code seen on a connection, and its mapping |
| `employee_matches` | Each external employee identifier, and the employment it is matched to |
| `pay_runs` | A pay run (external identifier and period), pointing at the sync runs whose lines and timesheets are current |
| `pay_lines` | Employee, pay code, units, rate and amount, each naming its raw payload and line |
| `timesheet_entries` | Employee, local start and end, and break intervals, each naming its raw payload and line |

* **Raw payloads are kept exactly as received**, in the database, under RLS. They are not in object storage, because payroll files are personal information and need the tenant boundary. The database computes the SHA-256 and the size; neither can be supplied. A payload never changes, even for the schema owner.
* **Imported rows never change.** A later import of the same pay run (same identifier) moves the pay run's pointer to the newer sync run. The earlier rows, and the file they came from, stay. The same identifier with a different period is refused.
* **Guards check every write:**
  * a sync run needs a signed-in person, and an active connection of a matching kind (a CSV connection takes CSV imports only);
  * canonical rows come only from a running sync run of their kind, of the pay run's connection, with a payload of that run;
  * a finished sync run is history and cannot change.

**CSV import** (`packages/payroll/src/csv-import.js`, pure):
* **Two kinds of file:**
  * pay lines: employee, pay code, amount, and optionally units, rate, name and description;
  * timesheets: employee, start, end, and break times.
* **Mapping:** a column mapping names the header that holds each canonical field. Without one, the connection's saved mapping is used, else headers equal to the field names. Other columns are ignored, because the whole file is kept anyway.
* **The pay run of a row** comes from its pay-run column or its period columns, or from the period given with the import.
* **Nothing is guessed:**
  * Dates are YYYY-MM-DD or DD/MM/YYYY, never month first, and two-digit years are refused.
  * Times are 24-hour. An end time earlier than the start time is the next day.
  * Amounts keep at most two decimal places and are never rounded.
  * Unpaid breaks are times, not minutes, because where a break falls changes which penalty applies.
  * Overlapping shifts and shifts outside the period are problems.
* **All or nothing**, like ADR-0026. A check (dry run) reports every problem by line and field, and what the import would do: new and unmapped pay codes, employees matched and unmatched, and pay runs it replaces. The mapping that worked is saved for the next file.

**Unknown pay codes are flagged, never guessed.**
* **New codes:** a code seen for the first time is unmapped. The database refuses a code created already mapped, even from the schema owner.
* **Mapping by a person** (`payroll.manage`): a person maps each code to an assessment pay category (ADR-0020) or to `excluded`, for what is not pay for award purposes: superannuation, tax, reimbursements.
* **Record:** the person is stamped, and every change is kept in row history.
* **Effect:** a pay run with an unmapped code for an employee cannot be assessed for that employee.

**Employee matching.**
* **Automatic:** an external identifier is matched by employee number when exactly one employment of that employee overlaps the pay run.
* **By hand:** otherwise a person chooses, and the match is stamped `person`. An import never changes a match a person made.

**Assessing a pay run** (`POST …/payroll/pay-runs/:id/assessments`; needs `compliance.manage` and `payroll.read`):
* **Each matched employment is assessed on its own**, through the existing assessment path. One that cannot be assessed does not stop the others.
* **Shifts** come from the pay run's current timesheet entries.
* **Pay** is one item per mapped pay code, net of the period's lines. Excluded codes are left out.
* **What stops an employment:** an unmapped code, no match, a period over 62 days, or a code totalling less than zero. Each is reported in that employment's result.
* **The snapshot records the source** (`input.source`): the pay run, the sync runs, the raw payload hashes, and the mapping of every code used. A reassessment reuses it unchanged.

**Connectors and capability discovery** (`packages/payroll/src/connectors.js`).
* **Declaring and discovering:** a connector declares what it can provide (pay runs, pay lines, timesheets, employees, pay codes) and how (upload or API). Discovery asks the source what is actually available to this connection.
* **What is never claimed:**
  * a capability the connector does not declare;
  * a probe that fails;
  * a discovery that throws.

  Each is reported unavailable, with the reason.
* **Use:** discovery runs when a connection is created and on request. Imports use only what was discovered.
* **Only the CSV connector exists.** No provider is offered until it is built and tested against the provider's current API.

**Permissions:**
* `payroll.read`: owner, admin, payroll officer, HR manager, auditor.
* `payroll.manage`: owner, admin, payroll officer.

Downloading a raw payload is audited as `report.exported`. Imports, mappings, matches and connection changes are audited.

**Employer portal:** a Payroll section.
* **Connections**, with what needs attention.
* **A connection page:** what it reads, pay codes to map, employees to match, its pay runs, and the import history with each file to download.
* **An import page:** choose the kind, map the columns, check, then import.
* **A pay run page:** per employee, the match, hours, pay by category, and what blocks assessment, with an action to assess.
* **Dashboard:** it counts unmapped codes and unmatched employees.

## Consequences
* **The exit tests are in place:**
  * import fixtures: SYNTHETIC files in `tests/fixtures/payroll`, in canonical and export shapes;
  * capability discovery: `tests/unit/payroll.test.js`, including an HTTP-probed stand-in connector, an undeclared capability and a failed discovery;
  * raw payload preservation: the file downloads byte for byte and its hash is the database's; the earlier file survives a replacing import; a payload is refused if changed, even by the owner.
* **More tests:**
  * `tests/integration/payroll.test.js` drives the flow end to end over HTTP;
  * `tests/security/payroll.test.js` tests the guards;
  * the tenant-isolation suite covers all eight tables;
  * the employee-portal exit test covers the new routes automatically, and the employee sees none of them.
* **A first live provider is not built.** (2027-01-01: providers are now chosen by the employer from a list, and what they share is built, in [ADR-0037](0037-payroll-providers.md); each provider still needs its sandbox.) It needs:
  * a choice of provider (Employment Hero, Xero, MYOB or Deputy, in `external-dependencies.md`);
  * an account or sandbox to verify its current API against.

  The connector interface, the `provider_sync` sync-run kind and capability discovery are ready for it. Its credentials will need encryption at rest (Milestone 015, or an ADR with the provider).
* **Also not built:**
  * public holidays come with the assessment request, not from payroll data;
  * break minutes without times cannot be imported;
  * leave and other non-worked paid time are not modelled. Map such codes as `excluded`, or `unitemised` if they should count toward pay;
  * a change of employment type within a pay run is not detected (as ADR-0020);
  * payroll rows are kept indefinitely; deletion and retention are Milestone 015. *(ADR-0033 keeps them: they are employee records, kept at least 7 years; deleting them goes with deleting an organisation.)* *(Uploads are encrypted at rest since [ADR-0034](0034-encryption-at-rest.md). Pay runs are deleted 7 years after their period, and uploads 7 years after they were received, since [ADR-0035](0035-organisation-closure.md).)*
