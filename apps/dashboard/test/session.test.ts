import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => {
  vi.unstubAllGlobals();
});

it(
  "signals the application when an authenticated request has an expired session",
  async () => {
    const browserEvents = new EventTarget();
    const expired = vi.fn();
    browserEvents.addEventListener("openpilot:session-expired", expired);
    vi.stubGlobal("window", browserEvents);
    vi.stubGlobal("document", { cookie: "" });
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );

    await expect(api("/workflows")).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    expect(expired).toHaveBeenCalledOnce();
  },
);
