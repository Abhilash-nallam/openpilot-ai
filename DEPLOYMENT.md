# Deployment

## Cloudflare resources

1. Install dependencies with `pnpm install`.
2. Authenticate Wrangler using `pnpm exec wrangler login`.
3. Create a D1 database: `pnpm exec wrangler d1 create openpilot-ai`.
4. Put the generated database ID in `wrangler.jsonc` as `database_id`.
5. Apply migrations locally for development or remotely for a provisioned deployment:
   `pnpm exec wrangler d1 migrations apply openpilot-ai --remote`.
6. Deploy with `pnpm exec wrangler deploy`.

Do not run the remote migration or deploy commands until the intended Cloudflare
account and environment are confirmed.

## GitHub Actions

Configure these repository secrets:

- `CLOUDFLARE_API_TOKEN`: scoped to the required Worker and D1 permissions.
- `CLOUDFLARE_ACCOUNT_ID`: target account.
- `CLOUDFLARE_DATABASE_ID`: the D1 database UUID for the production environment.

Set the `API_BASE_URL` variable in the `production` GitHub environment to the
deployed Worker URL. The deploy workflow only publishes `main`, waits for the
reusable CI workflow, applies remote migrations, and checks `/health`. Feature
branches and pull requests do not deploy.

The Cloudflare account ID is supplied by the workflow environment. D1's
database ID is a deployment resource identifier, not a credential, and must
match the database created for that environment. Keep development and
production databases separate.

## Personal and shared modes

Neither deployment mode is feature-complete yet. The initial Worker and schema
are suitable foundations; authentication, tenant-aware request context,
provider configuration, and per-environment resource provisioning must be
implemented before exposing the service to users.
