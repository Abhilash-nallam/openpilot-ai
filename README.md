# Event-X

<p align="center">
  <img
    width="220"
    height="220"
    alt="Event-X calendar icon"
    src="https://github.com/user-attachments/assets/7c427939-aa1c-4212-96e8-f3f358ed7b1c"
  />
</p>

<h3 align="center">Add an event. Get reminded on Telegram.</h3>

<p align="center">
  A simple event reminder bot that helps you remember meetings, deadlines, tasks, and important dates.
</p>

<p align="center">
  <a href="docs/event-x-telegram.md">Telegram guide</a> ·
  <a href="DEPLOYMENT.md">Deployment</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## What is Event-X?

**Event-X is a Telegram-based event reminder bot.** Save an event with its title, date, and time. Event-X keeps track of it and sends you a Telegram message when the event is due.

The goal is straightforward: **you schedule it once; Event-X reminds you on time.**

## Get started in Telegram

1. Open [@EventX_Planner_Bot](https://t.me/EventX_Planner_Bot).
2. Send `/start`.
3. Send `/remind` and follow the prompts.
4. Enter your event title and date/time.
5. Event-X confirms the reminder and sends a Telegram notification when it is due.

You can also create an event in one message:

```text
/remind Project meeting | 2027-01-05 10:00
```

### Commands

| Command                                       | What it does                         |
| --------------------------------------------- | ------------------------------------ |
| `/start`                                      | Start Event-X                        |
| `/help`                                       | Show available commands              |
| `/remind`                                     | Create a reminder                    |
| `/events`                                     | View your upcoming reminders         |
| `/edit ID \\| New title \\| YYYY-MM-DD HH:mm` | Update an event and its schedule     |
| `/done ID`                                    | Mark an event as completed           |
| `/cancel ID`                                  | Cancel a saved reminder              |
| `/cancel`                                     | Stop the current reminder-creation flow |

**Date and time:** The current reminder flow uses India Standard Time (IST, UTC+05:30). Supported examples and command details are in the [Event-X Telegram guide](docs/event-x-telegram.md).

## How reminders are delivered

1. You create an event through Telegram.
2. Event-X stores the event in Cloudflare D1.
3. A Cloudflare Cron Trigger checks for due events every minute.
4. Event-X sends the reminder through the Telegram Bot API and tracks delivery state.

The reminder delivery path uses D1 and Telegram directly; it does not depend on the separate workflow Queue. Delivery recovery and retry handling are part of the backend foundation.

## Project status

The current focus is a dependable reminder experience:

- Telegram event creation and guided date/time entry.
- Create reminders with a single command.
- List, edit, complete, and cancel events.
- Scheduled Telegram reminder delivery.
- IST date/time parsing and validation.
- Delivery-state tracking and recovery handling.

Planned improvements include recurring reminders, configurable timezones, stronger delivery observability, and dashboard-based event management. These are roadmap items and are not presented as completed features.

## Technology

- **Runtime:** Cloudflare Workers
- **Database:** Cloudflare D1
- **Scheduling:** Cloudflare Cron Triggers
- **Notifications:** Telegram Bot API
- **Language/tooling:** TypeScript, Node.js, pnpm

This repository also contains the underlying OpenPilot AI foundation: authentication and workspaces, API keys, an AI planning package, a native plugin SDK, and a workflow/automation engine with Queue and outbox processing. These components support the broader codebase; **the primary Event-X product experience is event reminders in Telegram**, not a general-purpose AI chat bot.

The authenticated web dashboard currently supports account and workspace features plus sequential workflow creation and run management. Event reminders are managed through Telegram; dashboard event management is planned. Some provider, plugin, analytics, and profile-management capabilities are not implemented, and the API's plugin registry is currently empty. See the [dashboard guide](docs/dashboard.md) and [API guide](docs/api.md) for current scope.

## Development and validation

### Requirements

- Node.js 22 or newer
- pnpm 10.12.1

### Local checks

Install dependencies and run the repository's validation scripts:

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The exact available scripts are defined in the root `package.json`. GitHub Actions also validates formatting, types, tests, migrations, builds, dependency security, and code scanning.

`GET /health` checks Worker liveness. `GET /ready` additionally checks the D1 binding and reports not-ready when the database is unavailable.

## Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) for environment setup and deployment instructions. GitHub Actions validation and preview deployment are separate from production deployment. Production deployment and migrations must only be run through the repository's authorized, protected deployment process.

## Contributing

Bug fixes, tests, documentation improvements, and reliability work are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a contribution. Please keep changes focused on the Event-X reminder experience and avoid claiming features that are not implemented.

## License

MIT. See [LICENSE](LICENSE).
