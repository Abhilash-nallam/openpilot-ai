import { Hono } from "hono";
import { z } from "zod";
import {
  audit,
  EmailSchema,
  PasswordSchema,
  randomSecret,
  sha256,
  hashPassword,
  verifyPassword,
  parseCookies,
  sessionCookie,
  csrfCookie,
  clearSessionCookie,
  clearCsrfCookie,
  API_KEY_SCOPES,
  hasApiKeyScope,
  type AuthActor,
  type ApiKeyScope,
  type AuthEnv,
} from "./auth";
import {
  approveDurableWorkflow,
  requestWorkflowCancellation,
} from "@openpilot/automation-engine/durable";
import { enqueueWorkflowRun, pluginRegistry } from "./workflows";
import { WorkflowDefinitionSchema } from "@openpilot/automation-engine";
import {
  createWebhookSecret,
  dispatchNamedEvent,
  handleWebhookEvent,
  validateEventName,
} from "./triggers";

export function createAuthApi(queue: unknown) {
  const app = new Hono<{
    Bindings: AuthEnv & { WORKFLOW_QUEUE?: Queue<any> };
    Variables: { requestId: string };
  }>();

  app.post("/auth/register", async (context) => {
    if (!context.env.DB)
      return context.json({ error: "database_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    const email = EmailSchema.safeParse(body.email);
    const password = PasswordSchema.safeParse(body.password);
    const displayName =
      typeof body.displayName === "string"
        ? body.displayName.trim().slice(0, 100)
        : null;
    if (!email.success || !password.success) {
      await audit(context.env, {
        actorType: "system",
        action: "auth.register",
        resourceType: "user",
        outcome: "failure",
        requestId: context.get("requestId"),
        details: { reason: "validation_failed" },
      });
      return context.json({ error: "invalid_registration" }, 400);
    }

    const existing = await context.env.DB.prepare(
      "SELECT id FROM users WHERE email = ?",
    )
      .bind(email.data)
      .first<{ id: string }>();
    if (existing)
      return context.json({ error: "registration_unavailable" }, 409);

    const userId = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const passwordHash = await hashPassword(password.data);
    const now = new Date().toISOString();
    await context.env.DB.batch([
      context.env.DB.prepare(
        `INSERT INTO users (id, email, display_name, password_hash, email_verified, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
      ).bind(userId, email.data, displayName, passwordHash, now, now),
      context.env.DB.prepare(
        "INSERT INTO tenants (id, name) VALUES (?, ?)",
      ).bind(
        tenantId,
        displayName ? `${displayName}'s workspace` : "Personal workspace",
      ),
      context.env.DB.prepare(
        "INSERT INTO tenant_members (tenant_id, user_id, role) VALUES (?, ?, 'owner')",
      ).bind(tenantId, userId),
    ]);

    const providerStatus = await startVerification(
      context.env,
      userId,
      email.data,
      tenantId,
    );
    await audit(context.env, {
      tenantId,
      userId,
      actorType: "system",
      action: "auth.register",
      resourceType: "user",
      resourceId: userId,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json(
      {
        user: { id: userId, email: email.data, displayName },
        tenant: { id: tenantId, name: "Personal workspace" },
        provider_status: providerStatus,
      },
      201,
    );
  });

  app.post("/auth/login", async (context) => {
    if (!context.env.DB)
      return context.json({ error: "database_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    const email = EmailSchema.safeParse(body.email);
    const password = z.string().min(1).max(128).safeParse(body.password);
    if (!email.success || !password.success) {
      return context.json({ error: "invalid_credentials" }, 401);
    }

    const ip =
      context.req.header("CF-Connecting-IP") ??
      context.req.header("x-forwarded-for") ??
      "unknown";
    const ipHash = await sha256(ip);
    const limitKey = `login:${await sha256(email.data)}:${ipHash.slice(0, 16)}`;
    if (await loginRateLimited(context.env.DB, limitKey, context.env)) {
      await audit(context.env, {
        actorType: "system",
        action: "auth.login",
        resourceType: "session",
        outcome: "failure",
        requestId: context.get("requestId"),
        ipHash,
        details: { reason: "rate_limited" },
      });
      return context.json({ error: "too_many_attempts" }, 429);
    }

    const user = await context.env.DB.prepare(
      "SELECT id, password_hash, status FROM users WHERE email = ?",
    )
      .bind(email.data)
      .first<{ id: string; password_hash: string | null; status: string }>();
    const valid =
      user?.password_hash &&
      user.status === "active" &&
      (await verifyPassword(password.data, user.password_hash));
    if (!valid || !user) {
      await recordLoginAttempt(context.env.DB, limitKey, context.env);
      await audit(context.env, {
        actorType: "system",
        action: "auth.login",
        resourceType: "session",
        outcome: "failure",
        requestId: context.get("requestId"),
        ipHash,
        details: { reason: "invalid_credentials" },
      });
      return context.json({ error: "invalid_credentials" }, 401);
    }

    const requiresVerification =
      context.env.REQUIRE_EMAIL_VERIFICATION === "true";
    if (requiresVerification) {
      const verified = await context.env.DB.prepare(
        "SELECT email_verified FROM users WHERE id = ?",
      )
        .bind(user.id)
        .first<{ email_verified: number }>();
      if (!verified?.email_verified) {
        return context.json({ error: "email_verification_required" }, 403);
      }
    }

    await clearLoginAttempts(context.env.DB, limitKey);
    const secret = randomSecret();
    const tokenHash = await sha256(secret);
    const sessionId = crypto.randomUUID();
    const ttl = positiveInt(context.env.SESSION_TTL_SECONDS, 60 * 60 * 24 * 7);
    const expires = new Date(Date.now() + ttl * 1000);
    await context.env.DB.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_hash)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(sessionId, user.id, tokenHash, expires.toISOString(), ipHash)
      .run();
    const csrf = randomSecret();
    await audit(context.env, {
      userId: user.id,
      actorType: "user",
      action: "auth.login",
      resourceType: "session",
      resourceId: sessionId,
      requestId: context.get("requestId"),
      ipHash,
      outcome: "success",
    });
    const response = context.json({
      userId: user.id,
      expiresAt: expires.toISOString(),
    });
    response.headers.append(
      "Set-Cookie",
      sessionCookie(secret, expires, context.env),
    );
    response.headers.append(
      "Set-Cookie",
      csrfCookie(csrf, expires, context.env),
    );
    return response;
  });

  app.post("/auth/logout", async (context) => {
    const actor = await resolveActor(context.req.raw, context.env);
    if (actor?.actorType === "api_key") {
      return context.json({ error: "forbidden" }, 403);
    }
    if (actor) {
      const cookies = parseCookies(context.req.header("Cookie") ?? null);
      const secret = cookies.get("openpilot_session");
      if (secret) {
        const hash = await sha256(secret);
        await context.env.DB?.prepare(
          "UPDATE sessions SET revoked_at = ? WHERE token_hash = ?",
        )
          .bind(new Date().toISOString(), hash)
          .run();
      }
    }
    await audit(context.env, {
      userId: actor?.userId,
      actorType: "user",
      action: "auth.logout",
      resourceType: "session",
      outcome: "success",
      requestId: context.get("requestId"),
    });
    const response = context.json({ ok: true });
    response.headers.append("Set-Cookie", clearSessionCookie(context.env));
    response.headers.append("Set-Cookie", clearCsrfCookie(context.env));
    return response;
  });

  app.post("/auth/verify-email", async (context) => {
    if (!context.env.DB)
      return context.json({ error: "database_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    if (typeof body.token !== "string" || body.token.length > 256) {
      return context.json({ error: "invalid_verification" }, 400);
    }
    const now = new Date().toISOString();
    const token = await context.env.DB.prepare(
      `SELECT id, user_id FROM email_verification_tokens
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
    )
      .bind(await sha256(body.token), now)
      .first<{ id: string; user_id: string }>();
    if (!token)
      return context.json({ error: "invalid_or_expired_verification" }, 400);
    await context.env.DB.batch([
      context.env.DB.prepare(
        "UPDATE email_verification_tokens SET used_at = ? WHERE id = ?",
      ).bind(now, token.id),
      context.env.DB.prepare(
        "UPDATE users SET email_verified = 1, email_verified_at = ?, updated_at = ? WHERE id = ?",
      ).bind(now, now, token.user_id),
    ]);
    await audit(context.env, {
      userId: token.user_id,
      actorType: "system",
      action: "auth.email.verify",
      resourceType: "user",
      resourceId: token.user_id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json({ ok: true });
  });

  app.get("/auth/me", async (context) => {
    const actor = await requireUserActor(context.req.raw, context.env);
    if (!actor) return context.json({ error: "unauthorized" }, 401);
    const user = await context.env.DB?.prepare(
      "SELECT id, email, display_name, email_verified FROM users WHERE id = ?",
    )
      .bind(actor.userId)
      .first<{
        id: string;
        email: string;
        display_name: string | null;
        email_verified: number;
      }>();
    return context.json({
      user,
      actor: {
        tenantId: actor.tenantId,
        role: actor.role,
        actorType: actor.actorType,
        scopes: actor.scopes,
      },
    });
  });

  app.get("/workspaces", async (context) => {
    const actor = await requireUserActor(context.req.raw, context.env);
    if (!actor) return context.json({ error: "unauthorized" }, 401);
    const rows = await context.env.DB?.prepare(
      `SELECT t.id, t.name, tm.role
       FROM tenants t JOIN tenant_members tm ON tm.tenant_id = t.id
       WHERE tm.user_id = ? ORDER BY t.created_at`,
    )
      .bind(actor.userId)
      .all<{ id: string; name: string; role: string }>();
    return context.json({ workspaces: rows?.results ?? [] });
  });

  app.post("/workspaces", async (context) => {
    const actor = await requireUserActor(context.req.raw, context.env);
    if (!actor) return context.json({ error: "unauthorized" }, 401);
    const body = await safeJson(context.req.raw);
    const name =
      typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
    if (!name) return context.json({ error: "invalid_workspace" }, 400);
    const tenantId = crypto.randomUUID();
    await context.env.DB?.batch([
      context.env.DB.prepare(
        "INSERT INTO tenants (id, name) VALUES (?, ?)",
      ).bind(tenantId, name),
      context.env.DB.prepare(
        "INSERT INTO tenant_members (tenant_id, user_id, role) VALUES (?, ?, 'owner')",
      ).bind(tenantId, actor.userId),
    ]);
    await audit(context.env, {
      tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workspace.create",
      resourceType: "workspace",
      resourceId: tenantId,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json(
      { workspace: { id: tenantId, name, role: "owner" } },
      201,
    );
  });

  app.post("/workspaces/:tenantId/invitations", async (context) => {
    const actor = await requireTenantUserActor(
      context.req.raw,
      context.env,
      context.req.param("tenantId"),
      ["owner", "admin"],
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const body = await safeJson(context.req.raw);
    const email = EmailSchema.safeParse(body.email);
    const role =
      body.role === "admin"
        ? "admin"
        : body.role === "member"
          ? "member"
          : null;
    if (!email.success || !role)
      return context.json({ error: "invalid_invitation" }, 400);
    const secret = randomSecret();
    const id = crypto.randomUUID();
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await context.env.DB?.prepare(
      `INSERT INTO workspace_invitations
       (id, tenant_id, invited_email, role, invited_by_user_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        actor.tenantId,
        email.data,
        role,
        actor.userId,
        await sha256(secret),
        expires.toISOString(),
      )
      .run();
    const providerStatus = await deliverEmailNotification(context.env, {
      event: "workspace.invitation",
      recipient: email.data,
      token: secret,
      actionPath: "/accept-invitation",
      expiresAt: expires.toISOString(),
      userId: actor.userId,
      tenantId: actor.tenantId,
    });
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workspace.invitation.create",
      resourceType: "invitation",
      resourceId: id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json(
      {
        invitation: {
          id,
          email: email.data,
          role,
          expiresAt: expires.toISOString(),
          activationRequired: true,
          provider_status: providerStatus,
        },
      },
      201,
    );
  });

  app.post(
    "/workspaces/:tenantId/invitations/:invitationId/revoke",
    async (context) => {
      const actor = await requireTenantUserActor(
        context.req.raw,
        context.env,
        context.req.param("tenantId"),
        ["owner", "admin"],
      );
      if (!actor) return context.json({ error: "forbidden" }, 403);
      const id = context.req.param("invitationId");
      const result = await context.env.DB?.prepare(
        "UPDATE workspace_invitations SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND accepted_at IS NULL AND revoked_at IS NULL",
      )
        .bind(new Date().toISOString(), actor.tenantId, id)
        .run();
      if (!result || result.meta.changes === 0)
        return context.json({ error: "invitation_not_found" }, 404);
      await audit(context.env, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        actorType: actor.actorType,
        action: "workspace.invitation.revoke",
        resourceType: "invitation",
        resourceId: id,
        requestId: context.get("requestId"),
        outcome: "success",
      });
      return context.json({ ok: true });
    },
  );

  app.post("/workspaces/invitations/accept", async (context) => {
    const userId = await resolveSessionUserId(context.req.raw, context.env);
    if (!userId) return context.json({ error: "unauthorized" }, 401);
    const body = await safeJson(context.req.raw);
    if (typeof body.token !== "string" || body.token.length > 256) {
      return context.json({ error: "invalid_invitation" }, 400);
    }
    const now = new Date().toISOString();
    const invitation = await context.env.DB?.prepare(
      `SELECT id, tenant_id, invited_email, role
       FROM workspace_invitations
       WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL
         AND expires_at > ?`,
    )
      .bind(await sha256(body.token), now)
      .first<{
        id: string;
        tenant_id: string;
        invited_email: string;
        role: "admin" | "member";
      }>();
    if (!invitation)
      return context.json({ error: "invalid_or_expired_invitation" }, 400);
    const user = await context.env.DB?.prepare(
      "SELECT email FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ email: string }>();
    if (
      !user ||
      user.email.toLowerCase() !== invitation.invited_email.toLowerCase()
    ) {
      return context.json({ error: "invitation_email_mismatch" }, 403);
    }
    await context.env.DB?.batch([
      context.env.DB.prepare(
        "INSERT INTO tenant_members (tenant_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT(tenant_id, user_id) DO UPDATE SET role = excluded.role",
      ).bind(invitation.tenant_id, userId, invitation.role),
      context.env.DB.prepare(
        "UPDATE workspace_invitations SET accepted_at = ? WHERE id = ?",
      ).bind(now, invitation.id),
    ]);
    await audit(context.env, {
      tenantId: invitation.tenant_id,
      userId,
      actorType: "user",
      action: "workspace.invitation.accept",
      resourceType: "invitation",
      resourceId: invitation.id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json({ ok: true, tenantId: invitation.tenant_id });
  });

  app.post("/workspaces/:tenantId/members/:userId/role", async (context) => {
    const actor = await requireTenantUserActor(
      context.req.raw,
      context.env,
      context.req.param("tenantId"),
      ["owner"],
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const body = await safeJson(context.req.raw);
    if (!["admin", "member"].includes(body.role))
      return context.json({ error: "invalid_role" }, 400);
    const userId = context.req.param("userId");
    const result = await context.env.DB?.prepare(
      "UPDATE tenant_members SET role = ? WHERE tenant_id = ? AND user_id = ?",
    )
      .bind(body.role, actor.tenantId, userId)
      .run();
    if (!result || result.meta.changes === 0)
      return context.json({ error: "member_not_found" }, 404);
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workspace.member.role_change",
      resourceType: "membership",
      resourceId: userId,
      requestId: context.get("requestId"),
      outcome: "success",
      details: { role: body.role },
    });
    return context.json({ ok: true });
  });

  app.post("/api-keys", async (context) => {
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      requestedTenant(context.req.raw),
      ["owner", "admin"],
      "api-key:manage",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const body = await safeJson(context.req.raw);
    const name =
      typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
    const requestedScopes = Array.isArray(body.scopes) ? body.scopes : [];
    const scopes = [...new Set(requestedScopes)];
    if (
      !name ||
      scopes.length === 0 ||
      requestedScopes.length !== scopes.length ||
      scopes.some(
        (scope: unknown) =>
          typeof scope !== "string" ||
          !API_KEY_SCOPES.includes(scope as (typeof API_KEY_SCOPES)[number]),
      ) ||
      (actor.actorType === "api_key" &&
        scopes.some((scope) => !actor.scopes.includes(scope as string)))
    )
      return context.json({ error: "invalid_api_key" }, 400);
    const secret = `op_${randomSecret(32)}`;
    const id = crypto.randomUUID();
    const prefix = secret.slice(0, 9);
    const expiresAt =
      typeof body.expiresInDays === "number" && body.expiresInDays > 0
        ? new Date(
            Date.now() + Math.min(body.expiresInDays, 365) * 86400000,
          ).toISOString()
        : null;
    await context.env.DB?.prepare(
      `INSERT INTO api_keys (id, tenant_id, user_id, name, key_hash, key_prefix, scopes, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        actor.tenantId,
        actor.userId,
        name,
        await sha256(secret),
        prefix,
        JSON.stringify(scopes),
        expiresAt,
      )
      .run();
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "api_key.create",
      resourceType: "api_key",
      resourceId: id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json(
      { id, name, prefix, scopes, expiresAt, secret, oneTimeDisplay: true },
      201,
    );
  });

  app.get("/api-keys", async (context) => {
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      requestedTenant(context.req.raw),
      ["owner", "admin"],
      "api-key:manage",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const rows = await context.env.DB?.prepare(
      `SELECT id, name, key_prefix, scopes, expires_at, revoked_at, last_used_at, created_at
       FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC`,
    )
      .bind(actor.tenantId)
      .all();
    return context.json({ apiKeys: rows?.results ?? [] });
  });

  app.post("/api-keys/:keyId/revoke", async (context) => {
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      requestedTenant(context.req.raw),
      ["owner", "admin"],
      "api-key:manage",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const id = context.req.param("keyId");
    const result = await context.env.DB?.prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL",
    )
      .bind(new Date().toISOString(), actor.tenantId, id)
      .run();
    if (!result || result.meta.changes === 0)
      return context.json({ error: "api_key_not_found" }, 404);
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "api_key.revoke",
      resourceType: "api_key",
      resourceId: id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json({ ok: true });
  });

  app.get("/plugins", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);

    const plugins = pluginRegistry.listPlugins().map((plugin) => ({
      id: plugin.id,
      displayName: plugin.displayName,
      version: plugin.version,
      description: plugin.description,
      permissions: [...plugin.permissions],
      actions: plugin.actions.map((action) => ({
        id: action.id,
        description: action.description,
        requiredPermissions: [...action.requiredPermissions],
        approvalPolicy: action.approvalPolicy,
      })),
    }));
    return context.json({ plugins });
  });

  app.get("/triggers", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const rows = await context.env.DB?.prepare(
      `SELECT id, workflow_id, trigger_type, event_name, interval_minutes, next_run_at,
              enabled, last_fired_at, created_at
       FROM workflow_triggers WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(actor.tenantId)
      .all();
    return context.json({ triggers: rows?.results ?? [] });
  });

  app.post("/triggers", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    if (!context.env.DB)
      return context.json({ error: "database_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    const workflowId =
      typeof body.workflowId === "string" ? body.workflowId : "";
    const triggerType = body.triggerType;
    if (
      !workflowId ||
      !["webhook", "schedule", "app_event"].includes(triggerType)
    ) {
      return context.json({ error: "invalid_trigger" }, 400);
    }
    const workflow = await context.env.DB.prepare(
      "SELECT id FROM workflows WHERE tenant_id = ? AND id = ?",
    )
      .bind(actor.tenantId, workflowId)
      .first<{ id: string }>();
    if (!workflow) return context.json({ error: "workflow_not_found" }, 404);

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    let eventName: string | null = null;
    let intervalMinutes: number | null = null;
    let nextRunAt: string | null = null;
    let secret: string | undefined;
    let secretHash: string | null = null;
    if (triggerType === "webhook" || triggerType === "app_event") {
      eventName = body.eventName;
      if (!validateEventName(eventName))
        return context.json({ error: "invalid_event_name" }, 400);
    }
    if (triggerType === "webhook") {
      secret = createWebhookSecret();
      secretHash = await sha256(secret);
    }
    if (triggerType === "schedule") {
      const requestedInterval = Number(body.intervalMinutes);
      if (
        Number.isInteger(requestedInterval) &&
        requestedInterval >= 1 &&
        requestedInterval <= 525600
      ) {
        intervalMinutes = requestedInterval;
        nextRunAt = new Date(
          Date.now() + requestedInterval * 60_000,
        ).toISOString();
      } else if (
        typeof body.runAt === "string" &&
        Number.isFinite(Date.parse(body.runAt)) &&
        Date.parse(body.runAt) > Date.now()
      ) {
        nextRunAt = new Date(body.runAt).toISOString();
      } else {
        return context.json({ error: "invalid_schedule" }, 400);
      }
    }
    await context.env.DB.prepare(
      `INSERT INTO workflow_triggers
       (id, tenant_id, workflow_id, created_by_user_id, trigger_type, event_name,
        secret_hash, interval_minutes, next_run_at, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
      .bind(
        id,
        actor.tenantId,
        workflowId,
        actor.userId,
        triggerType,
        eventName,
        secretHash,
        intervalMinutes,
        nextRunAt,
        now,
        now,
      )
      .run();
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workflow.trigger.create",
      resourceType: "workflow_trigger",
      resourceId: id,
      requestId: context.get("requestId"),
      outcome: "success",
      details: { trigger_type: triggerType, workflow_id: workflowId },
    });
    return context.json(
      {
        id,
        workflowId,
        triggerType,
        eventName,
        intervalMinutes,
        nextRunAt,
        enabled: true,
        ...(secret
          ? { webhookUrl: `/events/webhooks/${id}`, webhookSecret: secret }
          : {}),
      },
      201,
    );
  });

  app.delete("/triggers/:triggerId", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const result = await context.env.DB?.prepare(
      "DELETE FROM workflow_triggers WHERE tenant_id = ? AND id = ?",
    )
      .bind(actor.tenantId, context.req.param("triggerId"))
      .run();
    if (!result?.meta.changes)
      return context.json({ error: "trigger_not_found" }, 404);
    return context.json({ ok: true });
  });

  app.post("/events/webhooks/:triggerId", async (context) => {
    const result = await handleWebhookEvent(
      context.env,
      context.req.param("triggerId"),
      context.req.raw,
    );
    return context.json(
      result.body,
      result.status as 200 | 202 | 400 | 401 | 404 | 500 | 503,
    );
  });

  app.post("/events/ingest", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    if (!context.env.DB || !(context.env as any).WORKFLOW_QUEUE)
      return context.json({ error: "workflow_bindings_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    if (!validateEventName(body.eventName))
      return context.json({ error: "invalid_event_name" }, 400);
    try {
      const eventId =
        typeof body.eventId === "string" && body.eventId.length <= 200
          ? body.eventId
          : crypto.randomUUID();
      const count = await dispatchNamedEvent(
        context.env,
        actor.tenantId,
        body.eventName,
        eventId,
        body.payload &&
          typeof body.payload === "object" &&
          !Array.isArray(body.payload)
          ? body.payload
          : {},
        "app_event",
      );
      return context.json(
        { accepted: true, matchedTriggers: count, eventId },
        202,
      );
    } catch {
      return context.json({ error: "event_dispatch_failed" }, 503);
    }
  });

  app.post("/workflows", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const body = await safeJson(context.req.raw);
    const name =
      typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
    const definition = WorkflowDefinitionSchema.safeParse(body.definition);
    if (!name || !definition.success)
      return context.json({ error: "invalid_workflow" }, 400);
    const id = crypto.randomUUID();
    await context.env.DB?.prepare(
      `INSERT INTO workflows (id, tenant_id, owner_user_id, name, definition_json)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        actor.tenantId,
        actor.userId,
        name,
        JSON.stringify(definition.data),
      )
      .run();
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workflow.create",
      resourceType: "workflow",
      resourceId: id,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json(
      { id, tenantId: actor.tenantId, name, definition: definition.data },
      201,
    );
  });

  app.get("/workflows", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const rows = await context.env.DB?.prepare(
      `SELECT id, name, definition_json, owner_user_id, created_at, updated_at
       FROM workflows WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(actor.tenantId)
      .all();
    return context.json({ workflows: rows?.results ?? [] });
  });

  app.get("/workflows/approvals", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin"],
      "workflow:approve",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const rows = await context.env.DB?.prepare(
      `SELECT id, workflow_run_id, step_index, status, expires_at, decided_at, created_at
       FROM pending_approvals WHERE tenant_id = ? AND status = 'pending'
       ORDER BY created_at DESC`,
    )
      .bind(actor.tenantId)
      .all();
    return context.json({ approvals: rows?.results ?? [] });
  });

  app.get("/workflows/:workflowId", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const workflow = await context.env.DB?.prepare(
      `SELECT id, tenant_id, owner_user_id, name, definition_json, created_at, updated_at
       FROM workflows WHERE tenant_id = ? AND id = ?`,
    )
      .bind(actor.tenantId, context.req.param("workflowId"))
      .first();
    if (!workflow) return context.json({ error: "workflow_not_found" }, 404);
    return context.json({ workflow });
  });

  app.put("/workflows/:workflowId", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    if (!context.env.DB)
      return context.json({ error: "database_unavailable" }, 503);

    const body = await safeJson(context.req.raw);
    const definition = WorkflowDefinitionSchema.safeParse(body.definition);
    if (!definition.success)
      return context.json({ error: "invalid_workflow_definition" }, 400);

    const workflowId = context.req.param("workflowId");
    const existing = await context.env.DB.prepare(
      "SELECT id FROM workflows WHERE tenant_id = ? AND id = ?",
    )
      .bind(actor.tenantId, workflowId)
      .first<{ id: string }>();
    if (!existing) return context.json({ error: "workflow_not_found" }, 404);

    const now = new Date().toISOString();
    await context.env.DB.prepare(
      "UPDATE workflows SET definition_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?",
    )
      .bind(JSON.stringify(definition.data), now, actor.tenantId, workflowId)
      .run();
    await audit(context.env, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      actorType: actor.actorType,
      action: "workflow.update",
      resourceType: "workflow",
      resourceId: workflowId,
      requestId: context.get("requestId"),
      outcome: "success",
    });
    return context.json({
      ok: true,
      id: workflowId,
      definition: definition.data,
    });
  });

  app.post("/workflows/:workflowId/execute", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    if (!context.env.DB || !(context.env as any).WORKFLOW_QUEUE)
      return context.json({ error: "workflow_bindings_unavailable" }, 503);
    const body = await safeJson(context.req.raw);
    const workflowId = context.req.param("workflowId");
    try {
      const run = await enqueueWorkflowRun(
        context.env as any,
        {
          tenantId: actor.tenantId,
          userId: actor.userId,
          requestId: context.get("requestId"),
        },
        workflowId,
        typeof body.idempotencyKey === "string"
          ? body.idempotencyKey
          : undefined,
      );
      await audit(context.env, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        actorType: actor.actorType,
        action: "workflow.execute",
        resourceType: "workflow_run",
        resourceId: run.id,
        requestId: context.get("requestId"),
        outcome: "success",
      });
      return context.json(run, 202);
    } catch {
      return context.json({ error: "workflow_not_found" }, 404);
    }
  });

  app.get("/workflows/:workflowId/runs", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const rows = await context.env.DB?.prepare(
      `SELECT id, status, idempotency_key, current_step_index, created_at, updated_at
       FROM workflow_runs WHERE tenant_id = ? AND workflow_id = ?
       ORDER BY created_at DESC LIMIT 100`,
    )
      .bind(actor.tenantId, context.req.param("workflowId"))
      .all();
    return context.json({ runs: rows?.results ?? [] });
  });

  app.get("/workflows/runs/:runId", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:read",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const run = await context.env.DB?.prepare(
      `SELECT id, tenant_id, workflow_id, status, current_step_index, idempotency_key, created_at, updated_at
       FROM workflow_runs WHERE tenant_id = ? AND id = ?`,
    )
      .bind(actor.tenantId, context.req.param("runId"))
      .first();
    if (!run) return context.json({ error: "workflow_run_not_found" }, 404);
    const steps = await context.env.DB?.prepare(
      `SELECT step_index, step_key, plugin_id, action_id, status, attempt_count, output_json, error_message, created_at, updated_at
       FROM workflow_steps WHERE tenant_id = ? AND workflow_run_id = ? ORDER BY step_index`,
    )
      .bind(actor.tenantId, context.req.param("runId"))
      .all();
    return context.json({ run, steps: steps?.results ?? [] });
  });

  app.post("/workflows/runs/:runId/cancel", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin", "member"],
      "workflow:execute",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    try {
      await requestWorkflowCancellation(
        context.env.DB!,
        (context.env as any).WORKFLOW_QUEUE,
        actor.tenantId,
        context.req.param("runId"),
        actor.userId,
      );
      await audit(context.env, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        actorType: actor.actorType,
        action: "workflow.cancel",
        resourceType: "workflow_run",
        resourceId: context.req.param("runId"),
        requestId: context.get("requestId"),
        outcome: "success",
      });
      return context.json({ ok: true });
    } catch {
      return context.json({ error: "workflow_run_not_found" }, 404);
    }
  });

  app.post("/workflows/approvals/:approvalId/:decision", async (context) => {
    const tenantId = requestedTenant(context.req.raw);
    const actor = await requireTenantActor(
      context.req.raw,
      context.env,
      tenantId,
      ["owner", "admin"],
      "workflow:approve",
    );
    if (!actor) return context.json({ error: "forbidden" }, 403);
    const decision = context.req.param("decision");
    if (decision !== "approve" && decision !== "reject")
      return context.json({ error: "invalid_decision" }, 400);
    try {
      await approveDurableWorkflow(
        context.env.DB!,
        (context.env as any).WORKFLOW_QUEUE,
        {
          tenantId: actor.tenantId,
          approvalId: context.req.param("approvalId"),
          userId: actor.userId,
          decision: decision === "approve" ? "approved" : "rejected",
        },
      );
      await audit(context.env, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        actorType: actor.actorType,
        action:
          decision === "approve"
            ? "workflow.approval.approve"
            : "workflow.approval.reject",
        resourceType: "approval",
        resourceId: context.req.param("approvalId"),
        requestId: context.get("requestId"),
        outcome: "success",
      });
      return context.json({ ok: true });
    } catch {
      return context.json({ error: "approval_not_found" }, 404);
    }
  });

  return app;
}

async function safeJson(request: Request): Promise<Record<string, any>> {
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  } catch {
    return {};
  }
}

function requestedTenant(request: Request): string | null {
  return request.headers.get("X-Tenant-ID");
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = value ? Number(value) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function loginRateLimited(
  database: D1Database,
  key: string,
  env: AuthEnv,
): Promise<boolean> {
  const windowSeconds = positiveInt(env.RATE_LIMIT_WINDOW_SECONDS, 15 * 60);
  const maxAttempts = positiveInt(env.LOGIN_MAX_ATTEMPTS, 10);
  const row = await database
    .prepare(
      "SELECT attempts, window_started_at FROM auth_rate_limits WHERE key = ?",
    )
    .bind(key)
    .first<{ attempts: number; window_started_at: string }>();
  if (!row) return false;
  const elapsed = Date.now() - new Date(row.window_started_at).getTime();
  if (elapsed >= windowSeconds * 1000) return false;
  return row.attempts >= maxAttempts;
}

async function recordLoginAttempt(
  database: D1Database,
  key: string,
  env: AuthEnv,
): Promise<void> {
  const windowSeconds = positiveInt(env.RATE_LIMIT_WINDOW_SECONDS, 15 * 60);
  const row = await database
    .prepare(
      "SELECT attempts, window_started_at FROM auth_rate_limits WHERE key = ?",
    )
    .bind(key)
    .first<{ attempts: number; window_started_at: string }>();
  const now = Date.now();
  if (
    row &&
    now - new Date(row.window_started_at).getTime() < windowSeconds * 1000
  ) {
    await database
      .prepare(
        "UPDATE auth_rate_limits SET attempts = attempts + 1 WHERE key = ?",
      )
      .bind(key)
      .run();
  } else {
    await database
      .prepare(
        `INSERT INTO auth_rate_limits (key, window_started_at, attempts)
         VALUES (?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           window_started_at = excluded.window_started_at,
           attempts = 1`,
      )
      .bind(key, new Date(now).toISOString())
      .run();
  }
}

async function clearLoginAttempts(
  database: D1Database,
  key: string,
): Promise<void> {
  await database
    .prepare("DELETE FROM auth_rate_limits WHERE key = ?")
    .bind(key)
    .run();
}

async function startVerification(
  env: AuthEnv,
  userId: string,
  email: string,
  tenantId: string,
): Promise<EmailProviderStatus> {
  if (!env.DB) return "not_configured";
  const secret = randomSecret();
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await env.DB.prepare(
    `INSERT INTO email_verification_tokens
      (id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      userId,
      await sha256(secret),
      expires.toISOString(),
    )
    .run();
  return deliverEmailNotification(env, {
    event: "email.verification",
    recipient: email,
    token: secret,
    actionPath: "/verify-email",
    expiresAt: expires.toISOString(),
    userId,
    tenantId,
  });
}

type EmailProviderStatus = "accepted" | "not_configured" | "failed";

type EmailNotification = {
  event: "email.verification" | "workspace.invitation";
  recipient: string;
  token: string;
  actionPath: string;
  expiresAt: string;
  userId?: string;
  tenantId?: string;
};

interface EmailProviderAdapter {
  readonly name: string;
  send(notification: EmailNotification): Promise<"accepted" | "failed">;
}

async function deliverEmailNotification(
  env: AuthEnv,
  input: EmailNotification,
): Promise<EmailProviderStatus> {
  const provider = env.EMAIL_PROVIDER ?? env.EMAIL_VERIFICATION_PROVIDER;
  const adapter = createEmailProviderAdapter(env);
  let status: EmailProviderStatus = "not_configured";
  if (adapter) {
    try {
      status = await adapter.send(input);
    } catch {
      status = "failed";
    }
  }
  await audit(env, {
    tenantId: input.tenantId,
    userId: input.userId,
    actorType: "system",
    action: `${input.event}.provider_delivery`,
    resourceType: "email",
    outcome: status === "accepted" ? "success" : "failure",
    details: {
      provider: adapter?.name ?? provider ?? "none",
      provider_status: status,
      event: input.event,
    },
  });
  return status;
}

function createEmailProviderAdapter(env: AuthEnv): EmailProviderAdapter | null {
  const provider = env.EMAIL_PROVIDER ?? env.EMAIL_VERIFICATION_PROVIDER;
  const webhookUrl = env.EMAIL_PROVIDER_WEBHOOK_URL;
  const webhookSecret = env.EMAIL_PROVIDER_WEBHOOK_SECRET;
  const appBaseUrl = env.APP_BASE_URL;
  if (
    provider !== "webhook" ||
    !webhookUrl ||
    !webhookSecret ||
    !appBaseUrl ||
    !isHttpsUrl(webhookUrl) ||
    !isPublicAppUrl(appBaseUrl)
  ) {
    return null;
  }
  return {
    name: "webhook",
    async send(notification) {
      const actionUrl = new URL(
        notification.actionPath,
        ensureTrailingSlash(appBaseUrl),
      );
      actionUrl.searchParams.set("token", notification.token);
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${webhookSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          event: notification.event,
          to: notification.recipient,
          token: notification.token,
          action_url: actionUrl.toString(),
          expires_at: notification.expiresAt,
        }),
      });
      return response.ok ? "accepted" : "failed";
    },
  };
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function isPublicAppUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hasSafeComponents =
      !url.username && !url.password && !url.search && !url.hash;
    return (
      hasSafeComponents &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

async function resolveActor(
  request: Request,
  env: AuthEnv,
): Promise<AuthActor | null> {
  if (!env.DB) return null;
  const cookies = parseCookies(request.headers.get("Cookie"));
  const session = cookies.get("openpilot_session");
  if (session) {
    const now = new Date().toISOString();
    const tenantId = requestedTenant(request);
    const tenantFilter = tenantId ? " AND tm.tenant_id = ?" : "";
    const bindings: string[] = [await sha256(session), now];
    if (tenantId) bindings.push(tenantId);
    const row = await env.DB.prepare(
      `SELECT s.user_id, tm.tenant_id, tm.role
       FROM sessions s
       JOIN tenant_members tm ON tm.user_id = s.user_id
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL
         AND s.expires_at > ? AND u.status = 'active'
         ${tenantFilter}
       ORDER BY tm.created_at LIMIT 1`,
    )
      .bind(...bindings)
      .first<{ user_id: string; tenant_id: string; role: AuthActor["role"] }>();
    if (row) {
      await env.DB.prepare(
        "UPDATE sessions SET last_used_at = ? WHERE token_hash = ?",
      )
        .bind(now, await sha256(session))
        .run();
      return {
        tenantId: row.tenant_id,
        userId: row.user_id,
        role: row.role,
        actorType: "user",
        scopes: [],
      };
    }
  }

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const secret = authorization.slice("Bearer ".length).trim();
  if (!secret) return null;
  const tenantId = requestedTenant(request);
  if (!tenantId) return null;
  const row = await env.DB.prepare(
    `SELECT k.id, k.user_id, k.scopes, tm.role
     FROM api_keys k
     JOIN tenant_members tm ON tm.tenant_id = k.tenant_id AND tm.user_id = k.user_id
     JOIN users u ON u.id = k.user_id AND u.status = 'active'
     WHERE k.key_hash = ? AND k.tenant_id = ? AND k.revoked_at IS NULL
       AND (k.expires_at IS NULL OR k.expires_at > ?)`,
  )
    .bind(await sha256(secret), tenantId, new Date().toISOString())
    .first<{
      id: string;
      user_id: string;
      scopes: string;
      role: AuthActor["role"];
    }>();
  if (!row) return null;
  await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), row.id)
    .run();
  let scopes: string[] = [];
  try {
    const storedScopes: unknown = JSON.parse(row.scopes);
    scopes = Array.isArray(storedScopes)
      ? storedScopes.filter(
          (scope): scope is string =>
            typeof scope === "string" &&
            API_KEY_SCOPES.includes(scope as (typeof API_KEY_SCOPES)[number]),
        )
      : [];
  } catch {
    scopes = [];
  }
  return {
    tenantId,
    userId: row.user_id,
    role: row.role,
    actorType: "api_key",
    scopes,
  };
}

async function requireTenantActor(
  request: Request,
  env: AuthEnv,
  tenantId: string | null,
  roles: readonly AuthActor["role"][],
  scope: ApiKeyScope,
): Promise<AuthActor | null> {
  if (!tenantId) return null;
  const actor = await resolveActor(request, env);
  if (!actor || actor.tenantId !== tenantId || !roles.includes(actor.role))
    return null;
  if (!hasApiKeyScope(actor, scope)) return null;
  return actor;
}

async function requireUserActor(
  request: Request,
  env: AuthEnv,
): Promise<AuthActor | null> {
  const actor = await resolveActor(request, env);
  return actor?.actorType === "user" ? actor : null;
}

async function resolveSessionUserId(
  request: Request,
  env: AuthEnv,
): Promise<string | null> {
  if (!env.DB) return null;
  const session = parseCookies(request.headers.get("Cookie")).get(
    "openpilot_session",
  );
  if (!session) return null;
  const now = new Date().toISOString();
  const tokenHash = await sha256(session);
  const row = await env.DB.prepare(
    `SELECT s.user_id FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL
       AND s.expires_at > ? AND u.status = 'active'`,
  )
    .bind(tokenHash, now)
    .first<{ user_id: string }>();
  if (!row) return null;
  await env.DB.prepare(
    "UPDATE sessions SET last_used_at = ? WHERE token_hash = ?",
  )
    .bind(now, tokenHash)
    .run();
  return row.user_id;
}

async function requireTenantUserActor(
  request: Request,
  env: AuthEnv,
  tenantId: string | null,
  roles: readonly AuthActor["role"][],
): Promise<AuthActor | null> {
  const actor = await requireUserActor(request, env);
  if (
    !tenantId ||
    !actor ||
    actor.tenantId !== tenantId ||
    !roles.includes(actor.role)
  )
    return null;
  return actor;
}
