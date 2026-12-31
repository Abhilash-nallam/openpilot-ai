# Event-X Dashboard

The Event-X dashboard is served by the API Worker from apps/dashboard/public. TypeScript source lives in apps/dashboard/src; GitHub Actions compiles it before the Wrangler build. The dashboard does not require a separate frontend hosting service.

## Authentication and tenant scope

The dashboard calls the same-origin API using browser-managed cookies with same-origin credentials. It never reads or persists the HttpOnly session cookie. Mutating requests copy the non-HttpOnly CSRF cookie into X-CSRF-Token; tenant-scoped requests send X-Tenant-ID for the selected workspace. Workspace selection and one-time API key secrets are held in page memory.

Startup resolves the session before showing the dashboard or sign-in form. Requests time out after eight seconds; transient GET failures are retried once, while failed writes are not replayed. Unauthenticated sessions open sign-in, and connection/bootstrap failures remain visible with a retry action.

## Current screens

- Registration, login, logout, and email verification token submission.
- Overview counts and recent workflow run histories.
- Sequential workflow definition builder with step IDs, plugin/action IDs, JSON inputs, and optional conditions referencing earlier outputs.
- Workflow list/search, execution histories and details, cancellation, and approval decisions.
- Event triggers, integrations, and AI provider navigation areas.
- Workspace switching/creation and invitation creation.
- API key listing, creation with explicit scopes, and revocation. A new secret is displayed once in page memory and is never written to browser storage.
- Account verification/session status, theme, and responsive navigation.

## Event-X v2 upgrade direction

1. Workflow studio: visual node-based authoring, branching, reusable steps, validation feedback, and workflow templates.
2. Run observability: live status refresh, step timeline, structured input/output inspection with secret redaction, retry visibility, and actionable error details.
3. Integration catalog: discover registered plugins and actions, explain required permissions, configure credentials securely, and test connections.
4. AI workspace: provider selection, model capabilities, budget/usage visibility, and human review of AI-generated workflow plans.
5. Workspace administration: member and invitation management, role visibility, audit history, and safer API-key lifecycle controls.

These are upgrade targets, not claims that every screen is already implemented.

## Security and reliability requirements

- Keep tenant identifiers and authorization decisions on the server as the source of truth.
- Never expose provider credentials or integration secrets in browser storage, logs, or workflow run output.
- Redact sensitive values in run inspection and audit events.
- Treat AI-generated plans as untrusted proposals; validate them against registered plugin schemas and permissions before execution.
- Require explicit approval gates for sensitive actions.
- Keep retry and idempotency behavior visible. Queue delivery is at-least-once, not exactly-once.

## GitHub-hosted checks

CI runs formatting, dashboard and backend type checks, tests, migration validation, and a Wrangler dry-run build. Preview workflows validate the dashboard and isolated preview Worker. Production deployment remains manually authorized as documented in DEPLOYMENT.md.
