import { describe, expect, it } from "vitest";
import { parseNaturalLanguageEvent } from "../src/natural-language";

const now = new Date("2027-01-01T10:00:00.000Z"); // 3:30 PM IST

describe("Event-X natural-language event parser", () => {
  it("understands a simple create-event sentence with today and 9pm", () => {
    expect(
      parseNaturalLanguageEvent(
        "create a event examination at today 9pm",
        now,
      ),
    ).toEqual({
      kind: "parsed",
      title: "examination",
      scheduledAt: "2027-01-01T15:30:00.000Z",
    });
  });

  it("understands tomorrow with a 12-hour time", () => {
    expect(
      parseNaturalLanguageEvent(
        "Create an event submit assignment tomorrow at 9am",
        now,
      ),
    ).toEqual({
      kind: "parsed",
      title: "submit assignment",
      scheduledAt: "2027-01-02T03:30:00.000Z",
    });
  });

  it("understands a reminder request with a 24-hour time", () => {
    expect(
      parseNaturalLanguageEvent(
        "Remind me to attend lab today at 18:45",
        now,
      ),
    ).toEqual({
      kind: "parsed",
      title: "attend lab",
      scheduledAt: "2027-01-01T13:15:00.000Z",
    });
  });

  it("asks for a missing time instead of guessing", () => {
    expect(
      parseNaturalLanguageEvent(
        "Create an event project review tomorrow",
        now,
      ),
    ).toEqual({
      kind: "needs_details",
      title: "project review",
      missing: "time",
    });
  });

  it("asks for a missing date instead of guessing", () => {
    expect(
      parseNaturalLanguageEvent(
        "Remind me to call the college at 7pm",
        now,
      ),
    ).toEqual({
      kind: "needs_details",
      title: "call the college",
      missing: "date",
    });
  });

  it("rejects a time that has already passed today", () => {
    expect(
      parseNaturalLanguageEvent(
        "Create event morning walk today at 9am",
        now,
      ),
    ).toEqual({
      kind: "invalid_time",
      title: "morning walk",
    });
  });

  it("does not treat ordinary conversation as an event request", () => {
    expect(
      parseNaturalLanguageEvent(
        "I have an examination today at 9pm",
        now,
      ),
    ).toEqual({
      kind: "not_event",
    });
  });
});
