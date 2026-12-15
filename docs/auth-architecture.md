# Authentication architecture

OpenPilot uses opaque random session secrets. Only their SHA-256 digest is
stored in D1; the secret exists in an HTTP-only Secure SameSite=Lax cookie.
Passwords use PBKDF2-SHA256 with a random salt and 100,000 iterations.

Session cookies expire and can be revoked. Sessions and API keys are rejected
if their owning user is disabled. Mutating browser requests require both the
session cookie and an `X-CSRF-Token` equal to the separate CSRF cookie; a
bearer header does not bypass CSRF when a session cookie is present. API-key
calls use `Authorization: Bearer op_...`, select a tenant with `X-Tenant-ID`,
and must have the route's explicit scope. Scopes are not inferred from a key's
workspace role. `workflow:read` reads workflows and runs,
`workflow:execute` creates workflows, starts/cancels runs,
`workflow:approve` reads and decides approvals, and `api-key:manage` lists,
creates, or revokes keys. Workspace and membership management is restricted
to user sessions because no owner-role API-key scope is defined. Child API keys
cannot exceed the scopes held by their API-key creator.

Email verification is opt-in through `REQUIRE_EMAIL_VERIFICATION=true`.
Verification tokens are random, digested, expiring, single-use values.
Delivery uses a provider adapter interface. The concrete generic HTTP webhook
adapter is enabled with `EMAIL_PROVIDER=webhook`,
`EMAIL_PROVIDER_WEBHOOK_URL`, `EMAIL_PROVIDER_WEBHOOK_SECRET`, and
`APP_BASE_URL`. It sends the action link and raw single-use token in the
provider payload, over HTTPS, using a bearer secret configured outside source
control. A 2xx response is recorded as `accepted`, not as confirmed delivery.
When the provider or required configuration is absent, delivery is recorded
and returned as `not_configured`; provider failures are returned as `failed`.
Public responses and audit details never include raw tokens or credentials.
The verification action link must lead to a client that submits the token to
`POST /auth/verify-email`; invitation links submit to
`POST /workspaces/invitations/accept`.

## Public activation policy

- Development/test or public launches may set verification to false.
- Production should set verification to true after the webhook/provider is
  configured and tested.
- Invitations require the user's email to match the invited address.
- Personal workspaces are created as owner memberships.
