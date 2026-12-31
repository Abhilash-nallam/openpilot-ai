# Event-X v2 Upgrade Roadmap

## Product goal

Evolve Event-X into a reliable, open-source AI automation platform. Event reminders remain a first-party use case, while the platform supports reusable workflows and integrations.

## Milestone 1 — Product identity and baseline

- [x] Establish Event-X as the product identity in the README and dashboard shell.
- [x] Document the current architecture and real capability boundaries.
- [x] Create an isolated upgrade branch.
- [ ] Run the existing checks against the upgraded branch.

## Milestone 2 — Plugin and integration platform

- [ ] Publish a stable plugin manifest and action metadata contract.
- [ ] Add a discoverable integration catalog backed by the real server registry.
- [ ] Add secure per-workspace connection configuration; never return secret material to the browser.
- [ ] Add connection test and revoke/rotate flows.
- [ ] Add contract tests for permissions, schema validation, tenant isolation, and idempotency.

## Milestone 3 — Workflow studio

- [ ] Add a visual workflow graph with explicit start, action, condition, and approval nodes.
- [ ] Validate graph shape, cycles, unreachable nodes, action inputs, and permissions before save.
- [ ] Add templates and duplicate/version workflows without breaking existing definitions.
- [ ] Preserve compatibility with the current sequential workflow schema during migration.

## Milestone 4 — AI planning and governance

- [ ] Add a provider-neutral planner interface with deterministic fallback.
- [ ] Add tenant-safe provider configuration and encrypted secret storage.
- [ ] Validate every generated action against the plugin registry and permission policy.
- [ ] Require user confirmation before a generated plan is saved or executed.
- [ ] Persist usage metadata and enforce configurable budgets and rate limits.

## Milestone 5 — Observability and reliability

- [ ] Add structured run timelines, step-level logs, and redacted input/output inspection.
- [ ] Add retry controls with explicit idempotency warnings.
- [ ] Add dead-letter visibility and safe replay controls.
- [ ] Add health/readiness and queue-lag monitoring.
- [ ] Add end-to-end tests for failure recovery, duplicate delivery, and tenant isolation.

## Milestone 6 — Release readiness

- [ ] Complete accessibility, responsive, and performance reviews.
- [ ] Add threat-model review and dependency/security checks.
- [ ] Verify preview deployments and migrations in an isolated environment.
- [ ] Prepare a release checklist and rollback procedure.
- [ ] Deploy only through the existing manually authorized production workflow.

## Non-negotiable constraints

- Keep production branches and current production resources untouched during development.
- Use GitHub Actions and Cloudflare preview resources for validation.
- Avoid paid services as mandatory dependencies; clearly document free-tier limits.
- Never claim an integration or AI feature works until its tests and real end-to-end path pass.
- Preserve existing Event-X Telegram reminder behavior while the platform evolves.
