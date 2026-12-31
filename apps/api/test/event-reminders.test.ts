import { afterEach, describe, expect, it, vi } from "vitest";
import { parseIstDateTime } from "../src/event-reminders";
import { handleTelegramUpdate } from "../src/triggers";

describe("Event-X IST date parsing", () => {
  it("converts ISO-style local time to UTC", () => {
    expect(parseIstDateTime("2027-01-05 10:00")).toBe(
      "2027-01-05T04:30:00.000Z",
    );
  });

  it("accepts day-first dates with AM/PM", () => {
    expect(parseIstDateTime("05-01-2027 4:37 PM")).toBe(
      "2027-01-05T11:07:00.000Z",
    );
  });

  it("accepts slash-separated day-first dates", () => {
    expect(parseIstDateTime("05/01/2027 09:15 AM")).toBe(
      "2027-01-05T03:45:00.000Z",
    );
  });

  it.each([
    ["05-01-2027 12:00 AM", "2027-01-04T18:30:00.000Z"],
    ["05-01-2027 12:00 PM", "2027-01-05T06:30:00.000Z"],
    [" 2027-01-05 00:00 ", "2027-01-04T18:30:00.000Z"],
  ])(
    "handles midnight/noon and surrounding whitespace: %s",
    (value, expected) => {
      expect(parseIstDateTime(value)).toBe(expected);
    },
  );

  it.each([
    "2027-02-29 10:00",
    "2027-13-01 10:00",
    "2027-01-05 24:00",
    "05-01-2027 13:00 PM",
    "not a date",
  ])("rejects invalid date/time: %s", (value) => {
    expect(parseIstDateTime(value)).toBeNull();
  });
});

describe("Event-X Telegram webhook", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("handles Event-X commands without requiring the workflow Queue", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleTelegramUpdate(
      {
        DB: {} as D1Database,
        TELEGRAM_BOT_TOKEN: "test-token",
        TELEGRAM_WEBHOOK_SECRET: "test-secret",
      },
      new Request("https://example.test/events/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "test-secret",
        },
        body: JSON.stringify({
          update_id: 123,
          message: {
            text: "/start",
            chat: { id: 456 },
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      eventX: true,
      updateId: 123,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
