# ADR-0034: Encryption at rest for payroll uploads

**Status:** Accepted (part of Milestone 015, 2026-12-27). Migration `0025_encrypted_payroll_uploads`. Answers P3 of the [security review](../security/review-2026-12.md).

## Context
Payroll uploads (`payroll.raw_payloads`) are kept exactly as received, as the record of what was imported (ADR-0028). They hold names, employee numbers, hours, rates and pay: the most sensitive data AwardWise has. They were stored as plain bytes, so anyone with a copy of the database, or a backup and its backup key, could read every employer's pay files. Employers must keep pay records for 7 years (ADR-0033), so they cannot simply be deleted early.

## Decision
**The application encrypts each upload before storing it.** AES-256-GCM under `DATA_ENCRYPTION_KEY`, a new setting kept outside the database and its backups, as `MFA_ENCRYPTION_KEY` is (ADR-0032). Each upload is bound, as additional data, to its organisation, sync run and position, so a ciphertext copied to another row or another organisation does not decrypt. The key's id is stored beside it, so a wrong or missing key is reported (503 `encryption_key_missing`) rather than guessed around. Production refuses to start without the key.

**The hash and size stay the record of what was received.** The database can no longer read the bytes, so for an encrypted upload the application supplies the SHA-256 and size of the plain bytes. The database checks the size against the ciphertext, and the application checks the hash every time it decrypts. For a plain upload the database still computes both itself, replacing anything supplied.

**Uploads still never change, with one exception.** The schema owner may replace a plain body, or one under an older key, with ciphertext under a different key, provided nothing that describes the bytes changes (hash, size, name, type, time, place). It may not turn ciphertext back into plain bytes. The application role still has no UPDATE privilege on the table.

**Old uploads and key changes use one command.** `npm run platform-admin -- encrypt-stored-data` (schema-owner credentials) encrypts uploads stored before there was a key, and re-encrypts those under a key listed in `DATA_ENCRYPTION_PREVIOUS_KEYS` with the current one. It works in batches, checks each upload's hash before encrypting, stops at the first upload it cannot read, and records `payroll.uploads_encrypted` in the audit log with counts and the key id. To change the key: move the old key to `DATA_ENCRYPTION_PREVIOUS_KEYS`, set the new one, restart, then run the command.

**Without a key (development), uploads are stored as before.** Imports keep working and the tests cover both paths. The test API runs with a key by default.

**Only the uploads, for now.** Imported rows (`payroll.pay_lines`, `payroll.employee_matches` and the rest) stay readable by the database: AwardWise queries, matches and assesses them in SQL, and the database's row policies protect them. The upload is the one place where the whole file, every column of it, is kept.

## Consequences
* `DATA_ENCRYPTION_KEY` must be kept like the backup and MFA keys, separately from the database and its backups, with a copy. Losing it makes the uploads unreadable for good. The imported rows, pay runs and assessments are not affected.
* A restored backup needs the key that was current when the backup was made, so a previous key must be kept as long as backups made with it (30 days by default, ADR-0030).
* Someone with database access and the server's settings can still read everything. This protects copies of the database and backups taken without the key.
* **Not done here:** personal evidence files in storage (qualifications and certificates people upload) are not yet encrypted; that is the next step, with the same key and helper (`packages/platform/src/encryption.js`). Disk or volume encryption is a hosting choice, documented for deployment.
