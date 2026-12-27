import { z } from "zod";
import {
  executeNativeAction,
  PluginRegistry,
  type ActionExecutionContext,
} from "@openpilot/plugin-sdk";
import {
  WorkflowDefinitionSchema,
  WorkflowExecutor,
  type WorkflowActor,
} from "./index";

export const WorkflowJobMessageSchema = z
  .object({
    version: z.literal(1),
    tenantId: z.string().min(1),
    runId: z.string().min(1),
    jobId: z.string().min(1),
  })
  .strict();

export type WorkflowJobMessage = z.infer<typeof WorkflowJobMessageSchema>;

export interface WorkflowQueueProducer {
  send(
    message: WorkflowJobMessage,
    options?: { readonly delaySeconds?: number },
  ): Promise<unknown>;
}

export interface StructuredWorkflowLogger {
  info(fields: Readonly<Record<string, string | number | boolean>>): void;
  warn(fields: Readonly<Record<string, string | number | boolean>>): void;
  error(fields: Readonly<Record<string, string | number | boolean>>): void;
}

export interface CreateDurableWorkflowInput {
  readonly database: D1Database;
  readonly queue: WorkflowQueueProducer;
  readonly registry: PluginRegistry;
  readonly tenantId: string;
  readonly userId: string;
  readonly workflowId: string;
  readonly requestId: string;
  readonly idempotencyKey?: string;
  readonly eventPayload?: Readonly<Record<string, unknown>>;
  readonly logger?: StructuredWorkflowLogger;
}

export interface DurableWorkflowRun {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly status: string;
  readonly currentStepIndex: number;
  readonly idempotencyKey: string;
}

interface QueueJobRow {
  id: string;
  tenant_id: string;
  workflow_run_id: string;
  step_index: number;
  status: string;
  attempt_count: number;
  lease_expires_at: string | null;
}

interface RunRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  owner_user_id: string;
  actor_user_id: string;
  definition_json: string;
  status: string;
  current_step_index: number;
  cancel_requested_at: string | null;
  input_context_json: string;
}

interface DurableStep {
  id: string;
  pluginId: string;
  actionId: string;
  input: Record<string, unknown>;
  condition?: {
    stepId: string;
    outputPath: string;
    equals: string | number | boolean | null;
  };
}

const activeStatuses = ["PENDING", "RUNNING", "WAITING_APPROVAL"] as const;
const leaseDurationMs = 120_000;

export class WorkflowQueueMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowQueueMessageError";
  }
}

export async function createDurableWorkflow(
  input: CreateDurableWorkflowInput,
): Promise<DurableWorkflowRun> {
  const {
    database,
    queue,
    registry,
    tenantId,
    userId,
    workflowId,
    requestId,
    logger,
  } = input;
  const idempotencyKey = input.idempotencyKey?.trim() || crypto.randomUUID();
  if (
    !tenantId ||
    !userId ||
    !requestId ||
    !workflowId ||
    idempotencyKey.length > 200
  ) {
    throw new Error("Workflow execution context is invalid.");
  }

  const membership = await database
    .prepare(
      "SELECT role FROM tenant_members WHERE tenant_id = ? AND user_id = ?",
    )
    .bind(tenantId, userId)
    .first<{ role: string }>();
  if (!membership) throw new Error("Workflow was not found.");

  const workflow = await database
    .prepare(
      "SELECT definition_json FROM workflows WHERE tenant_id = ? AND id = ?",
    )
    .bind(tenantId, workflowId)
    .first<{ definition_json: string }>();
  if (!workflow) throw new Error("Workflow was not found.");

  let definition: unknown;
  try {
    definition = JSON.parse(workflow.definition_json);
  } catch {
    throw new Error("Stored workflow definition is invalid.");
  }
  new WorkflowExecutor(registry).validate(definition);

  const runId = crypto.randomUUID();
  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `INSERT INTO workflow_runs
          (id, tenant_id, workflow_id, status, idempotency_key, input_context_json)
         VALUES (?, ?, ?, 'PENDING', ?, ?)
         ON CONFLICT(tenant_id, idempotency_key) DO NOTHING`,
      )
      .bind(
        runId,
        tenantId,
        workflowId,
        idempotencyKey,
        JSON.stringify(input.eventPayload ?? {}),
      ),
    database
      .prepare(
        `INSERT INTO workflow_run_actors (tenant_id, workflow_run_id, user_id)
         SELECT tenant_id, id, ? FROM workflow_runs
         WHERE tenant_id = ? AND idempotency_key = ? AND workflow_id = ?
         ON CONFLICT(tenant_id, workflow_run_id) DO NOTHING`,
      )
      .bind(userId, tenantId, idempotencyKey, workflowId),
    database
      .prepare(
        `INSERT INTO workflow_queue_jobs
          (id, tenant_id, workflow_run_id, step_index, job_type,
           idempotency_key, status, available_at)
         SELECT id || ':step:0', tenant_id, id, 0, 'execute',
                id || ':step:0', 'PENDING', ?
         FROM workflow_runs
          WHERE tenant_id = ? AND idempotency_key = ? AND workflow_id = ?
         ON CONFLICT(tenant_id, idempotency_key) DO NOTHING`,
      )
      .bind(now, tenantId, idempotencyKey, workflowId),
    createCreatedEventStatement(
      database,
      tenantId,
      runId,
      userId,
      { workflowId },
      idempotencyKey,
    ),
  ]);

  const run = await database
    .prepare(
      `SELECT r.id, r.tenant_id, r.workflow_id, r.status, r.current_step_index,
            r.idempotency_key, a.user_id AS actor_user_id
     FROM workflow_runs r
     JOIN workflow_run_actors a
       ON a.tenant_id = r.tenant_id AND a.workflow_run_id = r.id
     WHERE r.tenant_id = ? AND r.idempotency_key = ?`,
    )
    .bind(tenantId, idempotencyKey)
    .first<{
      id: string;
      tenant_id: string;
      workflow_id: string;
      status: string;
      current_step_index: number;
      idempotency_key: string;
      actor_user_id: string;
    }>();
  if (!run) throw new Error("Workflow run could not be created.");
  if (run.workflow_id !== workflowId || run.actor_user_id !== userId) {
    throw new Error("Workflow run was not found.");
  }

  const outboxJob = await database
    .prepare(
      `SELECT id FROM workflow_queue_jobs
       WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = 0`,
    )
    .bind(tenantId, run.id)
    .first<{ id: string }>();
  if (outboxJob) {
    await dispatchWorkflowOutbox(database, queue, 1, logger, tenantId);
  }

  log(logger, "info", {
    event: "workflow.run.created",
    tenant_id: tenantId,
    run_id: run.id,
    workflow_id: workflowId,
    request_id: requestId,
  });
  return toDurableRun(run);
}

