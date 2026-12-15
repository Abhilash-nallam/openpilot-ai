# OpenPilot AI

OpenPilot AI is an open-source, Cloudflare-first foundation for multi-channel AI
automation. It is being implemented in milestones; this release contains the
TypeScript workspace, Cloudflare Worker health endpoints, initial D1 schema,
and CI/deployment scaffolding. It also includes deterministic intent parsing,
validated action plans, provider fallback, and Gemini, Workers AI, and
OpenAI-compatible LLM adapters. Authentication, messaging integrations,
persisted provider settings, and the dashboard are not implemented yet.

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

The AI engine is available as `@openpilot/ai-engine` and can create plans from
simple commands without credentials. For other requests it accepts configured
providers from `@openpilot/llm-providers`; it does not persist keys, call tools,
or execute plans. Treat returned plans as proposals, not completed actions.
The provider package includes a Gemini adapter, a Cloudflare Workers AI
adapter, and an OpenAI-compatible adapter usable with Groq, Cerebras, Ollama,
or a BYOK endpoint. Provider credentials are passed to adapter constructors
and are not stored by this milestone. Token usage is returned with a plan but
is not persisted or quota-enforced yet.

The `@openpilot/plugin-sdk` and `@openpilot/automation-engine` packages provide
native action registration, input/output validation, permission checks,
conditional sequential workflows, tenant-scoped idempotency, cancellation, and
approval pauses. The automation package now includes a D1-backed execution
service and Queue consumer with a D1 outbox, lease recovery, retry tracking,
approval resumption, cancellation, and execution events. The older in-memory
executor remains available for compatibility and tests. The API does not yet
provide authenticated workflow endpoints or register built-in integration
plugins, so users cannot submit workflows through the dashboard.

Queue-backed handlers use at-least-once delivery. Stable idempotency keys are
passed to plugin actions, but external side effects are only deduplicated if
the integration honors those keys; exactly-once external execution cannot be
guaranteed across Worker restarts.

Before local Worker development or deployment, create a D1 database and update
`database_id` in `wrangler.jsonc` with the ID returned by Cloudflare. Apply the
schema with `pnpm exec wrangler d1 migrations apply openpilot-ai --local`.
Before a remote deploy, create Cloudflare Queues named
`openpilot-ai-workflows` and `openpilot-ai-workflows-dlq`. Wrangler's local
development runtime uses the configured queue bindings.
Queue and Cron bindings are declared in `wrangler.jsonc`.

## Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md). The deployment workflow is manually
triggered on `main`; production deployment requires explicit Cloudflare GitHub
secrets and verifies the configured API health URL. No deployment has been
run from this repository.

## License

MIT. See [LICENSE](LICENSE).
