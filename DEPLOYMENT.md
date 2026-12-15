# Deployment, migrations, and Cloudflare setup

No production migration or deployment is performed by feature branch pushes.
The repository's only deployment workflow is manually triggered through GitHub
Actions and is restricted to `main` plus the protected `production`
environment.

## Cloudflare resources

Provision a separate D1 database and queue pair for each environment:

- D1 binding: `DB`, database name `openpilot-ai`
- Queue producer/consumer: `openpilot-ai-workflows`
- Dead-letter queue: `openpilot-ai-workflows-dlq`
- Cron Trigger: every minute

Never commit database IDs or credentials. `wrangler.jsonc` is a build template;
the deployment workflow generates its deployment configuration from GitHub
secrets.

## Required GitHub secrets

Configure repository or production-environment secrets:

- `CLOUDFLARE_API_TOKEN` — least-privilege token for the target account,
  Worker, D1 migrations, and configured queues.
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_DATABASE_ID`

Configure the `production` environment variable `API_BASE_URL` for the health
check. Protect the environment with required reviewer approval and prevent
branch rules from exposing feature branches to production.

## Migrations

Sequential migrations live in `migrations/`. Existing migrations must never be
edited. Add the next numbered migration for schema changes and extend
`scripts/validate-migrations.mjs` with required-table or cross-tenant checks.
The explicit deployment workflow applies migrations automatically, but only
after CI and production-environment authorization.

## Authentication variables

Set in the Cloudflare environment through the deployment process or
configuration, never in source:

- `CORS_ALLOWED_ORIGINS` — comma-separated exact origins
- `COOKIE_DOMAIN` — optional exact cookie domain
- `SESSION_TTL_SECONDS`
- `LOGIN_MAX_ATTEMPTS`
- `RATE_LIMIT_WINDOW_SECONDS`
- `REQUIRE_EMAIL_VERIFICATION`
- `EMAIL_VERIFICATION_PROVIDER` — adapter name only
- provider credentials — provider-owned secret names, never logged

## Email providers

No email provider is configured by default. Registration does not send or claim
to send verification mail unless a provider adapter is implemented and
configured. Provider credentials and webhook signing secrets must remain in
GitHub/Cloudflare secrets.

## Security model

The Worker uses tenant membership authorization, role checks, opaque sessions,
hashed API keys, Secure HttpOnly cookies, CSRF validation, origin/CORS
allowlists, rate limiting, audit events, correlation IDs, redacted structured
logs, and security headers. External side effects remain at-most-once without
provider idempotency; Queue delivery is at-least-once.
