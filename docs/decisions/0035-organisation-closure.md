# ADR-0035: Closing an organisation, and the 7-year limit on employee and pay records

**Status:** Accepted (part of Milestone 015, 2026-12-28). Migration `0027_organisation_closure`. Adds three functions to the SECURITY DEFINER allow-list (ADR-0007). Completes what ADR-0029 and ADR-0033 left open.

## Context
An organisation could not be closed. Only an empty one closed with its owner's account (ADR-0029), and even then its pages still answered, with nothing in them. Nothing an organisation held was ever deleted: employee records, employments, pay runs and uploads, assessments, and the row history (`audit.row_changes`), which keeps a full copy of every earlier value.

The Fair Work Act 2009 (s 535) requires an employer to keep employee records for 7 years. That duty is the employer's, not AwardWise's. The Australian Privacy Principles (APP 11.2) require personal information to be destroyed once it is no longer needed.

The product owner chose (2026-12-28):
* **On closing:** lock at once; delete after 30 days unless an owner reopens it.
* **Linked employees:** told, and able to download their records until the deletion.
* **Organisations that stay open:** records of people who left more than 7 years ago are deleted automatically.

## Decision
**An owner closes an organisation**, from its Organisation page, with their password, their second-factor code if they use one, and its name typed out (five attempts in 15 minutes). The page first says what is affected and offers **a download of everything it holds**:
* every table;
* the audit log and row history;
* payroll uploads as received (decrypted).

It says plainly that keeping records for 7 years is the employer's duty and that AwardWise will not keep them once the organisation is deleted.

**Closing locks it for everyone at once.**
* `app.current_organisation_id()` already returns NULL for a closed organisation, so every row policy matches nothing.
* Organisation routes now apply the same test and answer 404, rather than empty pages.
* Members and linked employees are told by notification and email. The owner who closed it is not.
* Linked employees keep the read access they had (their record, employments and shared pay checks) and can download their records.
* Employees cannot raise anything new with a closed organisation: no corrections, disputes or evidence shares (a trigger refuses them). Nobody there could answer.

**An owner can reopen it for 30 days**, from the organisation list, which shows when each closed organisation will be deleted. The dates are set by the database, whoever closes it (including closing an account). Neither the application nor an operator editing the row can move them, and an organisation past its date cannot be reopened.

**After 30 days it is deleted, whole** (`tenancy.delete_organisation`):
* every row of every organisation table;
* invitation emails, and its jobs and outbox events;
* its row history, including the history of the deletion itself.

The organisation row goes too.

*Kept:*
* its audit events, which hold identifiers and never names or values;
* the employees' own accounts, qualifications and evidence.

A closed account that kept its name only because it belonged to this organisation becomes "Closed account" (the ADR-0029 rule, applied again).

**In organisations that stay open, records past 7 years are deleted:**
* **An employee record**, 7 years after the last of its employments ended (or 7 years after it was made, if it never had one). It goes with everything about it: employments, links, invitations, corrections, disputes, classification, investigations, assessments with their findings and remediation, progression reviews, evidence shares, payroll matches, and their row history.
* **A pay run**, 7 years after its period ended, with its pay lines and timesheet entries.
* **A sync run and the uploads it received**, 7 years after it ran, once no pay run, line, entry or pay code refers to it.

Each organisation's audit log records how many of each were deleted (`organisation.records_retention_applied`).

**The periods are in the database.** `tenancy.apply_record_retention()` is a reviewed SECURITY DEFINER function with 30 days and 7 years written into it. The worker's retention task (ADR-0033) runs it every 6 hours, one closed organisation and up to 500 of each kind of record per batch, one sweep at a time. The application role can run it but cannot choose what it deletes, cannot delete these rows itself, and cannot change an organisation's status except through `tenancy.close_organisation` and `tenancy.reopen_organisation`, which check that the caller is an active owner.

**Backups:** each backup lists the organisations deleted so far. A restore deletes again any organisation that a newer backup, or the database being replaced, says was deleted, as it closes accounts again (ADR-0030).

## Consequences
* Closing an organisation cannot be undone after 30 days. The owner is shown this, asked for the name, and offered the download.
* Deleted organisations stay in backups until the backups expire (30 days by default, ADR-0030).
* An organisation closed after a backup is open again in a copy restored from it. Its owner closes it again; the 30 days start again.
* The download is built in one request and held in memory. Large organisations may need it in parts later.
* An owner can close their account while their organisation is closed and waiting (it is no longer one they own in the ADR-0029 sense). Nobody can then reopen it, and it is deleted on its date.
* An assessment or pay check stays as long as its employee record, not 7 years from its own date. A current employee's history is kept while they are employed.
* **Not built:** reopening by AwardWise staff, deleting audit events of deleted organisations, and splitting the download.
