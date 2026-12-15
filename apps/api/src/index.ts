import { healthResponse } from "@openpilot/core";
import { checkDatabaseHealth } from "@openpilot/database";
import {
  recoverExpiredWorkflowJobs,
  type WorkflowJobMessage,
} from "@openpilot/automation-engine/durable";
import { Hono } from "hono";
import { createWorkflowQueueHandler } from "./queue";
import { pluginRegistry } from "./workflows";

interface Env {
  Bindings: {
    DB?: D1Database;
    WORKFLOW_QUEUE?: Queue<WorkflowJobMessage>;
  };
}

export const app = new Hono<Env>();
const queueHandler = createWorkflowQueueHandler(pluginRegistry);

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

const worker: ExportedHandler<Env["Bindings"], WorkflowJobMessage> = {
  fetch(request, env, executionContext) {
    return app.fetch(request, env, executionContext);
  },
  queue(batch, env) {
    return queueHandler(batch, env);
  },
  scheduled(_event, env, executionContext) {
    if (!env.DB || !env.WORKFLOW_QUEUE) {
      console.error(
        JSON.stringify({ event: "workflow.outbox.binding_missing" }),
      );
      return;
    }

    const database = env.DB;
    const queue = env.WORKFLOW_QUEUE;
    executionContext.waitUntil(
      recoverExpiredWorkflowJobs(database, queue, 100),
    );
  },
};

export default Object.assign(worker, { request: app.request.bind(app) });
