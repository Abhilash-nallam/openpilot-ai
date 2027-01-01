# Event-X Telegram guide

Event-X lets you create personal event reminders in Telegram. Add an event name and a date/time; Event-X stores it in Cloudflare D1 and sends a Telegram message when it is due.

All dates and times currently use **India Standard Time (IST, UTC+05:30)**.

## Start

1. Open your Event-X Telegram bot.
2. Send `/start` or `/help`.
3. Send `/remind`.
4. Reply with the event name.
5. Reply with the date and time.

Example conversation:

```text
You: /remind
Event-X: What event should I remind you about?
You: Submit assignment
Event-X: When should I remind you?
You: 05-01-2027 4:30 PM
Event-X: Reminder scheduled!
```

You can also write a request in normal language. Event-X recognises common event/reminder phrases, relative dates, weekdays, and 12-hour or 24-hour times. For example:

```text
Create a event examination at today 9pm
Remind me to submit assignment tomorrow at 10am
Schedule project review next Friday at 3:30pm
```

Event-X extracts the event title and schedule, stores the reminder, and confirms the interpreted date/time in IST. If the date or time is missing, it asks you for the missing detail rather than guessing. Messages that are ambiguous or invalid are not saved.

You can also create an event in one message:

```text
/remind Submit assignment | 2027-01-05 16:30
```

## Commands

| Command                                     | What it does                                    |
| ------------------------------------------- | ----------------------------------------------- |
| `/start` or `/help`                         | Show help and examples                          |
| `/remind`                                   | Start the guided reminder flow                  |
| `/remind Title                              | YYYY-MM-DD HH:mm`                               | Create a reminder directly |
| `/events`                                   | List up to 20 upcoming reminders                |
| `/edit ID \| New title \| YYYY-MM-DD HH:mm` | Change the title and reschedule an active event |
| `/done ID`                                  | Mark an event complete                          |
| `/cancel ID`                                | Cancel an event                                 |
| `/cancel`                                   | Cancel the current reminder-creation flow       |

Each event has an ID shown when it is created and in `/events`. To edit an active event, use `/edit EVENT_ID | New title | 2027-01-06 11:00`.

## Supported date/time formats

- `2027-01-05 16:30` (24-hour, year-month-day)
- `05-01-2027 4:30 PM` (12-hour, day-month-year)
- `05/01/2027 4:30 PM` (slash-separated day-month-year)

The time must be in the future. Invalid calendar dates and times are rejected.

## How delivery works

- Event records are stored in the `event_x_events` D1 table.
- A Cloudflare Cron Trigger runs every minute and checks for due reminders.
- The Worker sends due reminders using the Telegram Bot API.
- A reminder is marked as sent after Telegram confirms delivery.
- If delivery fails, the reminder is returned to the scheduled state for a later retry.

The Telegram webhook needs the D1 binding, bot token, and webhook secret. Event reminders do not depend on the separate workflow Queue.

## Current scope

This release supports one-time reminders, listing, editing/rescheduling, completion, cancellation, and the guided Telegram creation flow. Recurring reminders, custom per-user time zones, and dashboard event management are planned follow-up features.