export async function dispatchWorkflowOutbox(
  database: D1Database,
  queue: WorkflowQueueProducer,
  limit = 20,
  logger?: StructuredWorkflowLogger,
  tenantId?: string,
): Promise<number> {
  const now = new Date();
  const nowIso = now.toISOString();
  const query = `SELECT id, tenant_id, workflow_run_id, step_index, status,
                        attempt_count, lease_expires_at
                 FROM workflow_queue_jobs
                 WHERE ((status = 'PENDING' AND available_at <= ?)
                    OR (status = 'ENQUEUING' AND lease_expires_at <= ?))`;
  const statement = tenantId
    ? database
        .prepare(`${query} AND tenant_id = ? ORDER BY available_at LIMIT ?`)
        .bind(
          nowIso,
          nowIso,
          tenantId,
          Math.min(Math.max(Math.trunc(limit), 1), 100),
        )
    : database
        .prepare(`${query} ORDER BY available_at LIMIT ?`)
        .bind(nowIso, nowIso, Math.min(Math.max(Math.trunc(limit), 1), 100));
  const rows = await statement.all<QueueJobRow>();

  let enqueued = 0;
  for (const job of rows.results) {
    const lease = new Date(now.getTime() + leaseDurationMs).toISOString();
    const claimed = await database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'ENQUEUING', attempt_count = attempt_count + 1,
             lease_expires_at = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?
           AND ((status = 'PENDING' AND available_at <= ?)
             OR (status = 'ENQUEUING' AND lease_expires_at <= ?))`,
      )
      .bind(lease, nowIso, job.tenant_id, job.id, nowIso, nowIso)
      .run();
    if (claimed.meta.changes === 0) continue;

    try {
      await queue.send({
        version: 1,
        tenantId: job.tenant_id,
        runId: job.workflow_run_id,
        jobId: job.id,
      });
      await database
        .prepare(
          `UPDATE workflow_queue_jobs
           SET status = 'ENQUEUED', lease_expires_at = NULL, updated_at = ?
           WHERE tenant_id = ? AND id = ? AND status = 'ENQUEUING'`,
        )
        .bind(new Date().toISOString(), job.tenant_id, job.id)
        .run();
      enqueued += 1;
      log(logger, "info", {
        event: "workflow.job.enqueued",
        tenant_id: job.tenant_id,
        run_id: job.workflow_run_id,
        job_id: job.id,
      });
    } catch {
      const retryAt = new Date(
        Date.now() + retryDelaySeconds(job.attempt_count + 1) * 1000,
      ).toISOString();
      await database
        .prepare(
          `UPDATE workflow_queue_jobs
           SET status = 'PENDING', available_at = ?, lease_expires_at = NULL,
               last_error = 'Queue publish failed', updated_at = ?
           WHERE tenant_id = ? AND id = ? AND status = 'ENQUEUING'`,
        )
        .bind(retryAt, new Date().toISOString(), job.tenant_id, job.id)
        .run();
      log(logger, "warn", {
        event: "workflow.job.publish_failed",
        tenant_id: job.tenant_id,
        run_id: job.workflow_run_id,
        job_id: job.id,
      });
    }
  }
  return enqueued;
}

export async function recoverExpiredWorkflowJobs(
  database: D1Database,
  queue: WorkflowQueueProducer,
  limit = 100,
  logger?: StructuredWorkflowLogger,
): Promise<number> {
  const now = new Date().toISOString();
  const recovery = await database
    .prepare(
      `UPDATE workflow_queue_jobs
       SET status = 'PENDING', available_at = ?, lease_expires_at = NULL,
           last_error = 'Recovered after worker lease expired', updated_at = ?
       WHERE status = 'PROCESSING' AND lease_expires_at <= ?
         AND EXISTS (
           SELECT 1 FROM workflow_runs
           WHERE workflow_runs.tenant_id = workflow_queue_jobs.tenant_id
             AND workflow_runs.id = workflow_queue_jobs.workflow_run_id
             AND workflow_runs.status IN ('PENDING', 'RUNNING')
         )`,
    )
    .bind(now, now, now)
    .run();

  await database
    .prepare(
      `UPDATE workflow_runs
       SET lease_expires_at = NULL, updated_at = ?
       WHERE status = 'RUNNING' AND lease_expires_at <= ?`,
    )
    .bind(now, now)
    .run();

  const enqueued = await dispatchWorkflowOutbox(database, queue, limit, logger);
  if (recovery.meta.changes > 0) {
    log(logger, "warn", {
      event: "workflow.jobs.recovered",
      recovered_count: recovery.meta.changes,
      enqueued_count: enqueued,
    });
  }
  return enqueued;
}

export async function processWorkflowJob(
  database: D1Database,
  registry: PluginRegistry,
  queue: WorkflowQueueProducer,
  messageInput: unknown,
  logger?: StructuredWorkflowLogger,
  runtime?: Readonly<Record<string, unknown>>,
): Promise<"processed" | "duplicate" | "busy" | "invalid"> {
  const parsedMessage = WorkflowJobMessageSchema.safeParse(messageInput);
  if (!parsedMessage.success) return "invalid";
  const message = parsedMessage.data;
  const job = await database
    .prepare(
      `SELECT id, tenant_id, workflow_run_id, step_index, status,
              attempt_count, lease_expires_at
       FROM workflow_queue_jobs
       WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
    )
    .bind(message.tenantId, message.runId, message.jobId)
    .first<QueueJobRow>();
  if (!job) return "invalid";
  if (job.status === "COMPLETED" || job.status === "FAILED") {
    log(logger, "info", {
      event: "workflow.job.duplicate",
      tenant_id: job.tenant_id,
      run_id: job.workflow_run_id,
      job_id: job.id,
    });
    return "duplicate";
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const lease = new Date(now.getTime() + leaseDurationMs).toISOString();
  const claimed = await database
    .prepare(
      `UPDATE workflow_queue_jobs
       SET status = 'PROCESSING', attempt_count = attempt_count + 1,
           lease_expires_at = ?, updated_at = ?
       WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?
         AND (status IN ('PENDING', 'ENQUEUING', 'ENQUEUED')
           OR (status = 'PROCESSING' AND lease_expires_at <= ?))`,
    )
    .bind(lease, nowIso, message.tenantId, message.runId, message.jobId, nowIso)
    .run();
  if (claimed.meta.changes === 0) {
    const current = await database
      .prepare(
        `SELECT status, lease_expires_at FROM workflow_queue_jobs
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
      )
      .bind(message.tenantId, message.runId, message.jobId)
      .first<{ status: string; lease_expires_at: string | null }>();
    if (current?.status === "PROCESSING") return "busy";
    return "duplicate";
  }

  const run = await database
    .prepare(
      `SELECT r.id, r.tenant_id, r.workflow_id, w.owner_user_id,
              a.user_id AS actor_user_id,
              w.definition_json, r.status, r.current_step_index,
              r.cancel_requested_at, r.input_context_json
       FROM workflow_runs r
       JOIN workflows w ON w.tenant_id = r.tenant_id AND w.id = r.workflow_id
       JOIN workflow_run_actors a
         ON a.tenant_id = r.tenant_id AND a.workflow_run_id = r.id
       WHERE r.tenant_id = ? AND r.id = ?`,
    )
    .bind(message.tenantId, message.runId)
    .first<RunRow>();
  if (!run) {
    await markQueueJobFailed(
      database,
      job.tenant_id,
      job.workflow_run_id,
      job.id,
      "Workflow run was not found.",
      logger,
    );
    return "duplicate";
  }

  if (
    run.status === "COMPLETED" ||
    run.status === "FAILED" ||
    run.status === "CANCELLED"
  ) {
    await completeQueueJob(
      database,
      job.tenant_id,
      job.workflow_run_id,
      job.id,
    );
    return "duplicate";
  }
  if (run.cancel_requested_at || run.status === "CANCELLED") {
    await cancelRunFromQueue(database, run, job);
    return "processed";
  }
  if (run.status === "WAITING_APPROVAL") {
    await completeQueueJob(
      database,
      job.tenant_id,
      job.workflow_run_id,
      job.id,
    );
    return "duplicate";
  }
  if (job.step_index !== run.current_step_index) {
    if (job.step_index < run.current_step_index) {
      await completeQueueJob(
        database,
        job.tenant_id,
        job.workflow_run_id,
        job.id,
      );
      return "duplicate";
    }
    return "busy";
  }

  const activationTime = new Date().toISOString();
  const activated = await database
    .prepare(
      `UPDATE workflow_runs
       SET status = 'RUNNING', started_at = COALESCE(started_at, ?),
           lease_expires_at = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ? AND current_step_index = ?
         AND status IN ('PENDING', 'RUNNING') AND cancel_requested_at IS NULL`,
    )
    .bind(
      activationTime,
      new Date(Date.now() + leaseDurationMs).toISOString(),
      activationTime,
      run.tenant_id,
      run.id,
      job.step_index,
    )
    .run();
  if (activated.meta.changes === 0) {
    const currentRun = await database
      .prepare(
        `SELECT r.id, r.tenant_id, r.workflow_id, w.owner_user_id,
                a.user_id AS actor_user_id,
                w.definition_json, r.status, r.current_step_index,
                r.cancel_requested_at, r.input_context_json
         FROM workflow_runs r
         JOIN workflows w ON w.tenant_id = r.tenant_id AND w.id = r.workflow_id
         JOIN workflow_run_actors a
           ON a.tenant_id = r.tenant_id AND a.workflow_run_id = r.id
         WHERE r.tenant_id = ? AND r.id = ?`,
      )
      .bind(run.tenant_id, run.id)
      .first<RunRow>();
    if (currentRun?.cancel_requested_at) {
      await cancelRunFromQueue(database, currentRun, job);
    } else {
      await completeQueueJob(
        database,
        job.tenant_id,
        job.workflow_run_id,
        job.id,
      );
    }
    return "duplicate";
  }
  run.status = "RUNNING";

  const definitionParse = parseDefinition(run.definition_json, registry);
  if (!definitionParse.success) {
    await failRun(
      database,
      run,
      job,
      "Stored workflow definition is invalid.",
      logger,
    );
    return "processed";
  }
  const step = definitionParse.data.steps[job.step_index] as
    DurableStep | undefined;
  if (!step) {
    await failRun(database, run, job, "Workflow step was not found.", logger);
    return "processed";
  }

  const registered = registry.getAction(step.pluginId, step.actionId);
  if (!registered) {
    await failRun(
      database,
      run,
      job,
      "Workflow action is not registered.",
      logger,
    );
    return "processed";
  }
  const action = registered.action;
  const permissions = await database
    .prepare(
      `SELECT permission FROM plugin_permissions
       WHERE tenant_id = ? AND user_id = ? AND plugin_id = ?`,
    )
    .bind(run.tenant_id, run.actor_user_id, step.pluginId)
    .all<{ permission: string }>();
  const grantedPermissions = new Set(
    permissions.results.map((row) => row.permission),
  );
  if (
    action.requiredPermissions.some(
      (permission) => !grantedPermissions.has(permission),
    )
  ) {
    await failRun(
      database,
      run,
      job,
      "Required action permission was not granted.",
      logger,
    );
    return "processed";
  }

  const outputs = await loadCompletedOutputs(database, run.tenant_id, run.id);
  if (step.condition && !conditionMatches(step.condition, outputs)) {
    await persistSkippedStep(database, run, job, step, logger);
    await dispatchWorkflowOutbox(database, queue, 1, logger, run.tenant_id);
    return "processed";
  }

  const approval =
    action.approvalPolicy === "always"
      ? await database
          .prepare(
            `SELECT id FROM pending_approvals
           WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = ?
             AND status = 'approved'
           ORDER BY decided_at DESC LIMIT 1`,
          )
          .bind(run.tenant_id, run.id, job.step_index)
          .first<{ id: string }>()
      : undefined;
  if (action.approvalPolicy === "always" && !approval) {
    await pauseForApproval(database, run, job, step, userIdFrom(run), logger);
    return "processed";
  }

  const eventContext = parseEventContext(run.input_context_json);
  const resolvedInput = resolveEventTemplates(step.input, eventContext);
  if (!action.inputSchema.safeParse(resolvedInput).success) {
    await failRun(
      database,
      run,
      job,
      "Event data did not match the action input schema.",
      logger,
    );
    return "processed";
  }

  const stepId = `${run.id}:step:${job.step_index}`;
  const actionIdempotencyKey = `${run.tenant_id}:${run.id}:${job.step_index}`;
  const startedAt = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `INSERT INTO workflow_steps
          (id, tenant_id, workflow_run_id, step_index, status, input_json,
           step_key, plugin_id, action_id, idempotency_key, attempt_count, started_at,
           updated_at)
         VALUES (?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(workflow_run_id, step_index) DO UPDATE SET
           status = 'RUNNING', step_key = excluded.step_key,
           plugin_id = excluded.plugin_id,
           action_id = excluded.action_id,
           idempotency_key = excluded.idempotency_key,
           skipped = 0,
           attempt_count = workflow_steps.attempt_count + 1,
           started_at = COALESCE(workflow_steps.started_at, excluded.started_at),
           error_message = NULL, updated_at = excluded.updated_at
         WHERE workflow_steps.tenant_id = excluded.tenant_id
           AND workflow_steps.status != 'COMPLETED'`,
      )
      .bind(
        stepId,
        run.tenant_id,
        run.id,
        job.step_index,
        JSON.stringify(step.input),
        step.id,
        step.pluginId,
        step.actionId,
        actionIdempotencyKey,
        startedAt,
        startedAt,
      ),
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = 'RUNNING', started_at = COALESCE(started_at, ?),
             lease_expires_at = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND current_step_index = ?
           AND status IN ('PENDING', 'RUNNING')`,
      )
      .bind(startedAt, lease, startedAt, run.tenant_id, run.id, job.step_index),
  ]);

  const actionContext: ActionExecutionContext = {
    tenantId: run.tenant_id,
    userId: run.actor_user_id,
    requestId: `queue:${job.id}`,
    idempotencyKey: actionIdempotencyKey,
    signal: AbortSignal.timeout(110_000),
    runtime,
  };
  let output: unknown;
  try {
    output = await executeNativeAction(action, resolvedInput, actionContext);
  } catch (error) {
    const original =
      error instanceof Error ? error : new Error("Unknown action error");
    const safeName = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(original.name)
      ? original.name
      : "ActionError";
    const safeMessage = original.message
      .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "[redacted]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
      .slice(0, 180);
    log(logger, "error", {
      event: "workflow.step.action_failed",
      tenant_id: run.tenant_id,
      run_id: run.id,
      step_id: step.id,
      error_name: safeName,
      error_message: safeMessage || "No error message provided.",
    });
    await markStepAttemptFailed(database, run, job, step, logger);
    throw new Error("Workflow action failed and will be retried.");
  }

  await persistCompletedStep(database, run, job, step, output, logger);
  await dispatchWorkflowOutbox(database, queue, 1, logger, run.tenant_id);
  return "processed";
}

export async function approveDurableWorkflow(
  database: D1Database,
  queue: WorkflowQueueProducer,
  input: {
    tenantId: string;
    approvalId: string;
    userId: string;
    decision: "approved" | "rejected";
    logger?: StructuredWorkflowLogger;
  },
): Promise<void> {
  const { tenantId, approvalId, userId, decision, logger } = input;
  const member = await database
    .prepare(
      `SELECT role FROM tenant_members
       WHERE tenant_id = ? AND user_id = ? AND role IN ('owner', 'admin')`,
    )
    .bind(tenantId, userId)
    .first<{ role: string }>();
  if (!member) throw new Error("Approval permission is required.");

  const approval = await database
    .prepare(
      `SELECT workflow_run_id, step_index, status
       FROM pending_approvals
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(tenantId, approvalId)
    .first<{ workflow_run_id: string; step_index: number; status: string }>();
  if (!approval) throw new Error("Approval was not found.");
  if (approval.status !== "pending") {
    if (approval.status === decision) return;
    throw new Error("Approval has already been decided.");
  }

  const now = new Date().toISOString();
  const approved = decision === "approved";
  const jobId = `${approval.workflow_run_id}:step:${approval.step_index}:approval:${approvalId}`;
  await database.batch([
    database
      .prepare(
        `UPDATE pending_approvals
         SET status = ?, decision_by_user_id = ?, decided_at = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'pending'`,
      )
      .bind(decision, userId, now, now, tenantId, approvalId),
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = ?, cancel_requested_at = CASE WHEN ? = 1 THEN cancel_requested_at ELSE ? END,
             completed_at = CASE WHEN ? = 1 THEN completed_at ELSE ? END,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'WAITING_APPROVAL'
           AND EXISTS (
             SELECT 1 FROM pending_approvals
             WHERE tenant_id = ? AND id = ? AND status = ?
               AND decision_by_user_id = ?
           )`,
      )
      .bind(
        approved ? "PENDING" : "CANCELLED",
        approved ? 1 : 0,
        approved ? null : now,
        approved ? 1 : 0,
        approved ? null : now,
        now,
        tenantId,
        approval.workflow_run_id,
        tenantId,
        approvalId,
        decision,
        userId,
      ),
    ...(approved
      ? [
          database
            .prepare(
              `INSERT INTO workflow_queue_jobs
                (id, tenant_id, workflow_run_id, step_index, job_type,
                 idempotency_key, status, available_at)
               SELECT ?, ?, id, ?, 'execute', ?, 'PENDING', ?
               FROM workflow_runs
               WHERE tenant_id = ? AND id = ? AND status = 'PENDING'
               ON CONFLICT(tenant_id, idempotency_key) DO NOTHING`,
            )
            .bind(
              jobId,
              tenantId,
              approval.step_index,
              jobId,
              now,
              tenantId,
              approval.workflow_run_id,
            ),
        ]
      : []),
    ...(!approved
      ? [
          database
            .prepare(
              `UPDATE workflow_steps
               SET status = 'CANCELLED', completed_at = ?, updated_at = ?
               WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = ?
                 AND status = 'WAITING_APPROVAL'`,
            )
            .bind(
              now,
              now,
              tenantId,
              approval.workflow_run_id,
              approval.step_index,
            ),
        ]
      : []),
    createEventStatement(
      database,
      tenantId,
      approval.workflow_run_id,
      approval.step_index,
      userId,
      approved ? "APPROVAL_GRANTED" : "APPROVAL_REJECTED",
      { approvalId },
    ),
  ]);

  if (approved) {
    await dispatchWorkflowOutbox(database, queue, 1, logger, tenantId);
  }
  log(logger, "info", {
    event: approved
      ? "workflow.approval.granted"
      : "workflow.approval.rejected",
    tenant_id: tenantId,
    run_id: approval.workflow_run_id,
    approval_id: approvalId,
  });
}

