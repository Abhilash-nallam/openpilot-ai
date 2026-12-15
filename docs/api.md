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
- `POST /workspaces/:tenantId/invitations` — owner/admin; body `{ "email", "role" }`
- `POST /workspaces/:tenantId/invitations/:invitationId/revoke`
- `POST /workspaces/invitations/accept` — body `{ "token": "..." }`
- `POST /workspaces/:tenantId/members/:userId/role` — owner only.

## API keys

- `POST /api-keys` — owner/admin; returns the secret once.
- `GET /api-keys`
- `POST /api-keys/:keyId/revoke`

API-key scopes: `workflow:read`, `workflow:execute`, `workflow:approve`,
and `api-key:manage`.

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

## Errors and correlation

Errors use stable JSON bodies such as `{"error":"unauthorized"}`. A response
includes `X-Correlation-ID`; clients may supply a safe correlation ID.
