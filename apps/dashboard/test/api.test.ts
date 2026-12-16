import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/api";

describe("dashboard API client", () => {
  let requestInit: RequestInit | undefined;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the session cookie, tenant header, and CSRF cookie for writes", async () => {
    vi.stubGlobal("document", { cookie: "openpilot_csrf=csrf%2Ftoken" });
    vi.stubGlobal(
      "fetch",
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestInit = init;
        return Response.json({ ok: true });
      },
    );

    await api("/workflows", {
      method: "POST",
      tenantId: "tenant-1",
      body: { name: "review" },
    });

    const headers = new Headers(requestInit?.headers);
    expect(requestInit?.credentials).toBe("same-origin");
    expect(headers.get("X-Tenant-ID")).toBe("tenant-1");
    expect(headers.get("X-CSRF-Token")).toBe("csrf/token");
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("does not require a CSRF cookie before a session exists", async () => {
    vi.stubGlobal("document", { cookie: "" });
    vi.stubGlobal(
      "fetch",
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestInit = init;
        return Response.json({ userId: "user-1" });
      },
    );

    await api("/auth/login", {
      method: "POST",
      body: { email: "a@b.test", password: "secret" },
    });

    expect(new Headers(requestInit?.headers).has("X-CSRF-Token")).toBe(false);
  });

  it("preserves stable API error codes", async () => {
    vi.stubGlobal("document", { cookie: "" });
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );

    await expect(api("/auth/me")).rejects.toMatchObject<ApiError>({
      status: 401,
      code: "unauthorized",
    });
  });
});
