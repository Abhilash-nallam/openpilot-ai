import { healthResponse } from "@openpilot/core";
import { checkDatabaseHealth } from "@openpilot/database";
import {
  recoverExpiredWorkflowJobs,
  type WorkflowJobMessage,
} from "@openpilot/automation-engine/durable";
import { Hono } from "hono";
import { createWorkflowQueueHandler } from "./queue";
import { pluginRegistry } from "./workflows";
import { createAuthApi } from "./auth-api";
import { handleTelegramUpdate, processDueScheduledTriggers } from "./triggers";
import { processDueEventReminders } from "./event-reminders";
import {
  correlationId,
  corsHeaders,
  parseCookies,
  securityHeaders,
  validateOrigin,
  type AuthEnv,
} from "./auth";

interface Env {
  Bindings: AuthEnv & {
    DB?: D1Database;
    WORKFLOW_QUEUE?: Queue<WorkflowJobMessage>;
    ASSETS?: Fetcher;
    TELEGRAM_WEBHOOK_SECRET?: string;
    TELEGRAM_TRIGGER_ID?: string;
    TELEGRAM_BOT_TOKEN?: string;
    AI?: {
      run(model: string, input: Record<string, unknown>): Promise<unknown>;
    };
  };
  Variables: { requestId: string };
}

export const app = new Hono<Env>();
const queueHandler = createWorkflowQueueHandler(pluginRegistry);
const authApi = createAuthApi(queueHandler);

app.use("*", async (context, next) => {
  const request = context.req.raw;
  const env = context.env ?? ({} as Env["Bindings"]);
  const requestId = correlationId(request);
  context.set("requestId", requestId);
  if (!validateOrigin(request, env)) {
    return context.json({ error: "origin_not_allowed" }, 403);
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    const cookies = parseCookies(request.headers.get("Cookie"));
    const hasSession = cookies.has("openpilot_session");
    if (hasSession) {
      const csrfCookie = cookies.get("openpilot_csrf");
      const csrfHeader = request.headers.get("X-CSRF-Token");
      if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
        return context.json({ error: "csrf_validation_failed" }, 403);
      }
    }
  }
  await next();
  const cors = corsHeaders(request, env);
  const headers = new Headers(context.res.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  headers.set("X-Correlation-ID", requestId);
  context.res = securityHeaders(
    new Response(context.res.body, {
      status: context.res.status,
      statusText: context.res.statusText,
      headers,
    }),
  );
});

app.post("/events/telegram", async (context) => {
  const result = await handleTelegramUpdate(context.env, context.req.raw);
  return context.json(
    result.body,
    result.status as 200 | 202 | 400 | 401 | 404 | 413 | 500 | 503,
  );
});

app.route("/", authApi);

app.get("/health", (context) => context.json(healthResponse));

app.get("/ready", async (context) => {
  if (!context.env.DB) {
    return context.json(
      { status: "not_ready", reason: "database_unavailable" },
      503,
    );
  }

  try {
    await checkDatabaseHealth(context.env.DB);
  } catch {
    return context.json(
      { status: "not_ready", reason: "database_unavailable" },
      503,
    );
  }

  return context.json({ status: "ready" });
});

function isApiPath(pathname: string): boolean {
  return [
    "/auth",
    "/workspaces",
    "/workflows",
    "/triggers",
    "/events",
    "/api-keys",
    "/health",
    "/ready",
  ].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

const worker: ExportedHandler<Env["Bindings"], WorkflowJobMessage> = {
  async fetch(request, env, executionContext) {
    const response = await app.fetch(request, env, executionContext);
    const pathname = new URL(request.url).pathname;
    if (
      response.status !== 404 ||
      isApiPath(pathname) ||
      !env.ASSETS ||
      !["GET", "HEAD"].includes(request.method)
    ) {
      return response;
    }
    return securityHeaders(await env.ASSETS.fetch(request));
  },
  queue(batch, env) {
    return queueHandler(batch, env);
  },
  scheduled(_event, env, executionContext) {
    if (!env.DB) {
      console.error(JSON.stringify({ event: "event_x.cron_database_missing" }));
      return;
    }

    const database = env.DB;
    const tasks: Promise<unknown>[] = [
      processDueEventReminders(
        { DB: database, TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN },
        100,
      ),
    ];

    if (env.WORKFLOW_QUEUE) {
      tasks.push(
        recoverExpiredWorkflowJobs(database, env.WORKFLOW_QUEUE, 100),
        processDueScheduledTriggers(
          { DB: database, WORKFLOW_QUEUE: env.WORKFLOW_QUEUE },
          100,
        ),
      );
    } else {
      console.error(
        JSON.stringify({
          event: "workflow.outbox.queue_missing",
          event_x_reminders: "still_running",
        }),
      );
    }

    executionContext.waitUntil(Promise.all(tasks));
  },
};

export default Object.assign(worker, { request: app.request.bind(app) });
