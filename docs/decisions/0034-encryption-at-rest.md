# ADR-0034: Encryption at rest for payroll uploads and evidence files

**Status:** Accepted (part of Milestone 015, 2026-12-27). Migrations `0025_encrypted_payroll_uploads` and `0026_encrypted_evidence`. Answers P3 of the [security review](../security/review-2026-12.md).

## Context
Payroll uploads (`payroll.raw_payloads`) are kept exactly as received, as the record of what was imported (ADR-0028). They hold names, employee numbers, hours, rates and pay: the most sensitive data AwardWise has. They were stored as plain bytes, so anyone with a copy of the database, or a backup and its backup key, could read every employer's pay files. Employers must keep pay records for 7 years (ADR-0033), so they cannot simply be deleted early.

People's evidence files (`personal.evidence_items`: licences, certificates, tickets) are kept in file storage, not the database, under `evidence/<user>/<item>`. They were stored as uploaded, so anyone with the storage folder, or a backup and its key, could read them.

## Decision
**The application encrypts each upload before storing it.** AES-256-GCM under `DATA_ENCRYPTION_KEY`, a new setting kept outside the database and its backups, as `MFA_ENCRYPTION_KEY` is (ADR-0032). Each upload is bound, as additional data, to its organisation, sync run and position, so a ciphertext copied to another row or another organisation does not decrypt. The key's id is stored beside it, so a wrong or missing key is reported (503 `encryption_key_missing`) rather than guessed around. Production refuses to start without the key.

**The hash and size stay the record of what was received.** The database can no longer read the bytes, so for an encrypted upload the application supplies the SHA-256 and size of the plain bytes. The database checks the size against the ciphertext, and the application checks the hash every time it decrypts. For a plain upload the database still computes both itself, replacing anything supplied.

**Uploads still never change, with one exception.** The schema owner may replace a plain body, or one under an older key, with ciphertext under a different key, provided nothing that describes the bytes changes (hash, size, name, type, time, place). It may not turn ciphertext back into plain bytes. The application role still has no UPDATE privilege on the table.

**Evidence files are encrypted the same way, before they reach storage.** Same key, same helper, bound to the person and the item. `sha256` and `byte_size` stay those of the file as uploaded, and are checked on every download (now for plain files too). Two things differ because the file lives outside the database:

* *The storage name carries the key id* (`evidence/<user>/<item>.<key id>`; the database checks that the name, owner, item and key agree). Encrypting or re-encrypting a file writes a new object, switches the row to it, and only then deletes the old one. Storage still never overwrites an object, and a row always names an object it can read, even if the command is interrupted.
* *`stored_sha256` is the hash of the object as stored.* Backups compare what they copy against it, so they still detect missing and damaged files without needing the data key, and a restored copy holds the same ciphertext under the same names.

The schema owner may change only the storage columns, and only to ciphertext under a different key; what describes the file (owner, name, type, size, hash, time) never changes. The application role cannot update them at all. A download is now read whole and decrypted before it is sent (evidence is at most `EVIDENCE_MAX_BYTES`, 10 MB by default), instead of streamed.

**Old uploads and key changes use one command.** `npm run platform-admin -- encrypt-stored-data` (schema-owner credentials) encrypts payroll uploads and evidence files stored before there was a key, and re-encrypts those under a key listed in `DATA_ENCRYPTION_PREVIOUS_KEYS` with the current one. It works in batches, checks each one's hash before encrypting, stops at the first it cannot read, and records `payroll.uploads_encrypted` and `personal.evidence_encrypted` in the audit log with counts and the key id. If an old evidence copy cannot be deleted afterwards, the command names it; nothing refers to it any more, and closing the account still removes it with the rest of the person's folder. To change the key: move the old key to `DATA_ENCRYPTION_PREVIOUS_KEYS`, set the new one, restart, then run the command.

**A server without the key says so.** A download it cannot decrypt answers 503 `encryption_key_missing`, with a message that does not name the key; the stored row names it (`key_id`) for the operator.

**Without a key (development), uploads and files are stored as before.** Imports keep working and the tests cover both paths. The test API runs with a key by default.

**Whole files, not rows.** Imported rows (`payroll.pay_lines`, `payroll.employee_matches` and the rest) stay readable by the database: AwardWise queries, matches and assesses them in SQL, and the database's row policies protect them. An upload or an evidence file is where a whole document is kept as it was given.

## Consequences
* `DATA_ENCRYPTION_KEY` must be kept like the backup and MFA keys, separately from the database and its backups, with a copy. Losing it makes the uploads and evidence files unreadable for good. The imported rows, pay runs, assessments and the records describing each file are not affected.
* A restored backup needs the key that was current when the backup was made (for payroll uploads and evidence files alike), so a previous key must be kept as long as backups made with it (30 days by default, ADR-0030).
* Someone with database access and the server's settings can still read everything. This protects copies of the database, the storage folder and backups taken without the key.
* **Not encrypted by the application:** published source documents (`kb.source_documents`), which are public records, and everything else in the database, which its row policies protect. Disk or volume encryption is a hosting choice, documented for deployment.
