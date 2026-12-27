# Deployment, migrations, and Cloudflare setup

No production migration or deployment is performed by feature branch pushes.
The repository's only deployment workflow is manually triggered through GitHub
Actions and is restricted to `main` plus the protected `production`
environment.

The `Preview` workflow is separate from production and runs only on
`feature/core-foundation` (or when manually dispatched on that branch). It
deploys the `openpilot-ai-preview` Worker and applies migrations only to the
`openpilot-ai-preview-db` D1 database. Its generated Wrangler configuration
uses separate preview queue names; it does not read or modify production
resource IDs.

## Preview environment

Configure the GitHub Actions `preview` environment with:

- Secret `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_PREVIEW_API_TOKEN`) — a
  Cloudflare API token permitted to deploy the preview Worker and apply
  migrations to the preview database.
- Secret `CLOUDFLARE_ACCOUNT_ID`.
- Variable `CLOUDFLARE_PREVIEW_DATABASE_ID` — the UUID of
  `openpilot-ai-preview-db`.
- Secret `TELEGRAM_BOT_TOKEN` — the token for the dedicated preview/test bot.
- Secret `TELEGRAM_WEBHOOK_SECRET` — the webhook secret token used by both
  Telegram `setWebhook` and the preview Worker; use the same value in both
  places. The Preview workflow applies it as a Worker secret, registers
  `https://openpilot-ai-preview.<account-subdomain>.workers.dev/events/telegram`,
  and verifies the registered URL with `getWebhookInfo` without printing
  credentials.

Create these isolated Cloudflare Queues in the same account before deploying:

- `openpilot-ai-preview-workflows`
- `openpilot-ai-preview-workflows-dlq`

The preview environment's API token must not be used by production deployments.
The workflow checks required GitHub configuration names without printing any
secret values and writes the deployed Workers URL and smoke-test results to the
Actions summary. GitHub-hosted Playwright tests create a unique disposable
account and workspace for each run. They verify the UI's supported behavior;
they do not fabricate workflow runs or approvals.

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
- `EMAIL_PROVIDER=webhook` — select the generic HTTP webhook adapter
- `EMAIL_PROVIDER_WEBHOOK_URL` — HTTPS delivery endpoint
- `APP_BASE_URL` — public application URL used to form verification/invitation links
- `EMAIL_PROVIDER_WEBHOOK_SECRET` — Cloudflare secret used as the webhook bearer credential
- `EMAIL_VERIFICATION_PROVIDER` — legacy alias for `EMAIL_PROVIDER`

## Email providers

No email provider is configured by default. With no supported adapter and
complete configuration, registration and invitation creation return and audit
`provider_status=not_configured`; they never claim an email was sent. The
webhook adapter sends the recipient, action URL, and single-use token to the
configured endpoint. A 2xx response means provider-accepted, not delivered.
Provider failures are audited without tokens or credentials. Store the webhook
credential only as a Cloudflare secret or GitHub Actions secret; never in
source, public configuration, or logs. Configure `APP_BASE_URL` to a trusted
application that posts verification tokens to `/auth/verify-email` and
invitation tokens to `/workspaces/invitations/accept`.

## Security model

The Worker uses tenant membership authorization, role checks, opaque sessions,
hashed API keys, Secure HttpOnly cookies, CSRF validation, origin/CORS
allowlists, rate limiting, audit events, correlation IDs, redacted structured
logs, and security headers. External side effects remain at-most-once without
provider idempotency; Queue delivery is at-least-once.
