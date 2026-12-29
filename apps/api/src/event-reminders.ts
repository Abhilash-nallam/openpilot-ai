// prettier-ignore
interface EventReminderEnvironment {
  readonly DB?: D1Database;
  readonly TELEGRAM_BOT_TOKEN?: string;
}

// prettier-ignore
interface EventReminderRow {
  id: string;
  chat_id: string;
  title: string;
  scheduled_at: string;
}

// prettier-ignore
const eventHelp =
  "📅 Event-X\n\n" +
  "Create a reminder with /remind, then follow the prompts.\n" +
  "You can also send:\n/remind Event name | YYYY-MM-DD HH:mm\n\n" +
  "/events — view upcoming reminders\n" +
  "/done ID — mark an event complete\n" +
  "/cancel ID — cancel a reminder\n" +
  "/help — show this help\n\n" +
  "Times use India Standard Time (IST).\\n\\n" +
  "Examples: 2026-12-30 09:00 or 2026-12-30 16:37.\\n" +
  "You can also use: 30-12-2026 4:37 PM.";

// prettier-ignore
async function sendEventTelegramMessage(
  token: string,
  chatId: string,
  text: string,
): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!response.ok) throw new Error("Event-X Telegram delivery failed.");
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) {
    throw new Error("Telegram rejected the Event-X message.");
  }
}

// prettier-ignore
function parseIstDateTime(value: string): string | null {
  const input = value.trim();
  const iso = /^(\\d{4})-(\\d{2})-(\\d{2})\\s+(\\d{1,2}):(\\d{2})$/.exec(input);
  const local = /^(\\d{1,2})[-/](\\d{1,2})[-/](\\d{4})\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)?$/i.exec(input);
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
    hour > 23 ||
    minute > 59
  ) return null;
  return new Date(
    Date.UTC(year, month - 1, day, hour, minute) - 330 * 60_000,
  ).toISOString();
}

