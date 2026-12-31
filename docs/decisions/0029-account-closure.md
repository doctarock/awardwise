# ADR-0029: Closing an account

**Status:** Accepted (first part of Milestone 015, 2026-12-16). Migration `0020_account_closure`. Adds three functions to the SECURITY DEFINER allow-list (ADR-0007). Completes the deletion left open by ADR-0014.

## Context
An AwardWise account belongs to a person, not an employer (ADR-0014). Until now a person could archive their evidence but never remove it, or leave. Some of what an account touches is not theirs to remove: an employer must keep employee records for years, and an organisation's history has to say who did what.

## Decision
**A person closes their own account, at once and finally**, from the account page, with their password (five attempts in 15 minutes). The page first says what is erased, what stays and what stands in the way; it asks the same database functions that closing uses.

**Erased in one transaction** (`identity.close_account()`): email address, password, sessions, email links, notifications, preferences, the log of emails sent to them, qualifications, evidence items, and the network addresses in their sign-in history. Evidence files are removed straight afterwards by a worker job (`personal.delete_files`) that empties the person's storage folder. It refuses an account that is not closed, and storage refuses to delete anything except evidence.

**Kept:**
* **The employer's records:** the employee record, employments, assessments, corrections and disputes, the address the employer sent its invitation to, and notices its members already received. Links are ended first, through the usual path, so the employer is told. An open correction or dispute stays open: closing an account must not quietly withdraw a claim about pay.
* **An evidence share**, without its item, because a progression review may cite it.
* **The name, only where the person acted for others:** members of an organisation that still exists, and AwardWise staff. Everyone else becomes "Closed account". The email address is never kept.
* **The audit events**, which hold identifiers and not names.

**Refused while:**
* the person is the only active owner of an organisation that has other members or any employee records. Someone else must become an owner first, so that employee records are never left with nobody to answer for them. An organisation with neither closes with its owner;
* the account holds a staff role.

**The row stays**, with `status = 'closed'`, because other records refer to it. The address can be used for a new account, which has no connection to the old one.

## Consequences
* A test searches every table for the person's address, name and records after closing, so a new table that holds them fails until it is handled.
* Two owners closing together cannot leave an organisation without one (row locks; tested).
* There is no undo and no waiting period. No confirmation email is sent, since the address has just been erased.
* Copies in database and storage backups last as long as the backups. The backup retention period has to be set with the backup work (015) and stated to users. *(Done in [ADR-0030](0030-backups.md): 30 days by default, shown on the page; a restore closes the account again.)*
* Evidence is saved file by file before closing; the records download holds only the details of each file.
* **Not built:** deleting an organisation and its records after the retention period *(done in [ADR-0035](0035-organisation-closure.md))*; retention limits for audit events, finished jobs, payroll rows and sessions *(done in [ADR-0033](0033-retention-limits.md), except payroll rows)*; staff closing an account for someone who cannot sign in; encryption at rest for sensitive fields.

## Note on numbering
The billing work set aside on the local branch `billing` also uses ADR-0029 and migration 0020. Both must be renumbered if it is taken up again.
