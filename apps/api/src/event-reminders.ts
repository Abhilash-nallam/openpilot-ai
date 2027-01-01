import { parseNaturalLanguageEvent } from "./natural-language";

interface EventReminderEnvironment {
  readonly DB?: D1Database;
  readonly TELEGRAM_BOT_TOKEN?: string;
}

interface EventReminderRow {
  id: string;
  chat_id: string;
  title: string;
  scheduled_at: string;
}

interface EventDraftRow {
  step: "title" | "datetime";
  title: string | null;
}

const eventHelp = [
  "📅 Event-X — Telegram event reminders",
  "",
  "Create a reminder:",
  "/remind",
  "Then send the event name and date/time when asked.",
  "",
  "Or just write naturally:",
  "Create an event examination today at 9pm",
  "Remind me to submit assignment tomorrow at 10am",
  "",
  "You can also use the exact command format:",
  "/remind Project meeting | 2027-01-05 10:00",
  "",
  "Commands:",
  "/events — list upcoming reminders",
  "/edit ID | New title | YYYY-MM-DD HH:mm — edit an event",
  "/done ID — mark an event complete",
  "/cancel ID — cancel a reminder",
  "/cancel — stop creating a reminder",
  "/help — show this help",
  "",
  "All times use India Standard Time (IST).",
  "Accepted date formats: 2027-01-05 10:00 or 05-01-2027 10:00 AM.",
].join("\n");

async function sendEventTelegramMessage(
  token: string,
  chatId: string,
  text: string,
): Promise<void> {
  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    },
  );
  if (!response.ok) throw new Error("Event-X Telegram delivery failed.");
  const result: unknown = await response.json();
  if (
    !result ||
    typeof result !== "object" ||
    (result as { ok?: unknown }).ok !== true
  ) {
    throw new Error("Telegram rejected the Event-X message.");
  }
}

/** Parse a local India date/time and return its UTC ISO timestamp. */
export function parseIstDateTime(value: string): string | null {
  const input = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})$/.exec(input);
  const local =
    /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(
      input,
    );
  if (!iso && !local) return null;

  const year = Number(iso?.[1] ?? local?.[3]);
  const month = Number(iso?.[2] ?? local?.[2]);
  const day = Number(iso?.[3] ?? local?.[1]);
  let hour = Number(iso?.[4] ?? local?.[4]);
  const minute = Number(iso?.[5] ?? local?.[5]);
  const meridiem = local?.[6]?.toUpperCase();

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === "PM" ? 12 : 0);
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  return new Date(
    Date.UTC(year, month - 1, day, hour, minute) - 330 * 60_000,
  ).toISOString();
}

