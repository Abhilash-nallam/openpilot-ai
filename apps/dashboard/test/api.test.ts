import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/api";

describe("dashboard API client", () => {
  let requestInit: RequestInit | undefined;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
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

  it("retries one transient GET failure", async () => {
    let requests = 0;
    vi.stubGlobal("document", { cookie: "" });
    vi.stubGlobal("fetch", async () => {
      requests++;
      return requests === 1
        ? Response.json({ error: "temporary_failure" }, { status: 503 })
        : Response.json({ workspaces: [] });
    });

    await expect(api("/workspaces")).resolves.toEqual({ workspaces: [] });
    expect(requests).toBe(2);
  });

  it("times out a stalled request and does not retry writes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { cookie: "" });
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = api("/auth/login", {
      method: "POST",
      body: {},
      timeoutMs: 10,
    });
    const result = expect(request).rejects.toMatchObject({
      status: 0,
      code: "request_timeout",
    });
    await vi.advanceTimersByTimeAsync(10);
    await result;
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
