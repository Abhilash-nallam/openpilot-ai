import { describe, expect, it, vi } from "vitest";
import app from "../src/index";

describe("health endpoints", () => {
  it("returns liveness without requiring database configuration", async () => {
    const response = await app.request("/health");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "openpilot-api",
    });
  });

  it("returns not-ready when the database binding is missing", async () => {
    const response = await app.request("/ready", {}, {});

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "not_ready",
      reason: "database_unavailable",
    });
  });

  it("reports ready only after the database query succeeds", async () => {
    const first = vi.fn().mockResolvedValue({ value: 1 });
    const prepare = vi.fn().mockReturnValue({ first });
    const response = await app.request(
      "/ready",
      {},
      { DB: { prepare } as unknown as D1Database },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ready" });
    expect(prepare).toHaveBeenCalledWith("SELECT 1");
    expect(first).toHaveBeenCalledOnce();
  });

  it("does not report ready when the database query fails", async () => {
    const first = vi.fn().mockRejectedValue(new Error("database down"));
    const prepare = vi.fn().mockReturnValue({ first });
    const response = await app.request(
      "/ready",
      {},
      { DB: { prepare } as unknown as D1Database },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "not_ready",
      reason: "database_unavailable",
    });
  });
});
