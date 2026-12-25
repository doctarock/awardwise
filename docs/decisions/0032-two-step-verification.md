# ADR-0032: Two-step verification

**Status:** Accepted (part of Milestone 015, 2026-12-23). Migration `0023_two_factor`. Found as S5 in the [security review](../security/review-2026-12.md).

## Context
A password was the only thing between anyone and an account. ADR-0008 put a second factor off until email was built; email was built in Milestone 007 and the second factor was never picked up. AwardWise staff publish the award rates that every pay check uses, and employer owners and admins see pay data, so a leaked or reused password is enough to change results or read wages.

## Decision
**An authenticator app, with recovery codes.** Time-based codes (RFC 6238: HMAC-SHA1, six digits, 30 seconds), which every common authenticator app reads, with no outside service, no phone numbers and no new dependency. A code is accepted one step either side of now, and once: the step that matched is stored, and only a later step is accepted next. Ten single-use recovery codes are made when it is turned on, shown once, and stored only as SHA-256. Passkeys (WebAuthn) can be added later as another kind of factor.

**The secret is encrypted with a key outside the database.** AES-256-GCM under `MFA_ENCRYPTION_KEY`, with the person's id as additional data, so a database copy or a backup cannot produce codes, and a secret copied to another account does not decrypt. The key id is stored, so a wrong key is reported rather than guessed around. Production refuses to start without the key.

**The password alone gives a session that can only finish signing in.** It lasts 10 minutes and is refused by every route except finishing sign-in and signing out, checked once in the route definer. Finishing replaces it with a new session; nothing is upgraded in place, and the application role cannot mark a session verified after the fact.

**Staff powers need a verified session, everywhere.** `app.current_platform_role()` answers only when the API has set `app.staff_verified = 'on'` for the transaction, which it does only for a session that passed the second factor. So the staff pages and the row policies that use the function (platform audit events, email records, unpublished knowledgebase content) close together, and anything that forgets to set it gets no staff powers rather than all of them. Staff who have not turned it on are told so (403 `second_factor_required`); everyone else still gets 404. `MFA_REQUIRE_STAFF` can be off only outside production.

**Everyone else chooses.** Anyone can turn it on in their account. Turning it on ends every other session. Turning it off needs the password and a code; so do changing the password and closing the account, for someone who has it on. Codes and the password checks around them are limited to 10 per person per 15 minutes. Closing an account erases the authenticator and codes.

**Losing the phone and the codes** is for support, after checking who is asking outside AwardWise. An operator with schema-owner access runs `node scripts/platform-admin.js reset-second-factor <email>`, which removes the authenticator and codes, signs the person out everywhere, and records `identity.second_factor_reset` in the audit log. A support page for this belongs to the 015 item "time-limited support access".

## Consequences
* `MFA_ENCRYPTION_KEY` must be kept like the backup key: separately from the database and its backups, with a copy. Losing it means nobody can sign in with an app; recovery codes still work, and people can then set up again.
* Setting up shows the key as text and an `otpauth://` link; there is no QR code yet, because drawing one needs a QR encoder (no dependency was added).
* A person who reloads the page between the password and the code starts again at the password: the page no longer has the session's CSRF token, and the waiting session expires by itself.
* Employers cannot yet require it of their members. A per-organisation setting is a later step.
* Test suites that sign staff in with a password run with `MFA_REQUIRE_STAFF=false`; the two-step suites turn it on.
