# OpenPilot AI

OpenPilot AI is an open-source, Cloudflare-first foundation for multi-channel AI
automation. It is being implemented in milestones; this release contains the
TypeScript workspace, Cloudflare Worker health endpoints, initial D1 schema,
and CI/deployment scaffolding. Authentication, integrations, AI providers,
workflow execution, and the dashboard are not implemented yet.

## Requirements

- Node.js 22 or newer
- pnpm 10.12.1
- (Optional) Cloudflare account and Wrangler authentication for remote deploys

## Local development

```sh
pnpm install
pnpm validate:migrations
pnpm test
pnpm check-types
pnpm build
pnpm --filter @openpilot/api dev
```

`GET /health` checks Worker liveness without external services. `GET /ready`
also checks D1 and returns `503` until a working `DB` binding is configured.
The development server uses Wrangler's local D1 emulator.

Before local Worker development or deployment, create a D1 database and update
`database_id` in `wrangler.jsonc` with the ID returned by Cloudflare. Apply the
schema with `pnpm exec wrangler d1 migrations apply openpilot-ai --local`.

## Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md). Production deployment is gated to `main`,
requires explicit Cloudflare GitHub secrets, and verifies the configured API
health URL after deployment. No deployment has been run from this repository.

## License

MIT. See [LICENSE](LICENSE).
