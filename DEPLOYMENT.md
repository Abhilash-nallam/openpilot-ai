# Deployment

## Cloudflare resources

1. Install dependencies with `pnpm install`.
2. Authenticate Wrangler using `pnpm exec wrangler login`.
3. Create a D1 database: `pnpm exec wrangler d1 create openpilot-ai`.
4. Put the generated database ID in `wrangler.jsonc` as `database_id`.
5. For a remote deployment, create the Queues in the intended Cloudflare
   account (local Wrangler queue emulation uses the configured bindings):
   `pnpm exec wrangler queues create openpilot-ai-workflows`
   and `pnpm exec wrangler queues create openpilot-ai-workflows-dlq`.
6. Apply D1 migrations locally for development:
   `pnpm exec wrangler d1 migrations apply openpilot-ai --local`.
   For a provisioned deployment, use `--remote` instead.
7. Deploy manually with `pnpm exec wrangler deploy`.

Do not run the remote migration or deploy commands until the intended Cloudflare
account and environment are confirmed.

## GitHub Actions

Configure these repository secrets:

- `CLOUDFLARE_API_TOKEN`: scoped to Worker, D1, and Queues permissions needed
  for deploying the configured producer and consumer bindings.
- `CLOUDFLARE_ACCOUNT_ID`: target account.
- `CLOUDFLARE_DATABASE_ID`: the D1 database UUID for the production environment.

Set the `API_BASE_URL` variable in the `production` GitHub environment to the
deployed Worker URL. The deployment workflow is manual-only and rejects runs
unless the selected branch is `main`. It waits for the reusable CI workflow,
applies remote migrations, deploys the Worker, and checks `/health`; feature
pushes and pull requests cannot trigger production deployment.

The Worker consumes `openpilot-ai-workflows` with one message per batch and up
to five Cloudflare-managed retries. Exhausted messages are routed to
`openpilot-ai-workflows-dlq`, where the run is marked failed. A one-minute Cron
Trigger dispatches persisted D1 outbox entries that could not be published
immediately.

The Cloudflare account ID is supplied by the workflow environment. D1's
database ID is a deployment resource identifier, not a credential, and must
match the database created for that environment. Keep development and
production databases separate.

## Personal and shared modes

Neither deployment mode is feature-complete yet. The initial Worker and schema
are suitable foundations; authentication, tenant-aware request context,
provider configuration, and per-environment resource provisioning must be
implemented before exposing the service to users.
