# Contributing to OpenPilot AI

Thank you for helping improve OpenPilot AI.

## Project direction

The current user-facing milestone is **Event-X**, a Telegram event-reminder bot. Users create, list, edit, complete, and cancel reminders in Telegram. Reminder times are interpreted as India Standard Time (IST). The wider automation engine remains part of the repository, but contributions should not imply that unfinished dashboard or plugin workflows are production-ready.

## Before changing code

1. Check the open issues and recent commits to avoid duplicate work.
2. Keep changes focused and explain the user-visible problem they solve.
3. Add or update tests for behavior changes and bug fixes.
4. Preserve the existing Cloudflare-first, low-cost deployment approach.
5. Do not change production resources, credentials, or deployment settings as part of a code-only contribution.

## Development requirements

- Node.js 22.5 or newer
- pnpm 10.12.1 (the repository's pinned package-manager version)

Install dependencies:

```bash
pnpm install --frozen-lockfile
```

Run the same checks used by CI before submitting:

```bash
pnpm lint
pnpm check-dashboard
pnpm test-dashboard
pnpm check-types
pnpm test
pnpm validate:migrations
pnpm build
```

## Event-X contribution notes

- Keep Telegram commands documented in `docs/event-x-telegram.md`.
- Keep date/time parsing deterministic and explicit about the IST timezone.
- Add regression tests for date boundaries, invalid input, and Telegram command behavior.
- Scope reminder reads and updates to the originating Telegram chat.
- Make reminder delivery safe to retry; avoid duplicate sends when changing claim or delivery logic.
- Do not log bot tokens, webhook secrets, private chat content, or other credentials.

## Pull request expectations

A useful contribution includes:

- A clear description of the bug or improvement.
- The reason the change is needed.
- Tests added or updated.
- CI results, including any checks that could not be run.
- Notes about database migrations or configuration changes, if applicable.

Small, reviewable changes are preferred over many cosmetic commits. Never create empty commits or artificial activity to inflate contribution counts; build a meaningful, verifiable project history instead.
