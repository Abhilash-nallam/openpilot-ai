# Dashboard

The web dashboard is served by the API Worker from `apps/dashboard/public`.
TypeScript source lives in `apps/dashboard/src`; GitHub Actions compiles the
source into the asset directory before the Wrangler dry-run build. No separate
frontend service or new third-party dependencies are required.

## Authentication and tenant scope

The dashboard calls the same-origin API using browser-managed cookies with
`credentials: "same-origin"`. It never reads or persists the HttpOnly session
cookie. Mutating requests copy the non-HttpOnly CSRF cookie into
`X-CSRF-Token`; tenant-scoped requests send `X-Tenant-ID` for the currently
selected workspace. Workspace selection and API key secrets are held in page
memory; only the non-sensitive theme preference is stored in local storage.

Startup resolves the session before showing the dashboard or sign-in form.
Requests time out after eight seconds; transient GET failures are retried once,
while failed writes are reported without replaying them. Unauthenticated
sessions open the sign-in form, authenticated 401 responses return to sign-in,
and connection/bootstrap failures remain visible with a retry action.

## Available screens

- Registration, login, logout, and email verification token submission.
- Overview counts from workflow lists and recent run histories, with provider
  usage explicitly unavailable because it is not persisted by the API.
- Sequential workflow definition builder with step IDs, plugin/action IDs,
  JSON inputs, and optional conditions referencing earlier outputs.
- Workflow list/search, execution histories and details, cancellation, and
  approval decisions.
- Workspace switching/creation and invitation creation.
- API key listing, creation with explicit scopes, and revocation. A new secret
  is displayed once in page memory and is never written to browser storage.
- Account verification/session status, theme, and responsive navigation.

## Backend limitations intentionally surfaced

The existing API does not provide a trigger schema, provider-configuration
routes, provider usage, plugin discovery, workflow update/delete/enable
controls, workspace member/invitation listing, or account-profile changes.
The API's current plugin registry is empty. Definitions may be saved, but
execution is disabled in the UI until backend actions are registered. Approval
behavior is configured by each action's backend policy; the UI cannot invent
it. These unavailable functions are not represented as working features.

## GitHub-hosted checks

The CI workflow runs Prettier, dashboard TypeScript checking, focused dashboard
API/definition tests, existing backend tests and migration checks, and the
Wrangler dry-run build. The Preview workflow builds the dashboard modules,
checks that the Worker serves them as JavaScript assets, then runs browser
coverage against the isolated preview Worker. Existing dependency audit and
security workflows remain enabled. Production deployment remains manually
authorized as documented in [DEPLOYMENT.md](../DEPLOYMENT.md).
