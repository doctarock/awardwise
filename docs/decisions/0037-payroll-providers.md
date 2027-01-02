# ADR-0037: Choosing a payroll provider: sign-in, encrypted tokens and read-only syncs

**Status:** Accepted (Milestone 013, 2027-01-01). Migration `0029_payroll_providers`. Builds on ADR-0028 (payroll data), ADR-0034 (encryption at rest) and ADR-0010 (outbound requests). No new SECURITY DEFINER function.

## Context
ADR-0028 left out a live provider until one was chosen and could be tested against. The product owner decided (2027-01-01) that the provider should be **selectable**: an employer chooses theirs from a list (Employment Hero, Xero, MYOB, Deputy), rather than AwardWise supporting one.

`docs/architecture/external-dependencies.md` still applies: no integration is offered until it has been built and tested against the provider's current API. No sandbox or account with any of the four is available yet. So what can be built now is everything they share; each provider's own part waits for its sandbox.

All four sign people in with OAuth 2.0 authorisation codes. A sync needs that person's tokens, kept for later, and calls to a system outside AwardWise.

## Decision
**Every provider is listed; only those ready can be chosen.**
* The list is `GET …/payroll/providers`: CSV, then each provider.
* Each provider has an availability:
  * `available`: built, tested, and set up on this server;
  * `not_set_up`: built, but this server has not registered an API client with the provider;
  * `not_built`: not yet tested against the provider's live system, which is true of all four today.
* The portal shows the providers that cannot be chosen, with the reason. Creating a connection to one answers 400 with that reason.

**Adapters.** Each provider is one module in `packages/payroll/src/providers/`. It gives:
* its endpoints and client, from server settings (`endpoints(config)`, or null if not set up);
* what it declares it can read;
* four calls: who the signed-in account is (`tenant`), discovery, a list of pay runs, and one pay run's lines and shifts.

  Each row names the response it came from and its place in it. Adding a provider means writing this module against its sandbox, adding its settings, and moving it out of the `not_built` list.

**Signing in** (OAuth 2.0 authorisation code with PKCE, RFC 6749 and RFC 7636):
* `POST …/connections/:id/authorise` returns the provider's sign-in address.
* **The state** is `<organisation id>.<32 random bytes>`. Only its SHA-256 is stored, in `payroll.oauth_states`, with the PKCE verifier encrypted. It works once, for 10 minutes, and only for the person who started it: the row policy shows each person only their own, and the code checks again.
* **Coming back:** the provider sends the person to `/portal/?code=…&state=…`, the one redirect address registered with every provider. The portal removes the code from the address bar and posts it to `POST …/payroll/oauth/complete`.
* **The exchange** sends the client secret only as HTTP Basic to the token endpoint. The server then asks which of the provider's accounts was chosen and queues the first sync.

**Tokens** are kept in `payroll.provider_tokens`:
* encrypted with `DATA_ENCRYPTION_KEY` (AES-256-GCM, bound to the organisation, the connection and which token it is, ADR-0034). Connecting needs the key; without it the answer is 503.
* never returned by the API, and never in a job, an event, the audit log, the organisation download (ADR-0035) or row history. The table has no row-change trigger.
* refreshed shortly before they expire. The new pair is saved at once, because providers rotate refresh tokens.
* deleted at once on disconnect. They also go with the connection when an organisation is deleted.
* stamped by the database with who signed in, and when.

**Outbound requests** (`providers/http.js`):
* HTTPS only, and only to the provider's own origins. Paths cannot point elsewhere.
* No redirects are followed. Responses are capped at 5 MB, each request has a time limit (`PAYROLL_PROVIDER_TIMEOUT_MS`, 20 s), and a sync makes at most 500 requests.
* GET only for data; the only POST is to the token endpoint.
* Errors keep the status and a plain reason, never the provider's response body or the token.

**Syncing.** `POST …/connections/:id/sync` queues one job (`payroll.provider_sync`, on the default queue), at most one per connection a minute. The worker acts for the person who asked:
1. It checks again that they are an active member with `payroll.manage`, in an open organisation. If not, it stops and records why.
2. It refreshes the token if needed.
3. It asks the provider what it provides, lists the pay runs, and reads those that are new or changed since the last successful sync (at most 26 in one sync; the next sync reads the rest). It keeps every response exactly as received.
4. In one transaction, it records the sync run with those responses as its raw payloads, encrypted (ADR-0034). The rows then go through **the same checks and writes as a CSV import**: the provider's records are written out as canonical CSV and planned by the same code. So nothing is guessed, money is never rounded, a new pay code is unmapped, employees match by employee number, a re-read pay run replaces its rows while keeping the earlier ones, and any problem fails the whole sync.

A failed sync is recorded with the reason (and, for bad data, each problem with the record it came from). Nothing from that sync is imported.

**A stand-in provider** (`providers/stand-in.js`, settings `PAYROLL_STAND_IN_*`) speaks a small API of AwardWise's own. The tests run it on a loopback port, and it can be used in development. The settings refuse it in production and anywhere other than a loopback or private address.

## Consequences
* Employers see every provider and why it is not available yet. CSV import still works with any payroll system.
* **To offer a provider:**
  * the product owner registers an API client with it (redirect address `https://<host>/portal/`) and provides a sandbox;
  * its adapter is written and tested against that sandbox, then its status is changed.

  The provider's terms, scopes and app review (`external-dependencies.md`) are checked at that point.
* Provider data is personal information leaving no trace outside AwardWise's database: responses are stored encrypted, as uploads are.
* Read-only stays true: no adapter has a call that writes.
* **Not built:**
  * the four adapters;
  * scheduled syncs (a person asks);
  * revoking tokens at the provider on disconnect (they are deleted here; the provider's own expiry applies);
  * webhooks;
  * choosing among several of the provider's accounts after sign-in (the one the provider names is used).
