import { healthResponse } from "@openpilot/core";
import { checkDatabaseHealth } from "@openpilot/database";
import { Hono } from "hono";

interface Env {
  Bindings: {
    DB?: D1Database;
  };
}

export const app = new Hono<Env>();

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

export default app;
