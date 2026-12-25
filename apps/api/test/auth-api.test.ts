import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { sha256 } from "../src/auth";
import { processDueScheduledTriggers } from "../src/triggers";

class SqliteD1Statement {
  private values: any[] = [];

  constructor(
    private readonly statement: ReturnType<DatabaseSync["prepare"]>,
  ) {}

  bind(...values: any[]): this {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.statement.all(...this.values) as T[] };
  }

  async run(): Promise<{ meta: { changes: number }; results: never[] }> {
    const result = this.statement.run(...this.values);
    return { meta: { changes: Number(result.changes) }, results: [] };
  }
}

class SqliteD1Database {
  readonly sqlite = new DatabaseSync(":memory:");

  prepare(query: string): SqliteD1Statement {
    return new SqliteD1Statement(this.sqlite.prepare(query));
  }

  async batch(statements: SqliteD1Statement[]): Promise<unknown[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  async migrate(): Promise<void> {
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    for (const migration of [
      "../../../migrations/0001_initial_schema.sql",
      "../../../migrations/0002_durable_workflow_execution.sql",
      "../../../migrations/0003_auth_tenants_api_security.sql",
      "../../../migrations/0004_event_triggers.sql",
    ]) {
      this.sqlite.exec(
        await readFile(new URL(migration, import.meta.url), "utf8"),
      );
    }
  }

  close(): void {
    this.sqlite.close();
  }
}

let database: SqliteD1Database;

beforeEach(async () => {
  database = new SqliteD1Database();
  await database.migrate();
  database.sqlite.exec(`
    INSERT INTO tenants (id, name) VALUES
      ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B');
    INSERT INTO users (id, email, password_hash) VALUES
      ('owner', 'owner@example.test', NULL),
      ('member', 'member@example.test', NULL),
      ('invitee', 'invitee@example.test', NULL);
    INSERT INTO tenant_members (tenant_id, user_id, role) VALUES
      ('tenant-a', 'owner', 'owner'),
      ('tenant-a', 'member', 'member'),
      ('tenant-b', 'invitee', 'owner');
  `);
});

afterEach(() => {
  vi.unstubAllGlobals();
  database.close();
});

async function createKey(
  userId = "owner",
  scopes: string[] = ["workflow:read"],
  tenantId = "tenant-a",
): Promise<string> {
  const secret = `op_test_${crypto.randomUUID()}`;
  await database
    .prepare(
      `INSERT INTO api_keys
       (id, tenant_id, user_id, name, key_hash, key_prefix, scopes)
       VALUES (?, ?, ?, 'test key', ?, 'op_test_', ?)`,
    )
    .bind(
      crypto.randomUUID(),
      tenantId,
      userId,
      await sha256(secret),
      JSON.stringify(scopes),
    )
    .run();
  return secret;
}

async function createSession(
  userId: string,
  token: string,
  expiresAt = new Date(Date.now() + 60_000).toISOString(),
  revokedAt: string | null = null,
): Promise<void> {
  await database
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      userId,
      await sha256(token),
      expiresAt,
      revokedAt,
    )
    .run();
}

function dbEnv(extra: Record<string, unknown> = {}) {
  return { DB: database as unknown as D1Database, ...extra };
}

function apiKeyHeaders(secret: string, tenantId = "tenant-a") {
  return {
    Authorization: `Bearer ${secret}`,
    "X-Tenant-ID": tenantId,
  };
}

function sessionHeaders(token: string, tenantId = "tenant-a") {
  return {
    Cookie: `openpilot_session=${token}; openpilot_csrf=test-csrf-token`,
    "X-CSRF-Token": "test-csrf-token",
    "X-Tenant-ID": tenantId,
  };
}