// prettier-ignore
function formatIst(value: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

// prettier-ignore
export async function handleEventReminderMessage(
  env: EventReminderEnvironment,
  chatId: string,
  message: string,
): Promise<boolean> {
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN) return false;
  const text = message.trim();
  const command = text.split(/\s+/, 1)[0].toLowerCase();

  if (command === "/start" || command === "/help") {
    await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, eventHelp);
    return true;
  }

  if (command === "/remind") {
    const details = text.slice(command.length).trim();
    if (details) {
      const separator = details.lastIndexOf("|");
      const title = (separator < 0 ? "" : details.slice(0, separator)).trim();
      const when = separator < 0 ? "" : details.slice(separator + 1).trim();
      const scheduledAt = parseIstDateTime(when);
      if (!title || title.length > 180 || !scheduledAt || scheduledAt <= new Date().toISOString()) {
        await sendEventTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          "Please use this format:\n/remind Event name | YYYY-MM-DD HH:mm\n\nExample:\n/remind Project meeting | 2026-12-30 09:00\n\nThe time must be in the future (IST).",
        );
        return true;
      }
      const id = crypto.randomUUID().slice(0, 8);
      await env.DB.prepare(
        "INSERT INTO event_x_events (id, chat_id, title, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, 'scheduled', ?)",
      ).bind(id, chatId, title, scheduledAt, new Date().toISOString()).run();
      await sendEventTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `✅ Event-X reminder created!\n\n📌 ${title}\n🗓 ${formatIst(scheduledAt)} IST\n🆔 ${id}\n\nI'll message you at the scheduled time.`,
      );
      return true;
    }
    await env.DB.prepare(
      "INSERT INTO event_x_drafts (chat_id, step, title, updated_at) VALUES (?, 'title', NULL, ?) ON CONFLICT(chat_id) DO UPDATE SET step = 'title', title = NULL, updated_at = excluded.updated_at",
    ).bind(chatId, new Date().toISOString()).run();
    await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "📅 What event should I remind you about?\n\nSend the event name.");
    return true;
  }

  const draft = await env.DB.prepare(
    "SELECT step, title FROM event_x_drafts WHERE chat_id = ?",
  ).bind(chatId).first<{ step: "title" | "datetime"; title: string | null }>();

  if (draft) {
    if (draft.step === "title") {
      if (!text || text.length > 180 || text.startsWith("/")) {
        await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Please send a short event name (up to 180 characters).");
        return true;
      }
      await env.DB.prepare(
        "UPDATE event_x_drafts SET step = 'datetime', title = ?, updated_at = ? WHERE chat_id = ?",
      ).bind(text, new Date().toISOString(), chatId).run();
      await sendEventTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "When should I remind you?\n\nSend date and time as:\nYYYY-MM-DD HH:mm\n\nExample: 2026-12-30 09:00 (IST)",
      );
      return true;
    }
    const scheduledAt = parseIstDateTime(text);
    if (!scheduledAt || scheduledAt <= new Date().toISOString()) {
      await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "That date/time is invalid or in the past.\\n\\nUse 2026-12-30 16:37 or 30-12-2026 4:37 PM.\\nTime zone: India (IST).");
      return true;
    }
    const id = crypto.randomUUID().slice(0, 8);
    await env.DB.prepare(
      "INSERT INTO event_x_events (id, chat_id, title, scheduled_at, status, created_at) VALUES (?, ?, ?, ?, 'scheduled', ?)",
    ).bind(id, chatId, draft.title, scheduledAt, new Date().toISOString()).run();
    await env.DB.prepare("DELETE FROM event_x_drafts WHERE chat_id = ?").bind(chatId).run();
    await sendEventTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `✅ Reminder scheduled!\n\n📌 ${draft.title}\n🗓 ${formatIst(scheduledAt)} IST\n🆔 ${id}\n\nI'll notify you on Telegram.`,
    );
    return true;
  }

  if (command === "/events") {
    const rows = await env.DB.prepare(
      "SELECT id, title, scheduled_at FROM event_x_events WHERE chat_id = ? AND status = 'scheduled' ORDER BY scheduled_at LIMIT 20",
    ).bind(chatId).all<EventReminderRow>();
    if (!rows.results.length) {
      await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "You have no upcoming reminders. Send /remind to create one.");
      return true;
    }
    const lines = rows.results.map((event) => `• ${event.title}\n  ${formatIst(event.scheduled_at)} IST · ID: ${event.id}`);
    await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `📅 Your upcoming Event-X reminders\n\n${lines.join("\n\n")}`);
    return true;
  }

  if (command === "/done" || command === "/cancel") {
    const id = text.slice(command.length).trim();
    if (!/^[a-f0-9-]{4,40}$/i.test(id)) {
      await sendEventTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Usage: ${command} EVENT_ID\nFind the ID with /events.`);
      return true;
    }
    const status = command === "/done" ? "completed" : "cancelled";
    const result = await env.DB.prepare(
      "UPDATE event_x_events SET status = ?, updated_at = ? WHERE id = ? AND chat_id = ? AND status IN ('scheduled', 'sent')",
    ).bind(status, new Date().toISOString(), id, chatId).run();
    await sendEventTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      result.meta.changes
        ? (status === "completed" ? "✅ Event marked as completed." : "🗑 Reminder cancelled.")
        : "I couldn't find an active event with that ID. Check /events.",
    );
    return true;
  }

  return false;
}

// prettier-ignore
export async function processDueEventReminders(
  env: EventReminderEnvironment,
  limit = 50,
): Promise<number> {
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN) return 0;
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - 3 * 60_000).toISOString();
  const due = await env.DB.prepare(
    "SELECT id, chat_id, title, scheduled_at FROM event_x_events WHERE (status = 'scheduled' AND scheduled_at <= ?) OR (status = 'sending' AND updated_at <= ?) ORDER BY scheduled_at LIMIT ?",
  ).bind(now, staleBefore, Math.min(Math.max(Math.trunc(limit), 1), 100)).all<EventReminderRow>();
  console.info(
    JSON.stringify({
      event: "event_x.reminder_scan",
      due_count: due.results.length,
      checked_at: now,
    }),
  );
  let delivered = 0;
  for (const event of due.results) {
    const claimed = await env.DB.prepare(
      "UPDATE event_x_events SET status = 'sending', updated_at = ? WHERE id = ? AND ((status = 'scheduled' AND scheduled_at <= ?) OR (status = 'sending' AND updated_at <= ?))",
    ).bind(now, event.id, now, staleBefore).run();
    if (!claimed.meta.changes) continue;
    try {
      await sendEventTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        event.chat_id,
        `🔔 Event-X Reminder\n\nIt's time for:\n📌 ${event.title}\n🗓 ${formatIst(event.scheduled_at)} IST\n\nHave a great day!`,
      );
      await env.DB.prepare(
        "UPDATE event_x_events SET status = 'sent', notified_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'",
      ).bind(new Date().toISOString(), new Date().toISOString(), event.id).run();
      delivered += 1;
    } catch (error) {
      console.error(JSON.stringify({ event: "event_x.reminder_delivery_failed", reminder_id: event.id, error: error instanceof Error ? error.message : "unknown_error" }));
      await env.DB.prepare(
        "UPDATE event_x_events SET status = 'scheduled', updated_at = ? WHERE id = ? AND status = 'sending'",
      ).bind(new Date().toISOString(), event.id).run();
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