function formatIst(value: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

async function createEventReminder(
  env: EventReminderEnvironment,
  chatId: string,
  title: string,
  scheduledAt: string,
): Promise<string> {
  const id = crypto.randomUUID().slice(0, 8);
  await env
    .DB!.prepare(
      "INSERT INTO event_x_events (id, chat_id, title, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, 'scheduled', ?)",
    )
    .bind(id, chatId, title, scheduledAt, new Date().toISOString())
    .run();
  return id;
}

export async function handleEventReminderMessage(
  env: EventReminderEnvironment,
  chatId: string,
  message: string,
): Promise<boolean> {
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN) return false;

  const text = message.trim();
  const firstWord = text.split(/\s+/, 1)[0];
  const command = firstWord.split("@", 1)[0].toLowerCase();
  const token = env.TELEGRAM_BOT_TOKEN;

  // Commands are handled before an active draft so users can always escape it.
  if (command === "/start" || command === "/help") {
    await sendEventTelegramMessage(token, chatId, eventHelp);
    return true;
  }

  if (command === "/events") {
    const rows = await env.DB.prepare(
      "SELECT id, chat_id, title, scheduled_at FROM event_x_events WHERE chat_id = ? AND status = 'scheduled' ORDER BY scheduled_at LIMIT 20",
    )
      .bind(chatId)
      .all<EventReminderRow>();
    if (!rows.results.length) {
      await sendEventTelegramMessage(
        token,
        chatId,
        "You have no upcoming reminders. Send /remind to create one.",
      );
      return true;
    }
    const lines = rows.results.map(
      (event) =>
        `• ${event.title}\n  ${formatIst(event.scheduled_at)} IST · ID: ${event.id}`,
    );
    await sendEventTelegramMessage(
      token,
      chatId,
      `📅 Your upcoming Event-X reminders\n\n${lines.join("\n\n")}`,
    );
    return true;
  }

  if (command === "/edit") {
    const details = text
      .slice(firstWord.length)
      .split("|")
      .map((part) => part.trim());
    const [id, title, when] = details;
    const scheduledAt = parseIstDateTime(when ?? "");
    if (
      !id ||
      !/^[a-f0-9-]{4,40}$/i.test(id) ||
      !title ||
      title.length > 180 ||
      !scheduledAt ||
      scheduledAt <= new Date().toISOString()
    ) {
      await sendEventTelegramMessage(
        token,
        chatId,
        "Use this format:\n/edit EVENT_ID | New event title | YYYY-MM-DD HH:mm\n\nFind the event ID with /events. The new time must be in the future (IST).",
      );
      return true;
    }
    const result = await env.DB.prepare(
      "UPDATE event_x_events SET title = ?, scheduled_at = ?, status = 'scheduled', notified_at = NULL, updated_at = ? WHERE id = ? AND chat_id = ? AND status IN ('scheduled', 'sent')",
    )
      .bind(title, scheduledAt, new Date().toISOString(), id, chatId)
      .run();
    await sendEventTelegramMessage(
      token,
      chatId,
      result.meta.changes
        ? `✏️ Reminder updated!\n\n📌 ${title}\n🗓 ${formatIst(scheduledAt)} IST\n🆔 ${id}`
        : "I couldn't find an editable event with that ID. Check /events.",
    );
    return true;
  }

  if (command === "/done" || command === "/cancel") {
    const id = text.slice(firstWord.length).trim();
    if (command === "/cancel" && !id) {
      await env.DB.prepare("DELETE FROM event_x_drafts WHERE chat_id = ?")
        .bind(chatId)
        .run();
      await sendEventTelegramMessage(
        token,
        chatId,
        "Reminder creation cancelled. Send /remind whenever you want to add an event.",
      );
      return true;
    }
    if (!/^[a-f0-9-]{4,40}$/i.test(id)) {
      await sendEventTelegramMessage(
        token,
        chatId,
        `Usage: ${command} EVENT_ID\nFind the ID with /events.`,
      );
      return true;
    }
    const status = command === "/done" ? "completed" : "cancelled";
    const result = await env.DB.prepare(
      "UPDATE event_x_events SET status = ?, updated_at = ? WHERE id = ? AND chat_id = ? AND status IN ('scheduled', 'sent')",
    )
      .bind(status, new Date().toISOString(), id, chatId)
      .run();
    await sendEventTelegramMessage(
      token,
      chatId,
      result.meta.changes
        ? status === "completed"
          ? "✅ Event marked as completed."
          : "🗑 Reminder cancelled."
        : "I couldn't find an active event with that ID. Check /events.",
    );
    return true;
  }

  if (command === "/remind") {
    const details = text.slice(firstWord.length).trim();
    if (details) {
      const separator = details.lastIndexOf("|");
      const title = (separator < 0 ? "" : details.slice(0, separator)).trim();
      const when = separator < 0 ? "" : details.slice(separator + 1).trim();
      const scheduledAt = parseIstDateTime(when);
      if (
        !title ||
        title.length > 180 ||
        !scheduledAt ||
        scheduledAt <= new Date().toISOString()
      ) {
        await sendEventTelegramMessage(
          token,
          chatId,
          "Please use this format:\n/remind Event name | YYYY-MM-DD HH:mm\n\nExample:\n/remind Project meeting | 2027-01-05 10:00\n\nThe time must be in the future (IST).",
        );
        return true;
      }
      const id = await createEventReminder(env, chatId, title, scheduledAt);
      await env.DB.prepare("DELETE FROM event_x_drafts WHERE chat_id = ?")
        .bind(chatId)
        .run();
      await sendEventTelegramMessage(
        token,
        chatId,
        `✅ Event-X reminder created!\n\n📌 ${title}\n🗓 ${formatIst(scheduledAt)} IST\n🆔 ${id}\n\nI'll message you at the scheduled time.`,
      );
      return true;
    }

    await env.DB.prepare(
      "INSERT INTO event_x_drafts (chat_id, step, title, updated_at) VALUES (?, 'title', NULL, ?) ON CONFLICT(chat_id) DO UPDATE SET step = 'title', title = NULL, updated_at = excluded.updated_at",
    )
      .bind(chatId, new Date().toISOString())
      .run();
    await sendEventTelegramMessage(
      token,
      chatId,
      "📅 What event should I remind you about?\n\nSend the event name.",
    );
    return true;
  }

  const draft = await env.DB.prepare(
    "SELECT step, title FROM event_x_drafts WHERE chat_id = ?",
  )
    .bind(chatId)
    .first<EventDraftRow>();

  if (draft) {
    if (draft.step === "title") {
      if (!text || text.length > 180 || text.startsWith("/")) {
        await sendEventTelegramMessage(
          token,
          chatId,
          "Please send a short event name (up to 180 characters), or /cancel to stop.",
        );
        return true;
      }
      await env.DB.prepare(
        "UPDATE event_x_drafts SET step = 'datetime', title = ?, updated_at = ? WHERE chat_id = ?",
      )
        .bind(text, new Date().toISOString(), chatId)
        .run();
      await sendEventTelegramMessage(
        token,
        chatId,
        "When should I remind you?\n\nSend date and time as:\nYYYY-MM-DD HH:mm\n\nExample: 2027-01-05 10:00 (IST)",
      );
      return true;
    }

    const scheduledAt = parseIstDateTime(text);
    if (!scheduledAt || scheduledAt <= new Date().toISOString()) {
      await sendEventTelegramMessage(
        token,
        chatId,
        "That date/time is invalid or in the past.\n\nUse 2027-01-05 16:37 or 05-01-2027 4:37 PM.\nTime zone: India (IST).",
      );
      return true;
    }
    const title = draft.title ?? "Untitled event";
    const id = await createEventReminder(env, chatId, title, scheduledAt);
    await env.DB.prepare("DELETE FROM event_x_drafts WHERE chat_id = ?")
      .bind(chatId)
      .run();
    await sendEventTelegramMessage(
      token,
      chatId,
      `✅ Reminder scheduled!\n\n📌 ${title}\n🗓 ${formatIst(scheduledAt)} IST\n🆔 ${id}\n\nI'll notify you on Telegram.`,
    );
    return true;
  }

  const naturalEvent = parseNaturalLanguageEvent(text);
  if (naturalEvent.kind === "parsed") {
    const id = await createEventReminder(
      env,
      chatId,
      naturalEvent.title,
      naturalEvent.scheduledAt,
    );
    await sendEventTelegramMessage(
      token,
      chatId,
      `✅ Event-X understood your message and created the reminder!\\n\\n📌 ${naturalEvent.title}\\n🗓 ${formatIst(naturalEvent.scheduledAt)} IST\\n🆔 ${id}\\n\\nI'll remind you on Telegram at the scheduled time.`,
    );
    return true;
  }
  if (naturalEvent.kind === "needs_details") {
    const prompt =
      naturalEvent.missing === "date"
        ? "I understood the event, but what date should I use? Try: today, tomorrow, or Friday."
        : naturalEvent.missing === "time"
          ? "I understood the event, but what time should I use? Try: 9pm or 21:00."
          : "I can create that reminder. Please include both a date and time, for example: Create an event Examination today at 9pm.";
    await sendEventTelegramMessage(
      token,
      chatId,
      `📝 Event detected: ${naturalEvent.title}\\n\\n${prompt}`,
    );
    return true;
  }
  if (naturalEvent.kind === "invalid_time") {
    await sendEventTelegramMessage(
      token,
      chatId,
      `I understood the event "${naturalEvent.title}", but that date/time is invalid or already past. Please send a future time in IST, such as "tomorrow at 9pm".`,
    );
    return true;
  }

  return false;
}