export async function requestWorkflowCancellation(
  database: D1Database,
  queue: WorkflowQueueProducer,
  tenantId: string,
  runId: string,
  userId: string,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  const run = await database
    .prepare(
      `UPDATE workflow_runs
       SET cancel_requested_at = ?, updated_at = ?,
           status = CASE WHEN status IN ('PENDING', 'WAITING_APPROVAL')
                         THEN 'CANCELLED' ELSE status END,
           completed_at = CASE WHEN status IN ('PENDING', 'WAITING_APPROVAL')
                               THEN ? ELSE completed_at END
       WHERE tenant_id = ? AND id = ?
         AND (
           EXISTS (
             SELECT 1 FROM workflows
             WHERE workflows.tenant_id = workflow_runs.tenant_id
               AND workflows.id = workflow_runs.workflow_id
               AND workflows.owner_user_id = ?
           )
           OR EXISTS (
             SELECT 1 FROM workflow_run_actors
             WHERE workflow_run_actors.tenant_id = workflow_runs.tenant_id
               AND workflow_run_actors.workflow_run_id = workflow_runs.id
               AND workflow_run_actors.user_id = ?
           )
         )
         AND status IN ('PENDING', 'RUNNING', 'WAITING_APPROVAL')
       RETURNING id, status`,
    )
    .bind(now, now, now, tenantId, runId, userId, userId)
    .first<{ id: string; status: string }>();
  if (!run) throw new Error("Workflow run was not found.");

  await database.batch([
    createEventStatement(
      database,
      tenantId,
      runId,
      null,
      userId,
      "CANCELLATION_REQUESTED",
      {},
    ),
    database
      .prepare(
        `UPDATE pending_approvals SET status = 'rejected', decision_by_user_id = ?,
           decided_at = ?, updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND status = 'pending'`,
      )
      .bind(userId, now, now, tenantId, runId),
    database
      .prepare(
        `UPDATE workflow_steps
         SET status = 'CANCELLED', completed_at = ?, updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ?
           AND status = 'WAITING_APPROVAL'`,
      )
      .bind(now, now, tenantId, runId),
  ]);

  if (run.status === "CANCELLED") {
    await database
      .prepare(
        `UPDATE workflow_queue_jobs SET status = 'COMPLETED',
           lease_expires_at = NULL, updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ?
           AND status IN ('PENDING', 'ENQUEUED', 'ENQUEUING')`,
      )
      .bind(now, tenantId, runId)
      .run();
  } else {
    await dispatchWorkflowOutbox(database, queue, 10, logger, tenantId);
  }
  log(logger, "info", {
    event: "workflow.cancellation.requested",
    tenant_id: tenantId,
    run_id: runId,
  });
}

