# Event-X

Event-X is a simple event scheduler and reminder bot delivered through Telegram.

## User commands

| Command | What it does |
| --- | --- |
| `/start` or `/help` | Show Event-X help |
| `/remind` | Start the guided reminder flow |
| `/remind Event name | YYYY-MM-DD HH:mm` | Create a reminder in one message |
| `/events` | List the next 20 scheduled reminders |
| `/done EVENT_ID` | Mark an event complete |
| `/cancel EVENT_ID` | Cancel an event |

For the guided flow, send `/remind`, then send the event title, then the date and time in `YYYY-MM-DD HH:mm` format. Times are interpreted as India Standard Time (Asia/Kolkata). The requested time must be in the future.

## Runtime

- Telegram webhook receives user messages.
- Cloudflare D1 stores event reminders and in-progress reminder prompts.
- The Worker Cron Trigger runs every minute and finds due reminders.
- The Worker sends the reminder through the Telegram Bot API.
- The AI model is not called for reminder creation or delivery.

The reminder tables are created by migration `0007_event_x_reminders.sql`.

## Preview deployment

The feature is developed on `feature/core-foundation`. The Preview GitHub Actions workflow applies migrations to the preview D1 database and deploys the isolated preview Worker. Production remains untouched.