export async function processDueEventReminders(
  env: EventReminderEnvironment,
  limit = 50,
): Promise<number> {
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN) return 0;
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - 3 * 60_000).toISOString();
  const due = await env.DB.prepare(
    "SELECT id, chat_id, title, scheduled_at FROM event_x_events WHERE (status = 'scheduled' AND scheduled_at <= ?) OR (status = 'sending' AND updated_at <= ?) ORDER BY scheduled_at LIMIT ?",
  )
    .bind(now, staleBefore, Math.min(Math.max(Math.trunc(limit), 1), 100))
    .all<EventReminderRow>();

  let delivered = 0;
  for (const event of due.results) {
    const claimed = await env.DB.prepare(
      "UPDATE event_x_events SET status = 'sending', updated_at = ? WHERE id = ? AND ((status = 'scheduled' AND scheduled_at <= ?) OR (status = 'sending' AND updated_at <= ?))",
    )
      .bind(now, event.id, now, staleBefore)
      .run();
    if (!claimed.meta.changes) continue;

    try {
      await sendEventTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        event.chat_id,
        `🔔 Event-X Reminder\n\nIt's time for:\n📌 ${event.title}\n🗓 ${formatIst(event.scheduled_at)} IST\n\nHave a great day!`,
      );
      const notifiedAt = new Date().toISOString();
      await env.DB.prepare(
        "UPDATE event_x_events SET status = 'sent', notified_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'",
      )
        .bind(notifiedAt, notifiedAt, event.id)
        .run();
      delivered += 1;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "event_x.reminder_delivery_failed",
          reminder_id: event.id,
          error: error instanceof Error ? error.message : "unknown_error",
        }),
      );
      await env.DB.prepare(
        "UPDATE event_x_events SET status = 'scheduled', updated_at = ? WHERE id = ? AND status = 'sending'",
      )
        .bind(new Date().toISOString(), event.id)
        .run();
    }
  }
  console.info(
    JSON.stringify({
      event: "event_x.reminder_scan_complete",
      due_count: due.results.length,
      delivered_count: delivered,
    }),
  );
  return delivered;
}