export async function failDeadLetterWorkflowJob(
  database: D1Database,
  messageInput: unknown,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const parsedMessage = WorkflowJobMessageSchema.safeParse(messageInput);
  if (!parsedMessage.success) return;
  const { tenantId, runId, jobId } = parsedMessage.data;
  const job = await database
    .prepare(
      `SELECT step_index, status FROM workflow_queue_jobs
       WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
    )
    .bind(tenantId, runId, jobId)
    .first<{ step_index: number; status: string }>();
  if (!job || job.status === "COMPLETED" || job.status === "FAILED") return;

  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `UPDATE workflow_steps
         SET status = 'FAILED', error_message = 'Queue retries exhausted',
             completed_at = ?, updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = ?
           AND status != 'COMPLETED'`,
      )
      .bind(now, now, tenantId, runId, job.step_index),
    database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'FAILED', lease_expires_at = NULL,
             last_error = 'Queue retries exhausted', updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?
           AND status != 'COMPLETED'`,
      )
      .bind(now, tenantId, runId, jobId),
    database
      .prepare(
        `UPDATE workflow_runs SET status = 'FAILED',
           last_error = 'Workflow queue retries exhausted', completed_at = ?,
           lease_expires_at = NULL, updated_at = ?
         WHERE tenant_id = ? AND id = ?
           AND status IN ('PENDING', 'RUNNING')`,
      )
      .bind(now, now, tenantId, runId),
    createEventStatement(
      database,
      tenantId,
      runId,
      null,
      null,
      "QUEUE_RETRIES_EXHAUSTED",
      { jobId },
    ),
  ]);
  log(logger, "error", {
    event: "workflow.job.dead_lettered",
    tenant_id: tenantId,
    run_id: runId,
    job_id: jobId,
  });
}

