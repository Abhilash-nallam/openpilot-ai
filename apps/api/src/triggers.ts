import { sha256, randomSecret } from "./auth";
import {
  createDurableWorkflow,
  type WorkflowJobMessage,
} from "@openpilot/automation-engine/durable";
import { pluginRegistry } from "./workflows";
import { handleEventReminderMessage } from "./event-reminders";

export interface TriggerEnvironment {
  readonly DB?: D1Database;
  readonly WORKFLOW_QUEUE?: Queue<WorkflowJobMessage>;
}
interface TriggerRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  created_by_user_id: string;
  trigger_type: "webhook" | "schedule" | "app_event";
  event_name: string | null;
  secret_hash: string | null;
  interval_minutes: number | null;
  next_run_at: string | null;
}
type TriggerOwner = Pick<
  TriggerRow,
  "id" | "tenant_id" | "workflow_id" | "created_by_user_id"
>;
const eventNamePattern = /^[a-z][a-z0-9_.:-]{1,99}$/;

export function validateEventName(value: unknown): value is string {
  return typeof value === "string" && eventNamePattern.test(value);
}

export async function createTriggerRun(
  env: TriggerEnvironment,
  trigger: TriggerOwner,
  eventId: string,
  eventPayload: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  if (!env.DB || !env.WORKFLOW_QUEUE)
    throw new Error("Workflow bindings are unavailable.");
  await createDurableWorkflow({
    database: env.DB,
    queue: env.WORKFLOW_QUEUE,
    registry: pluginRegistry,
    tenantId: trigger.tenant_id,
    userId: trigger.created_by_user_id,
    requestId: `trigger:${trigger.id}`,
    workflowId: trigger.workflow_id,
    idempotencyKey: `trigger:${trigger.id}:${eventId}`,
    eventPayload,
  });
}

export async function dispatchNamedEvent(
  env: TriggerEnvironment,
  tenantId: string,
  eventName: string,
  eventId: string,
  payload: Record<string, unknown>,
  triggerType: "app_event",
): Promise<number> {
  if (!env.DB || !env.WORKFLOW_QUEUE)
    throw new Error("Workflow bindings are unavailable.");
  if (!validateEventName(eventName)) throw new Error("Event name is invalid.");
  const rows = await env.DB.prepare(
    `SELECT id, tenant_id, workflow_id, created_by_user_id
     FROM workflow_triggers
     WHERE tenant_id = ? AND trigger_type = ? AND event_name = ? AND enabled = 1`,
  )
    .bind(tenantId, triggerType, eventName)
    .all<TriggerOwner>();
  let started = 0;
  for (const trigger of rows.results) {
    await createTriggerRun(env, trigger, eventId, payload);
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE workflow_triggers SET last_fired_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?",
    )
      .bind(now, now, tenantId, trigger.id)
      .run();
    started += 1;
  }
  return started;
}

export async function handleWebhookEvent(
  env: TriggerEnvironment,
  triggerId: string,
  request: Request,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!env.DB || !env.WORKFLOW_QUEUE)
    return { status: 503, body: { error: "workflow_bindings_unavailable" } };
  const token = request.headers
    .get("Authorization")
    ?.replace(/^Bearer\s+/i, "")
    .trim();
  if (!token || token.length > 256)
    return { status: 401, body: { error: "unauthorized" } };
  const trigger = await env.DB.prepare(
    `SELECT id, tenant_id, workflow_id, created_by_user_id, secret_hash
     FROM workflow_triggers WHERE id = ? AND trigger_type = 'webhook' AND enabled = 1`,
  )
    .bind(triggerId)
    .first<TriggerOwner & { secret_hash: string | null }>();
  if (
    !trigger?.secret_hash ||
    !(await constantTimeEqual(await sha256(token), trigger.secret_hash))
  ) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: 400, body: { error: "invalid_event_payload" } };
  }
  const body = payload as Record<string, unknown>;
  const eventName =
    typeof body.event === "string"
      ? body.event
      : typeof body.type === "string"
        ? body.type
        : null;
  const configured = await env.DB.prepare(
    "SELECT event_name FROM workflow_triggers WHERE id = ?",
  )
    .bind(triggerId)
    .first<{ event_name: string | null }>();
  if (
    eventName &&
    configured?.event_name &&
    eventName !== configured.event_name
  ) {
    return { status: 202, body: { accepted: true, ignored: true } };
  }
  const eventId =
    request.headers.get("Idempotency-Key")?.trim() || crypto.randomUUID();
  if (eventId.length > 200)
    return { status: 400, body: { error: "invalid_idempotency_key" } };
  try {
    await createTriggerRun(env, trigger, eventId, body);
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE workflow_triggers SET last_fired_at = ?, updated_at = ? WHERE id = ?",
    )
      .bind(now, now, triggerId)
      .run();
    return { status: 202, body: { accepted: true, triggerId, eventId } };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "workflow.trigger.dispatch_failed",
        trigger_id: triggerId,
        workflow_id: trigger.workflow_id,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    const message = error instanceof Error ? error.message : "";
    const safeReason =
      message === "Workflow was not found." ||
      message === "Workflow definition is invalid." ||
      message === "Stored workflow definition is invalid." ||
      message === "Workflow run could not be created." ||
      message === "Workflow run was not found." ||
      message === "Workflow execution context is invalid." ||
      message === "Workflow bindings are unavailable."
        ? message
        : message.startsWith('Unknown action "') ||
            message.startsWith("Input for step ")
          ? message
          : "The workflow could not be queued.";
    return {
      status: 500,
      body: { error: "workflow_dispatch_failed", reason: safeReason },
    };
  }
}

