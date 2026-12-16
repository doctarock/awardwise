# Payroll import fixtures (SYNTHETIC)

Made-up pay runs for the payroll import tests (Milestone 013, ADR-0028).
No real people, employers or payroll systems.

| File | Kind | Shape |
|---|---|---|
| `pay-lines-canonical.csv` | pay_lines | Headers equal to the canonical field names; period columns; ISO dates |
| `pay-lines-export.csv` | pay_lines | An export with its own headers (mapped), DD/MM/YYYY dates, `$` and thousands separators, extra columns, a reversal line |
| `timesheets-canonical.csv` | timesheets | Date and time in one column; break times; a shift past midnight |
| `timesheets-export.csv` | timesheets | Separate date, start and end time columns (mapped), DD/MM/YYYY |
