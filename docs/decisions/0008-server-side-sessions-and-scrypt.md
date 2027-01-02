# ADR-0008: Server-side sessions, scrypt password hashing and derived CSRF tokens

**Status:** Accepted (Milestone 002)

## Context
The brief requires secure authentication with refresh and revocation handling, password hashing and CSRF protection, with minimal dependencies. Clients are first-party browser pages served from the same origin.

## Decision
* **Sessions** are opaque 256-bit random tokens in an `HttpOnly; SameSite=Lax` cookie (`Secure` when `PUBLIC_BASE_URL` is https). The database stores only SHA-256(token).
  * Idle timeout (default 120 min) slides on use, written at most once a minute. The absolute timeout defaults to 7 days. Both are configurable.
  * "Refresh" is the sliding idle expiry. There are no long-lived refresh tokens to steal.
  * Revocation is immediate, because every request resolves the session row. Users can list and revoke their sessions. A password change revokes all other sessions.
  * Rejected alternative: stateless JWTs. They need a denylist for revocation, which reintroduces server state with more complexity.
* **Passwords** use scrypt from `node:crypto` (N=32768, r=8, p=1 by default; production enforces N ≥ 32768). Parameters are stored with the hash, and hashes are upgraded on login when the configured cost rises. The policy is 12–256 characters, NFKC-normalised, with no composition rules (NIST SP 800-63B). Rejected alternative: argon2id via a native addon, to avoid a compiled dependency. Revisit if the platform needs it.
* **Login protection**: one generic failure message, equalised timing for unknown accounts, and database-backed throttles (10 attempts per email and 100 per IP per 15 minutes; 20 registrations per IP per hour) shared across API instances.
* **CSRF**: unsafe methods must send `x-csrf-token`, which equals SHA-256("awardwise-csrf:" + session token). A cross-site page cannot read the HttpOnly cookie, so it cannot compute the token. Requests with an `Origin` header must also be same-origin, which also covers login CSRF.

## Consequences
* Each authenticated request makes one indexed lookup on `identity.sessions`.
* MFA, email verification and password reset need an email provider and land in a later milestone. The session model will add an `mfa_verified_at` step-up marker then.
* Registration reports duplicate emails with 409, which allows account enumeration through sign-up. This is accepted until email verification exists, when sign-up will respond identically either way. *(Done in ADR-0036, 2027-01-01: sign-up answers the same either way, and the email says which.)*
