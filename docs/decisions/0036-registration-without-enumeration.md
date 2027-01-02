# ADR-0036: Signing up does not reveal whether an address has an account

**Status:** Accepted (2027-01-01). Migration `0028_registration_links`. Adds one function to the SECURITY DEFINER allow-list (ADR-0007). Replaces the duplicate-address answer that ADR-0008 accepted for the time being.

## Context
Sign-up answered 409 for an address that already had an account and signed a new person in straight away. Anyone could use it to find out whether a given person uses AwardWise. That is personal information in itself: an account suggests an employment relationship, or a dispute with an employer. Sign-in and password reset already gave the same answer either way (ADR-0008, ADR-0013), so sign-up was the one remaining way to tell. The security review listed it as needing a decision.

The product owner decided (2027-01-01) that sign-up should hide whether an address already has an account.

Hiding it means sign-up cannot sign anyone in, and cannot create the account straight away. If it did, signing in afterwards with the password just chosen would work for a new address and fail for a taken one.

## Decision
**Signing up records a pending registration and answers 202**, the same body whatever the address: "check your email".
* The request does the same work either way: it hashes the password, stores the pending registration (`identity.registrations`: address, name, password hash) and queues one email job. Whether the address has an account is not looked up during the request.
* Limits: 20 sign-ups an hour per client address, as before, and now 5 an hour per email address, since each sign-up sends an email. The per-address limit applies whether or not the address has an account.
* Without email (`MAIL_DRIVER=disabled`), sign-up answers 503. It does not create an account that nobody could confirm.

**The sender decides at send time** (`notify.send_registration`, on the notify queue):
* A new address gets **a single-use link**, valid for 24 hours. As with the other email links, the token is minted at send time. Only its SHA-256 is stored, and it appears in no job, event or log.
* An address that has an account gets **a notice with no link**: someone tried to sign up with this address; sign in, or reset the password; if it was not you, nothing has changed.
* Neither email repeats the name typed in. Anyone can choose that name, so it could be used to send their text to someone else.
* The email log records which of the two was sent (`identity.registration` or `identity.registration_existing`).

**Opening the link creates the account.** `POST /identity/register/complete` calls `identity.complete_registration`, which:
* creates the account with its address verified, since the link proves the address;
* withdraws every other pending registration for that address;
* starts a session, as sign-up used to.

A link that is unknown, expired or used, or whose address has an account by now, gets the same 400 as other email links. The account page asks for a button press before creating the account, so a mail scanner that opens links creates nothing.

**The application can no longer create accounts directly.**
* Its insert grant and policy on `identity.users` are removed.
* It can insert a pending registration but cannot read, change or delete one.
* The notify role reads the address and the dates, never the password hash.

**Pending registrations are deleted** a day after they expire, by the retention sweep (ADR-0033). The sweep's counts gain `registrations`.

## Consequences
* A new person needs to open an email before they can use AwardWise. A typo in the address now means no account rather than an account at the wrong address.
* An invitation link is kept only in the browser tab it was opened in. If the person finishes signing up from the email in another tab, they open the invitation link again; the page tells them so.
* Accounts made before this change keep their verification state, and can still ask for a verification link.
* An address with an account receives a notice each time someone signs up with it, at most 5 an hour.
* Sign-up's timing still differs slightly with database load, but not with whether the address is taken: that is decided later, in the worker.
* Development needs `MAIL_DRIVER=file`, now the value in `.env.example`; sign-up links are read from the `.eml` files in `MAIL_FILE_PATH`. Production refuses `file`, so it needs SMTP.
