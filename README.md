# Event-X

<p align="center">
  <img width="250" height="250" alt="Neon Event-X Calendar Icon" src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c" />
</p>

**Event-X is a Telegram event reminder bot.** Add an event with a date and time, and Event-X sends you a Telegram reminder when it is due.

## Use Event-X

1. Open your Event-X bot in Telegram and send `/start`.
2. Send `/remind`.
3. Enter the event name.
4. Enter the date and time.
5. Event-X confirms the reminder and sends a Telegram message when it is due.

You can also create a reminder in one message:

```text
/remind Project meeting | 2027-01-05 10:00
```

Useful commands:

- `/events` — list upcoming reminders.
- `/edit ID | New title | YYYY-MM-DD HH:mm` — edit and reschedule an event.
- `/done ID` — mark an event complete.
- `/cancel ID` — cancel a reminder.
- `/cancel` — stop the current reminder-creation flow.
- `/help` — show help.

Dates and times currently use India Standard Time (IST). See the [Event-X Telegram guide](docs/event-x-telegram.md) for examples and supported formats.

## How it works

Event-X stores reminders in Cloudflare D1. A Cloudflare Cron Trigger checks for due events every minute and sends Telegram messages through the Telegram Bot API. The reminder delivery path uses D1 and Telegram directly; it does not require the separate workflow Queue.

## Technical foundation

Event-X is built on the OpenPilot AI Cloudflare foundation. The repository retains the underlying packages and infrastructure for authentication, workspaces, API keys, deterministic AI planning, validated native plugins, durable workflow execution, Queue/outbox processing, and scheduled/webhook triggers. These are supporting platform capabilities, not the primary Event-X user experience.

The authenticated web dashboard currently provides registration, login/logout, email verification, workspace switching, overview, sequential workflow creation, run history and details, approval decisions, API-key management, and account status. Event reminders are currently managed through Telegram; dashboard event management is a planned follow-up.

The current API does not expose provider configuration, plugin discovery, workflow update/delete/enable controls, global run analytics, member or invitation listing, or profile update endpoints. The API's plugin registry is empty, so workflow definitions can be saved but cannot currently execute plugin actions. The interface labels these limits and does not fabricate provider usage or available integrations. See [the dashboard guide](docs/dashboard.md) and [the API guide](docs/api.md).

The AI engine is available as `@openpilot/ai-engine` and can create plans from simple commands without credentials. For other requests it accepts configured providers from `@openpilot/llm-providers`; it does not persist keys, call tools, or execute plans. Treat returned plans as proposals, not completed actions. The provider package includes a Gemini adapter, a Cloudflare Workers AI adapter, and an OpenAI-compatible adapter usable with Groq, Cerebras, Ollama, or a BYOK endpoint. Provider credentials are passed to adapter constructors and are not stored by this milestone. Token usage is returned with a plan but is not persisted or quota-enforced yet.

The `@openpilot/plugin-sdk` and `@openpilot/automation-engine` packages provide native action registration, input/output validation, permission checks, conditional sequential workflows, tenant-scoped idempotency, cancellation, and approval pauses. The automation package includes a D1-backed execution service and Queue consumer with a D1 outbox, lease recovery, retry tracking, approval resumption, cancellation, and execution events. The older in-memory executor remains available for compatibility and tests. Authenticated, tenant-scoped workflow endpoints are available for creating, reading, executing, cancelling, and approving workflow runs; clients need the appropriate user role or API-key scope. See [the API guide](docs/api.md).

Queue-backed handlers use at-least-once delivery. Stable idempotency keys are passed to plugin actions, but external side effects are only deduplicated if the integration honors those keys; exactly-once external execution cannot be guaranteed across Worker restarts.

## Requirements

- Node.js 22 or newer
- pnpm 10.12.1
- (Optional) Cloudflare account and Wrangler authentication for remote deploys

## Validation

GitHub Actions validates formatting, dashboard and backend types, dashboard unit tests, backend unit/integration tests, migrations, Worker and dashboard asset builds, dependencies, and CodeQL/secrets scanning on pushes and pull requests. `GET /health` checks Worker liveness without external services. `GET /ready` also checks D1 and returns `503` until a working `DB` binding is configured. The development server uses Wrangler's local D1 emulator.

Queue and Cron bindings are declared in `wrangler.jsonc`. GitHub Actions validation does not deploy or migrate production. Dashboard static assets are compiled from TypeScript during the GitHub Actions build; the production deployment workflow remains manual and restricted to `main`.

## Deployment and operations

See [DEPLOYMENT.md](DEPLOYMENT.md). The production deployment workflow is explicitly manual and restricted to `main`; it requires protected environment approval and Cloudflare GitHub secrets. Production migrations and deployment remain disabled until the authorized operator runs that workflow.

## License

MIT. See [LICENSE](LICENSE).