describe("API-key authorization", () => {
  it("enforces explicit scopes, management access, and revocation", async () => {
    const secret = await createKey();
    const scopedHeaders = apiKeyHeaders(secret);

    expect(
      (await app.request("/workflows", { headers: scopedHeaders }, dbEnv()))
        .status,
    ).toBe(200);
    expect(
      (await app.request("/api-keys", { headers: scopedHeaders }, dbEnv()))
        .status,
    ).toBe(403);
    expect(
      (
        await app.request(
          "/workflows",
          {
            method: "POST",
            headers: {
              ...scopedHeaders,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "No scope", definition: {} }),
          },
          dbEnv(),
        )
      ).status,
    ).toBe(403);

    await database
      .prepare("UPDATE api_keys SET scopes = ? WHERE key_hash = ?")
      .bind(
        JSON.stringify(["workflow:read", "api-key:manage"]),
        await sha256(secret),
      )
      .run();
    expect(
      (await app.request("/api-keys", { headers: scopedHeaders }, dbEnv()))
        .status,
    ).toBe(200);

    const key = await database
      .prepare("SELECT id FROM api_keys WHERE key_hash = ?")
      .bind(await sha256(secret))
      .first<{ id: string }>();
    const revoked = await app.request(
      `/api-keys/${key?.id}/revoke`,
      {
        method: "POST",
        headers: scopedHeaders,
      },
      dbEnv(),
    );
    expect(revoked.status).toBe(200);
    expect(
      (await app.request("/workflows", { headers: scopedHeaders }, dbEnv()))
        .status,
    ).toBe(403);
  });

  it("does not allow a scoped key to access another tenant", async () => {
    const secret = await createKey();
    const response = await app.request(
      "/workflows",
      { headers: apiKeyHeaders(secret, "tenant-b") },
      dbEnv(),
    );
    expect(response.status).toBe(403);
  });

  it("rejects disabled-user API keys and existing sessions", async () => {
    const secret = await createKey();
    await createSession("owner", "disabled-session");
    await database
      .prepare("UPDATE users SET status = 'disabled' WHERE id = 'owner'")
      .run();

    const apiKeyResponse = await app.request(
      "/workflows",
      { headers: apiKeyHeaders(secret) },
      dbEnv(),
    );
    const sessionResponse = await app.request(
      "/auth/me",
      { headers: sessionHeaders("disabled-session") },
      dbEnv(),
    );
    expect(apiKeyResponse.status).toBe(403);
    expect(sessionResponse.status).toBe(401);
  });

  it("requires a user session for workspace role mutations", async () => {
    const secret = await createKey("owner", ["api-key:manage"]);
    await createSession("owner", "owner-role-session");
    const apiKeyResponse = await app.request(
      "/workspaces/tenant-a/members/member/role",
      {
        method: "POST",
        headers: {
          ...apiKeyHeaders(secret),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      },
      dbEnv(),
    );
    expect(apiKeyResponse.status).toBe(403);

    const ownerResponse = await app.request(
      "/workspaces/tenant-a/members/member/role",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("owner-role-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      },
      dbEnv(),
    );
    expect(ownerResponse.status).toBe(200);

    await createSession("member", "member-session");
    const memberResponse = await app.request(
      "/workspaces/tenant-a/members/owner/role",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("member-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "member" }),
      },
      dbEnv(),
    );
    expect(memberResponse.status).toBe(403);
  });

  it("does not silently discard or escalate requested key scopes", async () => {
    await createSession("owner", "scope-owner-session");
    const manageKey = await createKey("owner", ["api-key:manage"]);
    const makeKeyRequest = (scopes: unknown[]) =>
      app.request(
        "/api-keys",
        {
          method: "POST",
          headers: {
            ...apiKeyHeaders(manageKey),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "delegated", scopes }),
        },
        dbEnv(),
      );
    expect((await makeKeyRequest(["workflow:execute"])).status).toBe(400);

    const sessionRequest = await app.request(
      "/api-keys",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("scope-owner-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "explicit",
          scopes: ["workflow:read", "unknown:scope"],
        }),
      },
      dbEnv(),
    );
    expect(sessionRequest.status).toBe(400);
  });

  it("requires the workflow scope that matches each route", async () => {
    const readKey = await createKey("owner", ["workflow:read"]);
    const readHeaders = apiKeyHeaders(readKey);
    expect(
      (
        await app.request(
          "/workflows/workflow-a/execute",
          {
            method: "POST",
            headers: readHeaders,
          },
          dbEnv({ WORKFLOW_QUEUE: { send: vi.fn() } }),
        )
      ).status,
    ).toBe(403);

    const executeKey = await createKey("owner", ["workflow:execute"]);
    expect(
      (
        await app.request(
          "/workflows",
          { headers: apiKeyHeaders(executeKey) },
          dbEnv(),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          "/workflows/approvals",
          { headers: apiKeyHeaders(executeKey) },
          dbEnv(),
        )
      ).status,
    ).toBe(403);

    const approveKey = await createKey("owner", ["workflow:approve"]);
    expect(
      (
        await app.request(
          "/workflows/approvals",
          { headers: apiKeyHeaders(approveKey) },
          dbEnv(),
        )
      ).status,
    ).toBe(200);
  });
});

