# ADR-0033: Retention limits

**Status:** Accepted (part of Milestone 015, 2026-12-25). Migration `0024_retention`. Answers P1 and P2 of the [security review](../security/review-2026-12.md). Periods agreed by the product owner on 2026-12-25.

## Context
Apart from closing an account (ADR-0029), nothing personal was ever deleted. Ended sessions (address and browser), used and expired email links, sent-email records, sign-in throttle counters, finished jobs and their payloads, delivered outbox events and full IP addresses in the audit log were all kept indefinitely. The Australian Privacy Principles (APP 11.2) require personal information to be destroyed or de-identified once it is no longer needed. Employers must keep employee records for 7 years (Fair Work Act 2009, s 535).

## Decision
**These periods:**

| What | Kept for | Then |
|---|---|---|
| Ended sign-in sessions (address, browser) | 90 days after they ended (expired or signed out) | deleted |
| Email links (verification, password reset) | 90 days after they expired | deleted |
| Sent, failed and suppressed email records (address, subject) | 90 days after sending | deleted |
| Sign-in throttle counters | a day after their window (the longest is an hour) | deleted |
| Finished background jobs (succeeded, given up, cancelled) | 30 days after finishing | deleted |
| Delivered outbox events | 30 days after delivery | deleted |
| IP addresses in the audit log | 90 days | shortened to the network: /24 for IPv4, /48 for IPv6; the event stays |
| Employee, employment and pay records; an organisation's audit trail | at least 7 years | not touched by this |

**The periods are in the database, not passed in.** `platform.apply_retention()` is a reviewed SECURITY DEFINER function with the periods written into it. The application role can run it but cannot choose what it deletes, and still cannot delete these rows or change audit events itself. Changing a period is a new migration.

**The worker runs it every 6 hours,** and once when it starts. Each call works through at most 5,000 rows of each kind in one transaction and says whether more is left; the worker repeats up to 20 times, so a large backlog clears in a few runs without long locks. An advisory lock lets one sweep run at a time, however many workers there are. A sweep that changed something records `platform.retention_applied` in the audit log, with counts only.

**Work in progress is left alone.** A session still in use is kept however old it is; an email waiting to be sent, a job waiting or running, and an outbox event not yet delivered are kept. An email link still named by a kept email record waits for that record.

## Consequences
* Deleted rows stay in backups until the backups expire (30 days by default, ADR-0030), as for closed accounts.
* The staff console's email records reach back at most 90 days, and finished jobs 30 days (the operations view shows 7 days of failed jobs, so it is unaffected).
* Removing old jobs frees their idempotency keys. No key in use is meant to last longer than 30 days: keys name a single token, message, event, extraction or scheduled check. Ingestion also deduplicates on content hash (ADR-0002).
* Throttle counters now last a day, which mostly answers P4 (they are unsalted hashes); a keyed hash is still open, low.
* **Not done here:** deleting employee and pay records 7 years after employment ends, and payroll uploads (P3) *(done in [ADR-0035](0035-organisation-closure.md))*. They are an organisation's records and belong with the 015 item "deleting an organisation", which needs the same cascade. Nothing reaches 7 years before then. In-app notifications are kept until the account is closed. Accounts that never verified their address are kept.