async function persistSkippedStep(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
  step: DurableStep,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  const nextIndex = job.step_index + 1;
  const completed =
    nextIndex >=
    WorkflowDefinitionSchema.parse(JSON.parse(run.definition_json)).steps
      .length;
  const cancellation = await database
    .prepare(
      `SELECT cancel_requested_at FROM workflow_runs
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(run.tenant_id, run.id)
    .first<{ cancel_requested_at: string | null }>();
  const cancelled = Boolean(cancellation?.cancel_requested_at);
  const status = cancelled ? "CANCELLED" : completed ? "COMPLETED" : "RUNNING";
  const nextJobId = `${run.id}:step:${nextIndex}`;
  await database.batch([
    database
      .prepare(
        `INSERT INTO workflow_steps
          (id, tenant_id, workflow_run_id, step_index, status, input_json,
           step_key, plugin_id, action_id, idempotency_key, skipped,
           completed_at, updated_at)
         VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(workflow_run_id, step_index) DO UPDATE SET
           status = 'COMPLETED', skipped = 1,
           completed_at = excluded.completed_at,
           updated_at = excluded.updated_at
         WHERE workflow_steps.tenant_id = excluded.tenant_id
           AND workflow_steps.status != 'COMPLETED'`,
      )
      .bind(
        `${run.id}:step:${job.step_index}`,
        run.tenant_id,
        run.id,
        job.step_index,
        JSON.stringify(step.input),
        step.id,
        step.pluginId,
        step.actionId,
        `${run.tenant_id}:${run.id}:${job.step_index}`,
        now,
        now,
      ),
    database
      .prepare(
        `UPDATE workflow_runs
         SET current_step_index = ?, status = ?, completed_at = ?, updated_at = ?,
             lease_expires_at = NULL
         WHERE tenant_id = ? AND id = ? AND current_step_index = ?`,
      )
      .bind(
        nextIndex,
        status,
        status === "RUNNING" ? null : now,
        now,
        run.tenant_id,
        run.id,
        job.step_index,
      ),
    completeQueueJobStatement(database, run.tenant_id, run.id, job.id, now),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      run.actor_user_id,
      "STEP_SKIPPED",
      { stepId: step.id },
    ),
    ...(!cancelled && !completed
      ? [
          createOutboxJobStatement(
            database,
            run.tenant_id,
            run.id,
            nextIndex,
            nextJobId,
            now,
          ),
        ]
      : []),
  ]);
  log(logger, "info", {
    event: "workflow.step.skipped",
    tenant_id: run.tenant_id,
    run_id: run.id,
    step_id: step.id,
  });
}

async function pauseForApproval(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
  step: DurableStep,
  userId: string,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  const approvalId = crypto.randomUUID();
  const expiresAt = new Date(
    Date.now() + 7 * 24 * 60 * 60 * 1000,
  ).toISOString();
  await database.batch([
    database
      .prepare(
        `INSERT INTO workflow_steps
          (id, tenant_id, workflow_run_id, step_index, status, input_json,
           step_key, plugin_id, action_id, idempotency_key, updated_at)
         VALUES (?, ?, ?, ?, 'WAITING_APPROVAL', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_run_id, step_index) DO UPDATE SET
           status = 'WAITING_APPROVAL', updated_at = excluded.updated_at
         WHERE workflow_steps.tenant_id = excluded.tenant_id
           AND workflow_steps.status != 'COMPLETED'`,
      )
      .bind(
        `${run.id}:step:${job.step_index}`,
        run.tenant_id,
        run.id,
        job.step_index,
        JSON.stringify(step.input),
        step.id,
        step.pluginId,
        step.actionId,
        `${run.tenant_id}:${run.id}:${job.step_index}`,
        now,
      ),
    database
      .prepare(
        `INSERT INTO pending_approvals
          (id, tenant_id, workflow_run_id, requested_by_user_id, status,
           expires_at, step_index, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        approvalId,
        run.tenant_id,
        run.id,
        userId,
        expiresAt,
        job.step_index,
        now,
        now,
      ),
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = 'WAITING_APPROVAL', lease_expires_at = NULL, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND current_step_index = ?
           AND status = 'RUNNING'`,
      )
      .bind(now, run.tenant_id, run.id, job.step_index),
    completeQueueJobStatement(database, run.tenant_id, run.id, job.id, now),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      userId,
      "APPROVAL_REQUESTED",
      { stepId: step.id, pluginId: step.pluginId, actionId: step.actionId },
    ),
  ]);
  log(logger, "info", {
    event: "workflow.approval.requested",
    tenant_id: run.tenant_id,
    run_id: run.id,
    step_id: step.id,
  });
}

async function persistCompletedStep(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
  step: DurableStep,
  output: unknown,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  const nextIndex = job.step_index + 1;
  const definition = WorkflowDefinitionSchema.parse(
    JSON.parse(run.definition_json),
  );
  const completed = nextIndex >= definition.steps.length;
  const nextJobId = `${run.id}:step:${nextIndex}`;
  const cancel = await database
    .prepare(
      `SELECT cancel_requested_at FROM workflow_runs
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(run.tenant_id, run.id)
    .first<{ cancel_requested_at: string | null }>();
  const cancelled = Boolean(cancel?.cancel_requested_at);
  const status = cancelled ? "CANCELLED" : completed ? "COMPLETED" : "RUNNING";
  await database.batch([
    database
      .prepare(
        `UPDATE workflow_steps
         SET status = 'COMPLETED', output_json = ?, completed_at = ?,
             error_message = NULL, updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = ?
           AND status = 'RUNNING'`,
      )
      .bind(
        JSON.stringify(output),
        now,
        now,
        run.tenant_id,
        run.id,
        job.step_index,
      ),
    database
      .prepare(
        `UPDATE workflow_runs
         SET current_step_index = ?, status = ?, completed_at = ?, updated_at = ?,
             lease_expires_at = NULL
         WHERE tenant_id = ? AND id = ? AND current_step_index = ?
           AND status = 'RUNNING'`,
      )
      .bind(
        nextIndex,
        status,
        status === "RUNNING" ? null : now,
        now,
        run.tenant_id,
        run.id,
        job.step_index,
      ),
    completeQueueJobStatement(database, run.tenant_id, run.id, job.id, now),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      run.actor_user_id,
      cancelled ? "STEP_COMPLETED_CANCELLED" : "STEP_COMPLETED",
      { stepId: step.id },
    ),
    ...(!cancelled && !completed
      ? [
          createOutboxJobStatement(
            database,
            run.tenant_id,
            run.id,
            nextIndex,
            nextJobId,
            now,
          ),
        ]
      : []),
  ]);
  log(logger, "info", {
    event: cancelled
      ? "workflow.step.completed_after_cancellation"
      : "workflow.step.completed",
    tenant_id: run.tenant_id,
    run_id: run.id,
    step_id: step.id,
  });
}

