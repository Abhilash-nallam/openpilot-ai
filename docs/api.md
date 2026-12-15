# API

All mutating requests must use JSON and, for browser sessions, `X-CSRF-Token`.
Tenant-scoped requests use `X-Tenant-ID`.

## Authentication

- `POST /auth/register` — register and create a personal workspace.
- `POST /auth/login` — establish a session cookie.
- `POST /auth/logout` — revoke the current session.
- `POST /auth/verify-email` — body `{ "token": "..." }`.
- `GET /auth/me` — current user and actor.

## Workspaces and memberships

- `GET /workspaces`
- `POST /workspaces` — body `{ "name": "..." }`
- `POST /workspaces/:tenantId/invitations` — owner/admin user session; body `{ "email", "role" }`
- `POST /workspaces/:tenantId/invitations/:invitationId/revoke`
- `POST /workspaces/invitations/accept` — active user session; body `{ "token": "..." }`
- `POST /workspaces/:tenantId/members/:userId/role` — owner user session only.

API-key actors cannot create workspaces, invite or accept invitations, or
change workspace membership roles. An invitation response includes
`invitation.provider_status`; it never includes the invitation token.

## API keys

- `POST /api-keys` — owner/admin; requires `X-Tenant-ID`, returns the secret once.
- `GET /api-keys` — requires `X-Tenant-ID`.
- `POST /api-keys/:keyId/revoke` — requires `X-Tenant-ID`.

Scopes are explicit capabilities, not role grants:

- `api-key:manage` — list, create, or revoke API keys.
- `workflow:read` — list workflows and read workflow, run, and step details.
- `workflow:execute` — create workflows, enqueue runs, or cancel runs.
- `workflow:approve` — list and decide pending approvals.

API-key requests must use `Authorization: Bearer op_...` and `X-Tenant-ID`.
Each API-key route checks its mapped scope in addition to the key owner's
current tenant role. Unknown scopes are rejected, omitted scopes are not
inferred, and a key may only create child keys with scopes it already has.
User-session requests continue to use tenant roles. Sessions and keys for
disabled users are rejected.

## Workflows

- `POST /workflows`
- `GET /workflows`
- `GET /workflows/:workflowId`
- `POST /workflows/:workflowId/execute`
- `GET /workflows/:workflowId/runs`
- `GET /workflows/runs/:runId`
- `POST /workflows/runs/:runId/cancel`
- `GET /workflows/approvals`
- `POST /workflows/approvals/:approvalId/approve`
- `POST /workflows/approvals/:approvalId/reject`

Execution preserves the existing D1 outbox, Queue, lease recovery,
idempotency, plugin permission, and approval engine.

## Email delivery

Registration returns `provider_status` (`accepted`, `failed`, or
`not_configured`). Invitation creation returns the same status in its
`invitation` object. Verification/invitation secrets are delivered only in the
configured provider request and are never included in these public responses.
With the webhook adapter, configure `EMAIL_PROVIDER=webhook`,
`EMAIL_PROVIDER_WEBHOOK_URL`, `EMAIL_PROVIDER_WEBHOOK_SECRET`, and
`APP_BASE_URL`. The webhook receives an event, recipient, single-use token,
expiry, and action URL. The client should submit a verification token to
`POST /auth/verify-email` or an invitation token to
`POST /workspaces/invitations/accept`. A webhook 2xx response means accepted
by the provider, not confirmed delivered. Provider outcomes are audited
without token or credential data.

## Errors and correlation

Errors use stable JSON bodies such as `{"error":"unauthorized"}`. A response
includes `X-Correlation-ID`; clients may supply a safe correlation ID.
