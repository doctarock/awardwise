# ADR-0013: Notifications, email delivery and email links

**Status:** Accepted (before Milestone 007; requested by the product owner, 2026-11-25). Amends ADR-0008 (email flows deferred there). Adds two functions to the SECURITY DEFINER allow-list (ADR-0007).

## Context
Several things need to reach people outside the page they happen to have open:
* staff must hear about automatic publications (ADR-0012), extractions waiting for a decision and new source documents;
* Milestone 007 needs invitations, claim verification and change requests to reach employers and employees;
* accounts need email verification and password reset, which ADR-0008 deferred until an email provider existed.

No email provider has been chosen, and none should be assumed.

## Decision
**One notification board per person.** `notify.notifications` holds one row per recipient: kind, title, body and a same-origin link. A recipient can only read their own and mark them read or unread (RLS plus column privileges). The text is written for the reader and never contains pay amounts or other sensitive values. The link leads to the detail, behind the usual access checks. The database refuses any link that is not a same-origin path.

**Notifications come from outbox events, in the worker, as a system role.**
* `notify.deliver` subscribes to every event type that has a renderer (`packages/notify/src/renderers.js`). It runs as the NOLOGIN role `awardwise_notify`, which follows the ingest role pattern (ADR-0010): the app role may assume it, never inherits it, and its privileges are pinned by `tests/security/notify.test.js`.
* It can read account emails and names, staff roles and the few knowledgebase and ingestion fields that appear in messages. It cannot read passwords, sessions, tenant workforce data or knowledgebase content.
* Fan-out is idempotent: `UNIQUE (user_id, source_event_id, kind)`.
* Renderers re-read the current state, so nobody is told to act on something already handled.
* An extraction from a feed waits up to a minute for the automatic-publication decision before staff are told to review it.

**Email is per kind, and optional.**
* In-app notifications are always on. Each kind has an email default (`packages/notify/src/kinds.js`), and each person can turn email on or off per kind.
* Notification emails go only to active accounts with a verified address.
* Account-security emails (verification and reset links) are not notifications, and are always sent.

**Email delivery is provider-neutral.** `MAIL_DRIVER` is one of:

| Driver | Behaviour |
|---|---|
| `disabled` | The default. Deliveries are recorded as suppressed and links are never minted. |
| `file` | Development only. Writes `.eml` files; production refuses it. |
| `smtp` | Any SMTP submission service, with a small client built on `node:net`/`node:tls` and no dependency. |

The SMTP client:
* uses STARTTLS or implicit TLS, with certificate verification;
* refuses a server that does not offer STARTTLS, so encryption cannot be stripped by a downgrade;
* never sends credentials unencrypted;
* uses AUTH PLAIN only;
* reports errors with the SMTP code and stage, never the reply text or the credentials.

5xx replies are permanent; anything else is retried with backoff (8 attempts). Every notification and email job runs on the `notify` queue, so slow email cannot delay ingestion (`WORKER_QUEUES` defaults to `default,notify`).

**No secrets at rest.**
* `notify.email_messages` is a delivery log: recipient, kind, subject, status and attempts. It stores no bodies.
* Single-use links (`identity.email_tokens`) are requested by the API without a token. The worker mints the token at send time and stores only its SHA-256 hash. The token exists only in memory and in the email.
* Links use the URL fragment (`/account/#/verify-email?token=…`), so they are not sent to servers or in Referer headers. The page removes the token from the address bar before using it.

**Redemption needs no session, so two reviewed SECURITY DEFINER functions do it.**
* `identity.verify_email(hash)`: verification applies only while the account still has the address the link was sent to.
* `identity.reset_password(hash, scrypt_hash)`: a successful reset revokes every session and every other reset link, and marks the address verified (the link proves control of it).
* Both check the purpose, expiry and single use.

Request throttles:

| Request | Limit |
|---|---|
| Verification resend | 5 per hour per user |
| Reset request | 3 per hour per address, 20 per hour per IP |
| Redemption | 30 per 15 minutes per IP |

A reset request returns the same answer whether or not the address has an account.

## Consequences
* Staff are told about automatic publications, extractions waiting for a decision and new source documents. Milestone 007 adds kinds for employers and employees.
* Email does nothing until an SMTP service is configured. Choosing one, and its data-handling terms (personal information leaves AwardWise), is an operator decision. The interface allows an HTTP-API driver later without changing callers.
* SMTP is not transactional. A crash after a message is accepted, but before it is marked sent, causes one duplicate. For links, the retry mints a new token, so only the newest link works.
* Notification emails need a verified address. Accounts created before this change are unverified until their owner asks for a link.
* MFA is still deferred (ADR-0008).