async function markStepAttemptFailed(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
  step: DurableStep,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `UPDATE workflow_steps
         SET status = 'FAILED', error_message = 'Action execution failed.',
             updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND step_index = ?
           AND status = 'RUNNING'`,
      )
      .bind(now, run.tenant_id, run.id, job.step_index),
    database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'ENQUEUED', lease_expires_at = NULL,
             last_error = 'Action execution failed', updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?
           AND status = 'PROCESSING'`,
      )
      .bind(now, run.tenant_id, run.id, job.id),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      run.actor_user_id,
      "STEP_ATTEMPT_FAILED",
      { stepId: step.id },
    ),
  ]);
  log(logger, "warn", {
    event: "workflow.step.retry_scheduled",
    tenant_id: run.tenant_id,
    run_id: run.id,
    step_id: step.id,
  });
}

async function failRun(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
  reason: string,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `INSERT INTO workflow_steps
          (id, tenant_id, workflow_run_id, step_index, status, input_json,
           step_key, error_message, completed_at, updated_at)
         VALUES (?, ?, ?, ?, 'FAILED', '{}', ?, ?, ?, ?)
         ON CONFLICT(workflow_run_id, step_index) DO UPDATE SET
           status = 'FAILED', error_message = excluded.error_message,
           completed_at = excluded.completed_at, updated_at = excluded.updated_at
         WHERE workflow_steps.tenant_id = excluded.tenant_id
           AND workflow_steps.status != 'COMPLETED'`,
      )
      .bind(
        `${run.id}:step:${job.step_index}`,
        run.tenant_id,
        run.id,
        job.step_index,
        String(job.step_index),
        reason,
        now,
        now,
      ),
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = 'FAILED', last_error = ?, completed_at = ?,
             lease_expires_at = NULL, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND status IN ('PENDING', 'RUNNING')`,
      )
      .bind(reason, now, now, run.tenant_id, run.id),
    database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'FAILED', last_error = ?, lease_expires_at = NULL,
             updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
      )
      .bind(reason, now, run.tenant_id, run.id, job.id),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      run.actor_user_id,
      "RUN_FAILED",
      { reason },
    ),
  ]);
  log(logger, "error", {
    event: "workflow.run.failed",
    tenant_id: run.tenant_id,
    run_id: run.id,
    job_id: job.id,
  });
}

