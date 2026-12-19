import { describe, expect, it } from "vitest";
import app from "../src/index";
import {
  csrfCookie,
  hashPassword,
  parseCookies,
  sessionCookie,
  sha256,
  verifyPassword,
} from "../src/auth";

describe("authentication primitives", () => {
  it("hashes and verifies passwords with Web Crypto", async () => {
    const hash = await hashPassword("CorrectHorseBattery1");
    expect(hash.startsWith("pbkdf2_sha256$100000$")).toBe(true);
    expect(await verifyPassword("CorrectHorseBattery1", hash)).toBe(true);
    expect(await verifyPassword("WrongPassword1", hash)).toBe(false);
  });

  it("stores only digest-shaped opaque secrets", async () => {
    expect(await sha256("opaque-session-token")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("emits Secure, HttpOnly, SameSite cookies", () => {
    const expires = new Date("2030-01-01T00:00:00Z");
    const session = sessionCookie("opaque", expires, {});
    expect(session).toContain("Secure");
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Lax");
    expect(csrfCookie("csrf", expires, {})).not.toContain("HttpOnly");
  });

  it("parses cookie names and values", () => {
    expect(
      parseCookies("openpilot_session=a%3Db; openpilot_csrf=csrf").get(
        "openpilot_session",
      ),
    ).toBe("a%3Db");
  });
});

describe("API security", () => {
  it("allows same-origin mutations without a CORS allowlist", async () => {
    const response = await app.request(
      "https://app.example.test/auth/register",
      {
        method: "POST",
        headers: {
          Origin: "https://app.example.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: "new-user@example.test",
          password: "CorrectHorseBattery1",
        }),
      },
      {},
    );

    expect(response.status).not.toBe(403);
  });

  it("adds correlation IDs and security headers", async () => {
    const response = await app.request("/health", {
      headers: { "X-Correlation-ID": "test-correlation-1" },
    });
    expect(response.headers.get("X-Correlation-ID")).toBe("test-correlation-1");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("rejects disallowed mutation origins", async () => {
    const response = await app.request(
      "/auth/login",
      {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: "nobody@example.test",
          password: "password",
        }),
      },
      { CORS_ALLOWED_ORIGINS: "https://app.example.test" },
    );
    expect(response.status).toBe(403);
  });

  it("rejects session mutations missing CSRF", async () => {
    const response = await app.request(
      "/auth/logout",
      {
        method: "POST",
        headers: { Cookie: "openpilot_session=opaque" },
      },
      {},
    );
    expect(response.status).toBe(403);
  });

  it("does not let a bearer header bypass CSRF for a session cookie", async () => {
    const response = await app.request(
      "/auth/logout",
      {
        method: "POST",
        headers: {
          Cookie: "openpilot_session=opaque",
          Authorization: "Bearer op_api_key",
        },
      },
      {},
    );
    expect(response.status).toBe(403);
  });
});
