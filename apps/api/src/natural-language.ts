export type NaturalEventParseResult =
  | { kind: "not_event" }
  | {
      kind: "needs_details";
      title: string;
      missing: "date" | "time" | "date_and_time";
    }
  | { kind: "invalid_time"; title: string }
  | { kind: "parsed"; title: string; scheduledAt: string };

const intentPattern =
  /^(?:(?:please\s+)?(?:create|add|schedule|set\s+up|make)\s+(?:a\s+|an\s+)?(?:new\s+)?(?:event|reminder|task)\b|(?:please\s+)?remind\s+me\s+(?:to\s+)?|(?:please\s+)?(?:i\s+need\s+to\s+)?remember\s+to\s+)/i;

function istDateParts(now: Date): {
  year: number;
  month: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day") };
}

function addDays(
  date: { year: number; month: number; day: number },
  days: number,
) {
  const result = new Date(
    Date.UTC(date.year, date.month - 1, date.day + days),
  );
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
}

function dateString(date: {
  year: number;
  month: number;
  day: number;
}): string {
  return [
    String(date.year).padStart(4, "0"),
    String(date.month).padStart(2, "0"),
    String(date.day).padStart(2, "0"),
  ].join("-");
}

/**
 * Understands common, explicit reminder requests without calling an external AI.
 * Relative dates are interpreted in India Standard Time.
 */
export function parseNaturalLanguageEvent(
  message: string,
  now = new Date(),
): NaturalEventParseResult {
  const input = message.trim().replace(/\s+/g, " ");
  const intent = intentPattern.exec(input);
  if (!intent) return { kind: "not_event" };

  let remainder = input.slice(intent[0].length).trim();
  remainder = remainder.replace(
    /^(?:that\s+)?(?:i\s+)?(?:have\s+)?to\s+/i,
    "",
  );

  const timePattern =
    /\b(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\bat\s+(\d{1,2}):(\d{2})\b/i;
  const timeMatch = timePattern.exec(remainder);
  const hasTime = Boolean(timeMatch);
  let hour = 0;
  let minute = 0;

  if (timeMatch) {
    hour = Number(timeMatch[1] ?? timeMatch[4]);
    minute = Number(timeMatch[2] ?? timeMatch[5] ?? 0);
    const meridiem = timeMatch[3]?.toLowerCase();

    if (meridiem) {
      if (hour < 1 || hour > 12 || minute > 59) {
        return { kind: "invalid_time", title: remainder };
      }
      hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
    } else if (hour > 23 || minute > 59) {
      return { kind: "invalid_time", title: remainder };
    }
  }

  const baseDate = istDateParts(now);
  let targetDate: { year: number; month: number; day: number } | null = null;

  const relative = /\b(day after tomorrow|tomorrow|today|tonight)\b/i.exec(
    remainder,
  );
  if (relative) {
    const offset = /day after tomorrow/i.test(relative[0])
      ? 2
      : /tomorrow/i.test(relative[0])
        ? 1
        : 0;
    targetDate = addDays(baseDate, offset);
  } else {
    const explicit =
      /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\b/.exec(remainder);
    if (explicit) {
      if (/^\d{4}-/.test(explicit[0])) {
        const [year, month, day] = explicit[0].split("-").map(Number);
        targetDate = { year, month, day };
      } else {
        const [day, month, year] = explicit[0].split(/[/-]/).map(Number);
        targetDate = { year, month, day };
      }
    } else {
      const weekdayNames = [
        "sunday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
      ];
      const weekday =
        /\b(?:next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(
          remainder,
        );
      if (weekday) {
        const todayUtc = new Date(
          Date.UTC(baseDate.year, baseDate.month - 1, baseDate.day),
        );
        const todayWeekday = todayUtc.getUTCDay();
        const desired = weekdayNames.indexOf(weekday[1].toLowerCase());
        let offset = (desired - todayWeekday + 7) % 7;
        if (offset === 0 || /^next\s+/i.test(weekday[0])) offset += 7;
        targetDate = addDays(baseDate, offset);
      }
    }
  }

  const title = remainder
    .replace(timePattern, " ")
    .replace(
      /\b(?:next\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi,
      " ",
    )
    .replace(/\b(?:day after tomorrow|tomorrow|today|tonight)\b/gi, " ")
    .replace(
      /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{4}\b/g,
      " ",
    )
    .replace(/\b(?:at|on)\b/gi, " ")
    .replace(/[.,!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!title || title.length > 180) {
    return {
      kind: "needs_details",
      title: title.slice(0, 180),
      missing: "date_and_time",
    };
  }
  if (!targetDate && !hasTime) {
    return { kind: "needs_details", title, missing: "date_and_time" };
  }
  if (!targetDate) return { kind: "needs_details", title, missing: "date" };
  if (!hasTime) return { kind: "needs_details", title, missing: "time" };

  const localDateTime = [
    dateString(targetDate),
    String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0"),
  ].join(" ");
  const [datePart, timePart] = localDateTime.split(" ");
  const [year, month, day] = datePart.split("-").map(Number);
  const [localHour, localMinute] = timePart.split(":").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));

  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return { kind: "invalid_time", title };
  }

  const scheduledAt = new Date(
    Date.UTC(year, month - 1, day, localHour, localMinute) - 330 * 60_000,
  ).toISOString();

  if (scheduledAt <= now.toISOString()) {
    return { kind: "invalid_time", title };
  }
  return { kind: "parsed", title, scheduledAt };
}