async function cancelRunFromQueue(
  database: D1Database,
  run: RunRow,
  job: QueueJobRow,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = 'CANCELLED', completed_at = ?, lease_expires_at = NULL,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND cancel_requested_at IS NOT NULL`,
      )
      .bind(now, now, run.tenant_id, run.id),
    completeQueueJobStatement(database, run.tenant_id, run.id, job.id, now),
    createEventStatement(
      database,
      run.tenant_id,
      run.id,
      job.step_index,
      run.actor_user_id,
      "RUN_CANCELLED",
      {},
    ),
  ]);
}

async function completeQueueJob(
  database: D1Database,
  tenantId: string,
  runId: string,
  jobId: string,
): Promise<void> {
  await completeQueueJobStatement(
    database,
    tenantId,
    runId,
    jobId,
    new Date().toISOString(),
  ).run();
}

function completeQueueJobStatement(
  database: D1Database,
  tenantId: string,
  runId: string,
  jobId: string,
  now: string,
): D1PreparedStatement {
  return database
    .prepare(
      `UPDATE workflow_queue_jobs
       SET status = 'COMPLETED', lease_expires_at = NULL, updated_at = ?
       WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
    )
    .bind(now, tenantId, runId, jobId);
}

function createOutboxJobStatement(
  database: D1Database,
  tenantId: string,
  runId: string,
  stepIndex: number,
  jobId: string,
  availableAt: string,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO workflow_queue_jobs
        (id, tenant_id, workflow_run_id, step_index, job_type,
         idempotency_key, status, available_at)
       SELECT ?, ?, id, ?, 'execute', ?, 'PENDING', ?
       FROM workflow_runs
       WHERE tenant_id = ? AND id = ? AND status = 'RUNNING'
       ON CONFLICT(tenant_id, idempotency_key) DO NOTHING`,
    )
    .bind(jobId, tenantId, stepIndex, jobId, availableAt, tenantId, runId);
}

function createEventStatement(
  database: D1Database,
  tenantId: string,
  runId: string,
  stepIndex: number | null,
  actorUserId: string | null,
  eventType: string,
  details: Record<string, string | number | boolean>,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO workflow_execution_events
        (id, tenant_id, workflow_run_id, step_index, actor_user_id,
         event_type, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      tenantId,
      runId,
      stepIndex,
      actorUserId,
      eventType,
      JSON.stringify(details),
    );
}

function parseDefinition(
  json: string,
  registry: PluginRegistry,
):
  | { success: true; data: ReturnType<WorkflowExecutor["validate"]> }
  | { success: false } {
  try {
    const definition = JSON.parse(json);
    const parsed = WorkflowDefinitionSchema.safeParse(definition);
    if (!parsed.success) return { success: false };
    const data = new WorkflowExecutor(registry).validate(parsed.data);
    return { success: true, data };
  } catch {
    return { success: false };
  }
}

async function loadCompletedOutputs(
  database: D1Database,
  tenantId: string,
  runId: string,
): Promise<ReadonlyMap<string, unknown>> {
  const rows = await database
    .prepare(
      `SELECT step_key, output_json FROM workflow_steps
       WHERE tenant_id = ? AND workflow_run_id = ? AND status = 'COMPLETED'
         AND skipped = 0`,
    )
    .bind(tenantId, runId)
    .all<{ step_key: string | null; output_json: string | null }>();
  const outputs = new Map<string, unknown>();
  for (const row of rows.results) {
    if (!row.step_key || row.output_json === null) continue;
    try {
      outputs.set(row.step_key, JSON.parse(row.output_json));
    } catch {
      throw new Error("Stored workflow output is invalid.");
    }
  }
  return outputs;
}

function conditionMatches(
  condition: NonNullable<DurableStep["condition"]>,
  outputs: ReadonlyMap<string, unknown>,
): boolean {
  let value = outputs.get(condition.stepId);
  for (const key of condition.outputPath.split(".")) {
    if (
      typeof value !== "object" ||
      value === null ||
      !Object.hasOwn(value, key)
    ) {
      return false;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return Object.is(value, condition.equals);
}

function userIdFrom(run: RunRow): string {
  return run.actor_user_id;
}

function createCreatedEventStatement(
  database: D1Database,
  tenantId: string,
  runId: string,
  userId: string,
  details: Record<string, string | number | boolean>,
  idempotencyKey: string,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO workflow_execution_events
        (id, tenant_id, workflow_run_id, actor_user_id, event_type, details_json)
       SELECT ?, tenant_id, id, ?, 'RUN_CREATED', ?
       FROM workflow_runs
       WHERE tenant_id = ? AND id = ? AND idempotency_key = ?
         AND NOT EXISTS (
           SELECT 1 FROM workflow_execution_events
           WHERE tenant_id = ? AND workflow_run_id = ?
             AND event_type = 'RUN_CREATED'
         )`,
    )
    .bind(
      crypto.randomUUID(),
      userId,
      JSON.stringify(details),
      tenantId,
      runId,
      idempotencyKey,
      tenantId,
      runId,
    );
}

