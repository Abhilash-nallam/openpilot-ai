import { z } from "zod";
import {
  PluginRegistry,
  type ActionExecutionContext,
  type NativeAction,
} from "@openpilot/plugin-sdk";

const ComparisonValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

const ConditionSchema = z
  .object({
    stepId: z.string().min(1).max(64),
    outputPath: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_.]*$/)
      .max(256),
    equals: ComparisonValueSchema,
  })
  .strict();

const WorkflowStepSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
    pluginId: z.string().min(1).max(64),
    actionId: z.string().min(1).max(64),
    input: z.record(z.string(), z.unknown()),
    condition: ConditionSchema.optional(),
  })
  .strict();

const WorkflowDefinitionSchemaBase = z
  .object({
    version: z.literal(1),
    steps: z.array(WorkflowStepSchema).min(1).max(50),
  })
  .strict();

export const WorkflowDefinitionSchema =
  WorkflowDefinitionSchemaBase.superRefine((definition, context) => {
    const stepIndexes = new Map<string, number>();
    definition.steps.forEach((step, index) => {
      if (stepIndexes.has(step.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate workflow step ID "${step.id}".`,
          path: ["steps", index, "id"],
        });
      } else {
        stepIndexes.set(step.id, index);
      }

      if (
        step.condition &&
        (stepIndexes.get(step.condition.stepId) === undefined ||
          stepIndexes.get(step.condition.stepId)! >= index)
      ) {
        context.addIssue({
          code: "custom",
          message: "Conditions must reference an earlier workflow step.",
          path: ["steps", index, "condition", "stepId"],
        });
      }
    });
  });

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
export type WorkflowStatus =
  | "PENDING"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";
export type WorkflowStepStatus = WorkflowStatus | "SKIPPED";

export interface WorkflowActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly permissions: ReadonlySet<string>;
  readonly requestId: string;
}

export interface ApprovalActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly canApprove: boolean;
}

export interface WorkflowStepResult {
  readonly stepId: string;
  readonly status: WorkflowStepStatus;
  readonly output?: unknown;
  readonly error?: string;
}

export interface WorkflowRun {
  readonly id: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly status: WorkflowStatus;
  readonly steps: readonly WorkflowStepResult[];
  readonly pendingApprovalStepId?: string;
  readonly error?: string;
}

interface MutableRun {
  id: string;
  tenantId: string;
  ownerUserId: string;
  actor: WorkflowActor;
  definition: WorkflowDefinition;
  status: WorkflowStatus;
  nextStepIndex: number;
  results: WorkflowStepResult[];
  outputs: Map<string, unknown>;
  approvedSteps: Set<string>;
  pendingApprovalStepId?: string;
  error?: string;
  abortController: AbortController;
  idempotencyKey?: string;
}

export class WorkflowValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowValidationError";
  }
}

export class WorkflowExecutor {
  private readonly runs = new Map<string, MutableRun>();
  private readonly idempotencyKeys = new Map<string, string>();

  constructor(private readonly registry: PluginRegistry) {}

  async start(
    definitionInput: unknown,
    actor: WorkflowActor,
    idempotencyKey?: string,
  ): Promise<WorkflowRun> {
    const created = this.create(definitionInput, actor, idempotencyKey);
    if (created.status !== "PENDING") return created;
    return this.execute(created.id, actor.tenantId);
  }

  create(
    definitionInput: unknown,
    actor: WorkflowActor,
    idempotencyKey?: string,
  ): WorkflowRun {
    if (
      !actor.tenantId ||
      !actor.userId ||
      !actor.requestId ||
      (idempotencyKey !== undefined &&
        (idempotencyKey.trim().length === 0 || idempotencyKey.length > 200))
    ) {
      throw new Error("Workflow execution context is invalid.");
    }

    const definition = this.validate(definitionInput);
    if (idempotencyKey) {
      const key = `${actor.tenantId}:${idempotencyKey}`;
      const existingId = this.idempotencyKeys.get(key);
      if (existingId) return this.snapshot(this.requireRun(existingId));
    }

    const id = crypto.randomUUID();
    const run: MutableRun = {
      id,
      tenantId: actor.tenantId,
      ownerUserId: actor.userId,
      actor: { ...actor, permissions: new Set(actor.permissions) },
      definition,
      status: "PENDING",
      nextStepIndex: 0,
      results: [],
      outputs: new Map(),
      approvedSteps: new Set(),
      abortController: new AbortController(),
      idempotencyKey,
    };
    this.runs.set(id, run);
    if (idempotencyKey) {
      this.idempotencyKeys.set(`${actor.tenantId}:${idempotencyKey}`, id);
    }

    return this.snapshot(run);
  }

  async execute(runId: string, tenantId: string): Promise<WorkflowRun> {
    const run = this.requireRun(runId);
    this.assertTenant(run, tenantId);
    if (run.status !== "PENDING") return this.snapshot(run);
    await this.advance(run);
    return this.snapshot(run);
  }

  async approve(
    runId: string,
    stepId: string,
    approved: boolean,
    actor: ApprovalActor,
  ): Promise<WorkflowRun> {
    const run = this.requireRun(runId);
    this.assertTenant(run, actor.tenantId);
    if (!actor.canApprove) {
      throw new Error("Approval permission is required.");
    }
    if (
      run.status !== "WAITING_APPROVAL" ||
      run.pendingApprovalStepId !== stepId
    ) {
      throw new Error("The requested step is not waiting for approval.");
    }

    run.pendingApprovalStepId = undefined;
    if (!approved) {
      run.status = "CANCELLED";
      run.error = "Approval was rejected.";
      const currentStep = run.definition.steps[run.nextStepIndex];
      if (currentStep) {
        run.results.push({ stepId: currentStep.id, status: "CANCELLED" });
      }
      return this.snapshot(run);
    }

    run.approvedSteps.add(stepId);
    await this.advance(run);
    return this.snapshot(run);
  }

  cancel(
    runId: string,
    actor: Pick<WorkflowActor, "tenantId" | "userId">,
  ): WorkflowRun {
    const run = this.requireRun(runId);
    this.assertTenant(run, actor.tenantId);
    if (run.ownerUserId !== actor.userId) {
      throw new Error("Only the workflow owner can cancel this run.");
    }
    if (run.status === "COMPLETED" || run.status === "FAILED") {
      return this.snapshot(run);
    }

    run.abortController.abort();
    run.status = "CANCELLED";
    run.pendingApprovalStepId = undefined;
    return this.snapshot(run);
  }

  validate(input: unknown): WorkflowDefinition {
    const parsed = WorkflowDefinitionSchema.safeParse(input);
    if (!parsed.success) {
      throw new WorkflowValidationError("Workflow definition is invalid.");
    }

    for (const step of parsed.data.steps) {
      const registered = this.registry.getAction(step.pluginId, step.actionId);
      if (!registered) {
        throw new WorkflowValidationError(
          `Unknown action "${step.pluginId}.${step.actionId}".`,
        );
      }
      if (!registered.action.inputSchema.safeParse(step.input).success) {
        throw new WorkflowValidationError(
          `Input for step "${step.id}" does not match the action schema.`,
        );
      }
    }
    return parsed.data;
  }

  private async advance(run: MutableRun): Promise<void> {
    if (run.status === "CANCELLED") return;
    run.status = "RUNNING";

    while (run.nextStepIndex < run.definition.steps.length) {
      if (run.abortController.signal.aborted) {
        run.status = "CANCELLED";
        return;
      }

      const step = run.definition.steps[run.nextStepIndex]!;
      if (step.condition && !conditionMatches(step.condition, run.outputs)) {
        run.results.push({ stepId: step.id, status: "SKIPPED" });
        run.nextStepIndex += 1;
        continue;
      }

      const registered = this.registry.getAction(step.pluginId, step.actionId);
      if (!registered) {
        this.fail(run, step.id, "Action is no longer registered.");
        return;
      }

      const action = registered.action;
      const missingPermission = action.requiredPermissions.find(
        (permission) => !run.actor.permissions.has(permission),
      );
      if (missingPermission) {
        this.fail(run, step.id, "Required action permission was not granted.");
        return;
      }

      if (
        action.approvalPolicy === "always" &&
        !run.approvedSteps.has(step.id)
      ) {
        run.status = "WAITING_APPROVAL";
        run.pendingApprovalStepId = step.id;
        run.results.push({ stepId: step.id, status: "WAITING_APPROVAL" });
        return;
      }

      run.results.push({ stepId: step.id, status: "RUNNING" });
      try {
        const output = await executeAction(
          action,
          step.input,
          run.actor,
          run.abortController.signal,
        );
        if (run.abortController.signal.aborted) {
          run.status = "CANCELLED";
          return;
        }
        run.outputs.set(step.id, output);
        run.results[run.results.length - 1] = {
          stepId: step.id,
          status: "COMPLETED",
          output,
        };
        run.nextStepIndex += 1;
      } catch {
        if (run.abortController.signal.aborted) {
          run.status = "CANCELLED";
          return;
        }
        this.fail(run, step.id, "Action execution failed.");
        return;
      }
    }

    run.status = "COMPLETED";
  }

  private fail(run: MutableRun, stepId: string, error: string): void {
    run.status = "FAILED";
    run.error = error;
    run.results.push({ stepId, status: "FAILED", error });
  }

  private requireRun(runId: string): MutableRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error("Workflow run was not found.");
    return run;
  }

  private assertTenant(run: MutableRun, tenantId: string): void {
    if (run.tenantId !== tenantId) {
      throw new Error("Workflow run was not found.");
    }
  }

  private snapshot(run: MutableRun): WorkflowRun {
    return {
      id: run.id,
      tenantId: run.tenantId,
      ownerUserId: run.ownerUserId,
      status: run.status,
      steps: run.results.map((step) => ({
        ...step,
        ...(Object.hasOwn(step, "output")
          ? { output: structuredClone(step.output) }
          : {}),
      })),
      pendingApprovalStepId: run.pendingApprovalStepId,
      error: run.error,
    };
  }
}

async function executeAction(
  action: NativeAction,
  input: unknown,
  actor: WorkflowActor,
  signal: AbortSignal,
): Promise<unknown> {
  const parsedInput = action.inputSchema.parse(input);
  const context: ActionExecutionContext = {
    tenantId: actor.tenantId,
    userId: actor.userId,
    requestId: actor.requestId,
    signal,
  };
  const output = await action.execute(parsedInput, context);
  return sanitizeOutput(action.outputSchema.parse(output));
}

function sanitizeOutput(value: unknown): unknown {
  const state = { seen: new WeakSet<object>(), nodes: 0 };
  return sanitizeOutputValue(value, state, 0);
}

function sanitizeOutputValue(
  value: unknown,
  state: { seen: WeakSet<object>; nodes: number },
  depth: number,
): unknown {
  state.nodes += 1;
  if (state.nodes > 10_000 || depth > 16) {
    throw new Error("Action output exceeds supported limits.");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 100_000) {
      throw new Error("Action output exceeds supported limits.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (state.seen.has(value)) {
      throw new Error("Action output contains a circular reference.");
    }
    state.seen.add(value);
    const result = value.map((item) =>
      sanitizeOutputValue(item, state, depth + 1),
    );
    state.seen.delete(value);
    return result;
  }
  if (typeof value !== "object" || value === null) {
    throw new Error("Action output must contain JSON-compatible values.");
  }
  if (state.seen.has(value)) {
    throw new Error("Action output contains a circular reference.");
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Action output must contain plain objects.");
  }

  state.seen.add(value);
  const sanitized: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    sanitized[key] =
      /token|secret|password|authorization|api[_-]?key|credential/i.test(key)
        ? "[REDACTED]"
        : sanitizeOutputValue(nestedValue, state, depth + 1);
  }
  state.seen.delete(value);
  return sanitized;
}

function conditionMatches(
  condition: WorkflowDefinition["steps"][number]["condition"] & {},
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
