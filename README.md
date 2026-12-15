# OpenPilot AI

OpenPilot AI is a Cloudflare-first foundation for tenant-scoped AI automation.
It includes deterministic AI planning, validated native plugins, a D1-backed
durable workflow engine, Queue/outbox execution, authentication, workspaces,
invitations, API keys, audit events, and Cloudflare Workers deployment
scaffolding.

## Requirements

- Node.js 22 or newer
- pnpm 10.12.1
- (Optional) Cloudflare account and Wrangler authentication for remote deploys

## Validation

GitHub Actions validates formatting, types, unit/integration tests, migrations,
Worker build, dependencies, and CodeQL/secrets scanning on pushes and pull
requests. `GET /health` checks Worker liveness without external services. `GET /ready`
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
register built-in integration plugins. Authenticated, tenant-scoped workflow
endpoints are available for creating, reading, executing, cancelling, and
approving workflow runs; clients need the appropriate user role or API-key
scope. See [the API guide](docs/api.md).

Queue-backed handlers use at-least-once delivery. Stable idempotency keys are
passed to plugin actions, but external side effects are only deduplicated if
the integration honors those keys; exactly-once external execution cannot be
guaranteed across Worker restarts.

Queue and Cron bindings are declared in `wrangler.jsonc`. Feature branch
validation does not deploy or migrate production.

## Deployment and operations

See [DEPLOYMENT.md](DEPLOYMENT.md). The production deployment workflow is
explicitly manual and restricted to `main`; it requires protected environment
approval and Cloudflare GitHub secrets. Production migrations and deployment
remain disabled until the authorized operator runs that workflow.

## License

MIT. See [LICENSE](LICENSE).
