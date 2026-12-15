# Authentication architecture

OpenPilot uses opaque random session secrets. Only their SHA-256 digest is
stored in D1; the secret exists in an HTTP-only Secure SameSite=Lax cookie.
Passwords use PBKDF2-SHA256 with a random salt and 100,000 iterations.

Session cookies expire and can be revoked. Mutating browser requests require
both the session cookie and an `X-CSRF-Token` equal to the separate CSRF
cookie. API-key calls use `Authorization: Bearer op_...` and must select a
tenant with `X-Tenant-ID`.

Email verification is opt-in through `REQUIRE_EMAIL_VERIFICATION=true`.
Verification tokens are random, digested, expiring, single-use values.
The adapter intentionally has no external provider implementation. Set
`EMAIL_VERIFICATION_PROVIDER` only when an integration is added and a verified
provider sends the activation link. Registration never claims an email was sent
without a configured provider.

## Public activation policy

- Development/test or public launches may set verification to false.
- Production should set verification to true after an email provider exists.
- Invitations require the user's email to match the invited address.
- Personal workspaces are created as owner memberships.
