import { describe, expect, it } from "vitest";
import { parseIstDateTime } from "../src/event-reminders";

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
    "2027-02-29 10:00",
    "2027-13-01 10:00",
    "2027-01-05 24:00",
    "05-01-2027 13:00 PM",
    "not a date",
  ])("rejects invalid date/time: %s", (value) => {
    expect(parseIstDateTime(value)).toBeNull();
  });
});