async function markQueueJobFailed(
  database: D1Database,
  tenantId: string,
  runId: string,
  jobId: string,
  reason: string,
  logger?: StructuredWorkflowLogger,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'FAILED', last_error = ?, lease_expires_at = NULL,
             updated_at = ?
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
      )
      .bind(reason, now, tenantId, runId, jobId),
    database
      .prepare(
        `UPDATE workflow_runs
         SET status = 'FAILED', last_error = ?, completed_at = ?,
             lease_expires_at = NULL, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND status IN ('PENDING', 'RUNNING')`,
      )
      .bind(reason, now, now, tenantId, runId),
  ]);
  log(logger, "error", {
    event: "workflow.job.failed",
    tenant_id: tenantId,
    run_id: runId,
    job_id: jobId,
  });
}

function toDurableRun(run: {
  id: string;
  tenant_id: string;
  workflow_id: string;
  status: string;
  current_step_index: number;
  idempotency_key: string;
}): DurableWorkflowRun {
  return {
    id: run.id,
    tenantId: run.tenant_id,
    workflowId: run.workflow_id,
    status: run.status,
    currentStepIndex: run.current_step_index,
    idempotencyKey: run.idempotency_key,
  };
}

function retryDelaySeconds(attempt: number): number {
  return Math.min(60, 2 ** Math.min(Math.max(attempt - 1, 0), 6));
}

function log(
  logger: StructuredWorkflowLogger | undefined,
  level: "info" | "warn" | "error",
  fields: Readonly<Record<string, string | number | boolean>>,
): void {
  if (logger) {
    logger[level](fields);
    return;
  }
  console[level](JSON.stringify(fields));
}

function parseEventContext(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveEventTemplates(
  input: Record<string, unknown>,
  event: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const resolve = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(
        /\{\{event\.([A-Za-z0-9_.-]+)\}\}/g,
        (_match, path: string) => {
          let current: unknown = event;
          for (const part of path.split(".")) {
            if (
              typeof current !== "object" ||
              current === null ||
              !Object.hasOwn(current, part)
            )
              return "";
            current = (current as Record<string, unknown>)[part];
          }
          return typeof current === "string"
            ? current
            : JSON.stringify(current ?? "");
        },
      );
    }
    if (Array.isArray(value)) return value.map(resolve);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [
          key,
          resolve(item),
        ]),
      );
    return value;
  };
  return resolve(input) as Record<string, unknown>;
}
