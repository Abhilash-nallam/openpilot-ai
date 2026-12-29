# Event-X

<p align="center">
  <img width="250" height="250" alt="Neon Event-X Calendar Icon" src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c" />
</p>

Event-X is a lightweight Telegram event reminder service, powered by the OpenPilot AI Cloudflare foundation. Create an event, choose its date and time, and receive an automatic Telegram notification when it is due.
It includes deterministic AI planning, validated native plugins, a D1-backed
durable workflow engine, Queue/outbox execution, authentication, workspaces,
invitations, API keys, audit events, and Cloudflare Workers deployment
scaffolding. The authenticated web dashboard is served as Worker static assets
and consumes the existing session, workspace, workflow, approval, and API-key
endpoints.



## Event-X Telegram reminders

Event-X keeps event scheduling simple. Open the Telegram bot and use:

- `/remind` — create an event through two short prompts.
- `/remind Event name | YYYY-MM-DD HH:mm` — create an event in one message.
- `/events` — list upcoming reminders.
- `/done EVENT_ID` — mark a reminder complete.
- `/cancel EVENT_ID` — cancel a reminder.
- `/help` — show the command guide.

Reminder times use **Asia/Kolkata (IST)**. Cloudflare D1 stores reminders and the existing every-minute Cron Trigger delivers due Telegram notifications. Reminder delivery therefore runs independently of an open Telegram session. The Event-X reminder service does not need an AI model call.

See [Event-X setup and operations](docs/event-x.md).

## Requirements

- Node.js 22 or newer
- pnpm 10.12.1
- (Optional) Cloudflare account and Wrangler authentication for remote deploys

## Validation

GitHub Actions validates formatting, dashboard and backend types, dashboard
unit tests, backend unit/integration tests, migrations, Worker and dashboard
asset builds, dependencies, and CodeQL/secrets scanning on pushes and pull
requests. `GET /health` checks Worker liveness without external services.
`GET /ready` also checks D1 and returns `503` until a working `DB` binding is
configured. The development server uses Wrangler's local D1 emulator.

The M6 dashboard provides registration, login/logout, email verification,
workspace switching, overview, sequential workflow creation, run history and
details, approval decisions, API-key management, and account status. It uses
same-origin Secure HttpOnly session cookies and the backend CSRF cookie/header
mechanism. The dashboard does not store session tokens.

The current API does not expose provider configuration, plugin discovery,
workflow update/delete/enable controls, global run analytics, member or
invitation listing, or profile update endpoints. The API's plugin registry is
empty, so workflow definitions can be saved but cannot currently execute plugin
actions. The interface labels these limits and does not fabricate provider
usage or available integrations. See [the dashboard guide](docs/dashboard.md)
and [the API guide](docs/api.md).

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
executor remains available for compatibility and tests. Authenticated,
tenant-scoped workflow endpoints are available for creating, reading,
executing, cancelling, and approving workflow runs; clients need the
appropriate user role or API-key scope. See [the API guide](docs/api.md).

Queue-backed handlers use at-least-once delivery. Stable idempotency keys are
passed to plugin actions, but external side effects are only deduplicated if
the integration honors those keys; exactly-once external execution cannot be
guaranteed across Worker restarts.

Queue and Cron bindings are declared in `wrangler.jsonc`. Feature branch
validation does not deploy or migrate production. Dashboard static assets are
compiled from TypeScript during the GitHub Actions build; the production
deployment workflow remains manual and restricted to `main`.

## Deployment and operations

See [DEPLOYMENT.md](DEPLOYMENT.md). The production deployment workflow is
explicitly manual and restricted to `main`; it requires protected environment
approval and Cloudflare GitHub secrets. Production migrations and deployment
remain disabled until the authorized operator runs that workflow.

## License

MIT. See [LICENSE](LICENSE).