describe("session, invitation, and operational security", () => {
  it("rejects revoked and expired sessions", async () => {
    await createSession("owner", "logout-session");
    await createSession(
      "owner",
      "revoked-session",
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    );
    await createSession(
      "owner",
      "expired-session",
      new Date(Date.now() - 60_000).toISOString(),
    );
    for (const token of ["revoked-session", "expired-session"]) {
      const response = await app.request(
        "/auth/me",
        { headers: sessionHeaders(token) },
        dbEnv(),
      );
      expect(response.status).toBe(401);
    }

    const logout = await app.request(
      "/auth/logout",
      {
        method: "POST",
        headers: sessionHeaders("logout-session"),
      },
      dbEnv(),
    );
    expect(logout.status).toBe(200);
    const revokedSession = await app.request(
      "/auth/me",
      { headers: sessionHeaders("logout-session") },
      dbEnv(),
    );
    expect(revokedSession.status).toBe(401);
  });

  it("rejects expired invitation tokens", async () => {
    const token = "expired-invitation-token";
    await database
      .prepare(
        `INSERT INTO workspace_invitations
         (id, tenant_id, invited_email, role, invited_by_user_id, token_hash, expires_at)
         VALUES ('expired', 'tenant-a', 'invitee@example.test', 'member', 'owner', ?, ?)`,
      )
      .bind(await sha256(token), new Date(Date.now() - 1000).toISOString())
      .run();
    await createSession("invitee", "invitee-session");
    const response = await app.request(
      "/workspaces/invitations/accept",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("invitee-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      },
      dbEnv(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_or_expired_invitation",
    });
  });

  it("rate limits repeated login failures", async () => {
    const makeRequest = () =>
      app.request(
        "/auth/login",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "192.0.2.1",
          },
          body: JSON.stringify({
            email: "owner@example.test",
            password: "IncorrectPassword123",
          }),
        },
        dbEnv({ LOGIN_MAX_ATTEMPTS: "1", RATE_LIMIT_WINDOW_SECONDS: "60" }),
      );
    expect((await makeRequest()).status).toBe(401);
    expect((await makeRequest()).status).toBe(429);
    const auditRows = await database
      .prepare(
        "SELECT details_json FROM audit_events WHERE action = 'auth.login'",
      )
      .all<{ details_json: string }>();
    expect(auditRows.results).toHaveLength(2);
    expect(
      auditRows.results.map((row) => row.details_json).join(" "),
    ).toContain("rate_limited");
  });

  it("audits delivery status without logging provider credentials or tokens", async () => {
    const response = await app.request(
      "/auth/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "new@example.test",
          password: "CorrectHorseBattery1",
        }),
      },
      dbEnv({ REQUIRE_EMAIL_VERIFICATION: "true" }),
    );
    const body = (await response.json()) as { provider_status: string };
    expect(body.provider_status).toBe("not_configured");
    expect(JSON.stringify(body)).not.toContain("token");

    const event = await database
      .prepare(
        "SELECT outcome, details_json FROM audit_events WHERE action = 'email.verification.provider_delivery'",
      )
      .first<{ outcome: string; details_json: string }>();
    expect(event?.outcome).toBe("failure");
    expect(event?.details_json).toContain("not_configured");
  });

  it("delivers verification and invitation tokens to the configured webhook only", async () => {
    const requests: { headers: HeadersInit; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push({
          headers: init.headers ?? {},
          body: String(init.body),
        });
        return new Response(null, { status: 202 });
      }),
    );
    const providerEnv = {
      EMAIL_PROVIDER: "webhook",
      EMAIL_PROVIDER_WEBHOOK_URL: "https://mailer.example.test/events",
      EMAIL_PROVIDER_WEBHOOK_SECRET: "server-only-secret",
      APP_BASE_URL: "https://app.example.test/",
    };

    const registration = await app.request(
      "/auth/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "verified@example.test",
          password: "CorrectHorseBattery1",
        }),
      },
      dbEnv(providerEnv),
    );
    const registrationBody = (await registration.json()) as {
      provider_status: string;
    };
    expect(registrationBody.provider_status).toBe("accepted");
    expect(JSON.stringify(registrationBody)).not.toContain("token");
    expect(requests[0]?.body).toContain("verified@example.test");
    const verificationPayload = JSON.parse(requests[0]!.body);
    expect(verificationPayload.action_url).toContain(
      encodeURIComponent(verificationPayload.token),
    );
    const deliveryAudit = await database
      .prepare(
        "SELECT outcome, details_json FROM audit_events WHERE action = 'email.verification.provider_delivery'",
      )
      .first<{ outcome: string; details_json: string }>();
    expect(deliveryAudit?.outcome).toBe("success");
    expect(deliveryAudit?.details_json).not.toContain(
      verificationPayload.token,
    );
    expect(deliveryAudit?.details_json).not.toContain("server-only-secret");

    await createSession("owner", "owner-session");
    await createSession("invitee", "invitee-session");
    const sentInvitation = await app.request(
      "/workspaces/tenant-a/invitations",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("owner-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: "invitee@example.test",
          role: "member",
        }),
      },
      dbEnv(providerEnv),
    );
    const invitationBody = (await sentInvitation.json()) as {
      invitation: { provider_status: string };
    };
    expect(invitationBody.invitation.provider_status).toBe("accepted");
    expect(JSON.stringify(invitationBody)).not.toContain("token");
    const invitationPayload = JSON.parse(requests[1]!.body);
    expect(invitationPayload.event).toBe("workspace.invitation");
    expect(invitationPayload.action_url).toContain(
      encodeURIComponent(invitationPayload.token),
    );

    const acceptance = await app.request(
      "/workspaces/invitations/accept",
      {
        method: "POST",
        headers: {
          ...sessionHeaders("invitee-session"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: invitationPayload.token }),
      },
      dbEnv(),
    );
    expect(acceptance.status).toBe(200);
    const membership = await database
      .prepare(
        "SELECT role FROM tenant_members WHERE tenant_id = 'tenant-a' AND user_id = 'invitee'",
      )
      .first<{ role: string }>();
    expect(membership?.role).toBe("member");
  });

  it("audits provider failures and returns no credential material", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const response = await app.request(
      "/auth/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "failed@example.test",
          password: "CorrectHorseBattery1",
        }),
      },
      dbEnv({
        EMAIL_PROVIDER: "webhook",
        EMAIL_PROVIDER_WEBHOOK_URL: "https://mailer.example.test/events",
        EMAIL_PROVIDER_WEBHOOK_SECRET: "never-return-this",
        APP_BASE_URL: "https://app.example.test",
      }),
    );
    const body = await response.text();
    expect(body).toContain("failed");
    expect(body).not.toContain("never-return-this");
    expect(body).not.toContain("token");
    const failureAudit = await database
      .prepare(
        "SELECT outcome, details_json FROM audit_events WHERE action = 'email.verification.provider_delivery'",
      )
      .first<{ outcome: string; details_json: string }>();
    expect(failureAudit?.outcome).toBe("failure");
    expect(failureAudit?.details_json).not.toContain("never-return-this");
    expect(failureAudit?.details_json).not.toContain("token");
  });
  describe("event-trigger APIs", () => {
    it("creates webhook and app-event triggers and starts durable runs with event context", async () => {
      await createSession("owner", "trigger-session");
      await database
        .prepare(
          `INSERT INTO workflows (id, tenant_id, owner_user_id, name, definition_json)
       VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          "event-workflow",
          "tenant-a",
          "owner",
          "Event workflow",
          JSON.stringify({
            version: 1,
            steps: [
              {
                id: "step-1",
                pluginId: "utility",
                actionId: "echo",
                input: { message: "{{event.message}}" },
              },
            ],
          }),
        )
        .run();
      const send = vi.fn(async () => undefined);
      const env = dbEnv({ WORKFLOW_QUEUE: { send } });
      const createWebhook = await app.request(
        "/triggers",
        {
          method: "POST",
          headers: {
            ...sessionHeaders("trigger-session"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workflowId: "event-workflow",
            triggerType: "webhook",
            eventName: "message.received",
          }),
        },
        env,
      );
      expect(createWebhook.status).toBe(201);
      const webhook = (await createWebhook.json()) as {
        id: string;
        webhookSecret: string;
      };
      expect(webhook.webhookSecret).toBeTruthy();

      const rejected = await app.request(
        `/events/webhooks/${webhook.id}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: "message.received", message: "hello" }),
        },
        env,
      );
      expect(rejected.status).toBe(401);

      const accepted = await app.request(
        `/events/webhooks/${webhook.id}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${webhook.webhookSecret}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "telegram-message-1",
          },
          body: JSON.stringify({
            event: "message.received",
            message: "hello from Telegram",
          }),
        },
        env,
      );
      expect(accepted.status).toBe(202);
      expect(send).toHaveBeenCalled();
      const run = await database
        .prepare(
          "SELECT input_context_json FROM workflow_runs WHERE tenant_id = 'tenant-a' AND idempotency_key = ?",
        )
        .bind(`trigger:${webhook.id}:telegram-message-1`)
        .first<{ input_context_json: string }>();
      expect(JSON.parse(run?.input_context_json ?? "{}").message).toBe(
        "hello from Telegram",
      );

      const createAppEvent = await app.request(
        "/triggers",
        {
          method: "POST",
          headers: {
            ...sessionHeaders("trigger-session"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workflowId: "event-workflow",
            triggerType: "app_event",
            eventName: "form.submitted",
          }),
        },
        env,
      );
      expect(createAppEvent.status).toBe(201);
      const ingested = await app.request(
        "/events/ingest",
        {
          method: "POST",
          headers: {
            ...sessionHeaders("trigger-session"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            eventName: "form.submitted",
            eventId: "form-42",
            payload: { message: "new form" },
          }),
        },
        env,
      );
      expect(ingested.status).toBe(202);
      const response = (await ingested.json()) as { matchedTriggers: number };
      expect(response.matchedTriggers).toBe(1);
      const appRun = await database
        .prepare(
          "SELECT input_context_json FROM workflow_runs WHERE tenant_id = 'tenant-a' AND idempotency_key = 'trigger:' || (SELECT id FROM workflow_triggers WHERE trigger_type = 'app_event') || ':form-42'",
        )
        .first<{ input_context_json: string }>();
      expect(JSON.parse(appRun?.input_context_json ?? "{}").message).toBe(
        "new form",
      );
    });

    it("validates recurring and one-time schedules", async () => {
      await createSession("owner", "schedule-session");
      await database
        .prepare(
          `INSERT INTO workflows (id, tenant_id, owner_user_id, name, definition_json)
       VALUES ('scheduled-workflow', 'tenant-a', 'owner', 'Scheduled', ?)`,
        )
        .bind(
          JSON.stringify({
            version: 1,
            steps: [
              {
                id: "step-1",
                pluginId: "utility",
                actionId: "echo",
                input: { message: "scheduled" },
              },
            ],
          }),
        )
        .run();
      const queue = { send: vi.fn(async () => undefined) };
      const env = dbEnv({ WORKFLOW_QUEUE: queue });
      const invalid = await app.request(
        "/triggers",
        {
          method: "POST",
          headers: {
            ...sessionHeaders("schedule-session"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workflowId: "scheduled-workflow",
            triggerType: "schedule",
            intervalMinutes: 0,
          }),
        },
        env,
      );
      expect(invalid.status).toBe(400);
      const valid = await app.request(
        "/triggers",
        {
          method: "POST",
          headers: {
            ...sessionHeaders("schedule-session"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            workflowId: "scheduled-workflow",
            triggerType: "schedule",
            intervalMinutes: 60,
          }),
        },
        env,
      );
      expect(valid.status).toBe(201);
      const schedules = await database
        .prepare(
          "SELECT interval_minutes, next_run_at FROM workflow_triggers WHERE trigger_type = 'schedule'",
        )
        .first<{ interval_minutes: number; next_run_at: string }>();
      expect(schedules?.interval_minutes).toBe(60);
      expect(Date.parse(schedules?.next_run_at ?? "")).toBeGreaterThan(
        Date.now(),
      );
      await database
        .prepare(
          "UPDATE workflow_triggers SET next_run_at = ? WHERE trigger_type = 'schedule'",
        )
        .bind(new Date(Date.now() - 60_000).toISOString())
        .run();
      const fired = await processDueScheduledTriggers({
        DB: database as unknown as D1Database,
        WORKFLOW_QUEUE: queue as unknown as Queue<any>,
      });
      expect(fired).toBe(1);
      const scheduledRun = await database
        .prepare(
          "SELECT status FROM workflow_runs WHERE workflow_id = 'scheduled-workflow'",
        )
        .first<{ status: string }>();
      expect(scheduledRun?.status).toBe("PENDING");
    });
  });
});