export interface TelegramTriggerEnvironment extends TriggerEnvironment {
  readonly TELEGRAM_BOT_TOKEN?: string;
  readonly TELEGRAM_WEBHOOK_SECRET?: string;
  readonly TELEGRAM_TRIGGER_ID?: string;
}

export async function handleTelegramUpdate(
  env: TelegramTriggerEnvironment,
  request: Request,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!env.DB || !env.WORKFLOW_QUEUE)
    return { status: 503, body: { error: "workflow_bindings_unavailable" } };
  const suppliedSecret =
    request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (
    !env.TELEGRAM_WEBHOOK_SECRET ||
    suppliedSecret.length > 256 ||
    !(await constantTimeEqual(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET))
  ) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (contentLength > 64 * 1024)
    return { status: 413, body: { error: "payload_too_large" } };
  let update: unknown;
  try {
    update = await request.json();
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  if (!update || typeof update !== "object" || Array.isArray(update))
    return { status: 400, body: { error: "invalid_update" } };
  const body = update as Record<string, unknown>;
  const message =
    body.message &&
    typeof body.message === "object" &&
    !Array.isArray(body.message)
      ? (body.message as Record<string, unknown>)
      : null;
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  const chat =
    message?.chat &&
    typeof message.chat === "object" &&
    !Array.isArray(message.chat)
      ? (message.chat as Record<string, unknown>)
      : null;
  const sender =
    message?.from &&
    typeof message.from === "object" &&
    !Array.isArray(message.from)
      ? (message.from as Record<string, unknown>)
      : null;
  const updateId = body.update_id;
  if (
    typeof updateId !== "number" ||
    !Number.isSafeInteger(updateId) ||
    !text ||
    !chat ||
    (typeof chat.id !== "number" && typeof chat.id !== "string")
  )
    return { status: 200, body: { ok: true, ignored: true } };
  if (text.length > 4096)
    return {
      status: 200,
      body: { ok: true, ignored: true, reason: "message_too_long" },
    };
  const chatId = String(chat.id);
  if (await handleEventReminderMessage(env, chatId, text)) {
    return { status: 200, body: { ok: true, eventX: true, updateId } };
  }
  await handleEventReminderMessage(env, chatId, "/help");
  return { status: 200, body: { ok: true, eventX: true, updateId } };
  const triggerId = env.TELEGRAM_TRIGGER_ID;
  if (!triggerId)
    return { status: 503, body: { error: "telegram_trigger_not_configured" } };
  const trigger = await env.DB.prepare(
    `SELECT id, tenant_id, workflow_id, created_by_user_id
     FROM workflow_triggers
     WHERE id = ? AND trigger_type = 'webhook' AND enabled = 1`,
  )
    .bind(triggerId)
    .first<TriggerOwner>();
  if (!trigger)
    return { status: 404, body: { error: "telegram_trigger_not_found" } };
  try {
    await createTriggerRun(env, trigger, `telegram-update:${updateId}`, {
      event: "message.received",
      message: text,
      source: "telegram",
      telegram: {
        chatId: String(chat.id),
        userId: sender?.id === undefined ? null : String(sender.id),
        username: typeof sender?.username === "string" ? sender.username : null,
        messageId:
          message?.message_id === undefined ? null : String(message.message_id),
      },
    });
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE workflow_triggers SET last_fired_at = ?, updated_at = ? WHERE id = ?",
    )
      .bind(now, now, triggerId)
      .run();
    return { status: 202, body: { ok: true, accepted: true, updateId } };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "telegram.trigger.dispatch_failed",
        trigger_id: triggerId,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return { status: 500, body: { error: "workflow_dispatch_failed" } };
  }
}

export async function processDueScheduledTriggers(
  env: TriggerEnvironment,
  limit = 50,
): Promise<number> {
  if (!env.DB || !env.WORKFLOW_QUEUE) return 0;
  const nowIso = new Date().toISOString();
  const due = await env.DB.prepare(
    `SELECT id, tenant_id, workflow_id, created_by_user_id, interval_minutes, next_run_at
     FROM workflow_triggers
     WHERE enabled = 1 AND trigger_type = 'schedule' AND next_run_at <= ?
     ORDER BY next_run_at LIMIT ?`,
  )
    .bind(nowIso, Math.min(Math.max(Math.trunc(limit), 1), 100))
    .all<TriggerRow>();
  let started = 0;
  for (const trigger of due.results) {
    const scheduledFor = trigger.next_run_at ?? nowIso;
    const next = trigger.interval_minutes
      ? new Date(
          new Date(scheduledFor).getTime() + trigger.interval_minutes * 60_000,
        ).toISOString()
      : null;
    const claimed = await env.DB.prepare(
      `UPDATE workflow_triggers
       SET next_run_at = ?, enabled = ?, last_fired_at = ?, updated_at = ?
       WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
    )
      .bind(
        next,
        next === null ? 0 : 1,
        nowIso,
        nowIso,
        trigger.id,
        scheduledFor,
      )
      .run();
    if (claimed.meta.changes === 0) continue;
    try {
      await createTriggerRun(env, trigger, `schedule:${scheduledFor}`, {
        scheduledFor,
        triggerId: trigger.id,
      });
      started += 1;
    } catch {
      await env.DB.prepare(
        `UPDATE workflow_triggers
         SET next_run_at = ?, enabled = 1, last_fired_at = NULL, updated_at = ?
         WHERE id = ? AND last_fired_at = ? AND next_run_at IS ?`,
      )
        .bind(scheduledFor, new Date().toISOString(), trigger.id, nowIso, next)
        .run();
    }
  }
  return started;
}

export function createWebhookSecret(): string {
  return randomSecret(32);
}

async function constantTimeEqual(
  left: string,
  right: string,
): Promise<boolean> {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++)
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}
