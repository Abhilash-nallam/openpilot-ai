# Event-X

<p align="center">
  <img
    width="250"
    height="250"
    alt="Event-X"
    src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c"
  />
</p>

<p align="center">
  <strong>Build workflows. Connect tools. Automate the work.</strong>
</p>

Event-X is an open-source, cloud-native automation platform for building, running, and monitoring reliable workflows. It combines a workflow workspace, AI-assisted planning foundations, a native plugin system, approvals, and durable execution on Cloudflare.

The repository currently contains a platform foundation: tenant-aware authentication and workspaces, workflow definitions, native action registration, D1-backed durable runs, Queue/outbox processing, scheduled and webhook triggers, Telegram event reminders, API keys, and a browser dashboard.

## Product direction

Event-X is the platform. Event reminders are one built-in application and example integration—not the identity of the whole product.

## Platform capabilities

- Workflow engine: sequential workflows, conditional steps, cancellation, retries, approval pauses, run history, and tenant-scoped idempotency.
- Native plugin SDK: validated action inputs and outputs, permission checks, approval policies, and an integration registry.
- Durable cloud execution: Cloudflare Workers, D1, Queues, an outbox, lease recovery, and scheduled processing.
- AI foundations: deterministic planning plus adapters for Gemini, Cloudflare Workers AI, and OpenAI-compatible providers.
- Workspace security: authenticated sessions, workspace isolation, role and API-key scopes, CSRF protection, and audit events.
- Dashboard: workflow authoring, execution history, approvals, integrations, triggers, workspace management, and API-key management.
- Event-X reminders: Telegram-based event reminder functionality.

## Architecture

| Layer      | Current implementation                       |
| ---------- | -------------------------------------------- |
| Dashboard  | TypeScript, browser-native UI, Worker assets |
| API        | Hono on Cloudflare Workers                   |
| Persistence | Cloudflare D1 and versioned SQL migrations   |
| Execution  | Cloudflare Queues, D1 outbox, scheduled recovery |
| AI         | `@openpilot/ai-engine` and `@openpilot/llm-providers` |
| Plugins    | `@openpilot/plugin-sdk` and native API action registry |
| Automation | `@openpilot/automation-engine`               |
| CI and previews | GitHub Actions                          |

The @openpilot/* package names are legacy internal package identifiers. The product and user-facing experience are named Event-X.

## Quick start

Requirements: Node.js 22.5 or newer, pnpm 10.12.1, and optionally a Cloudflare account with Wrangler authentication for remote deployment.

    pnpm install
    pnpm check-types
    pnpm test
    pnpm test-dashboard
    pnpm validate:migrations
    pnpm build

For local Worker development and Cloudflare setup, follow DEPLOYMENT.md. Do not run production migrations or deployment from a feature branch.

## Current status and honest limitations

Event-X has a substantial execution and security foundation, but it is not yet a complete no-code automation marketplace.

- Native actions are registered in the API, including utility and Telegram actions. Integrations still need careful credential handling, documentation, and end-to-end coverage before being advertised as production-ready.
- AI provider adapters exist, but tenant-safe provider settings, encrypted credential storage, usage accounting, and quota enforcement still need to be delivered.
- The dashboard supports core workflow and operations screens. Advanced visual branching, reusable templates, richer run inspection, and complete plugin configuration are planned upgrade work.
- Queue delivery is at-least-once. Idempotency is propagated to actions, but external side effects can only be deduplicated when the destination integration honors the idempotency key.
- Free Cloudflare and model-provider tiers have usage limits and can change. Event-X aims for zero mandatory cost for development and small deployments, not unlimited free production usage.

See docs/dashboard.md, docs/api.md, and docs/event-x-v2-roadmap.md.

## Security principles

- Enforce tenant scope on every workspace-owned resource.
- Validate plugin inputs and outputs at the action boundary.
- Keep secrets out of source control, browser storage, logs, and workflow definitions.
- Require explicit authorization for sensitive actions.
- Use isolated preview deployments and automated checks before production changes.

Report security issues privately to the repository maintainers rather than opening a public issue with exploit details.

## Deployment safety

GitHub Actions validates code, types, tests, migrations, and Worker builds. Feature branches and preview deployments must not change production. Production deployment remains manually authorized and restricted by the existing deployment workflow. See DEPLOYMENT.md.

## License

MIT. See LICENSE.
