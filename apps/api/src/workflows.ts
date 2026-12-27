import {
  createDurableWorkflow,
  type DurableWorkflowRun,
  type WorkflowJobMessage,
} from "@openpilot/automation-engine/durable";
import { PluginRegistry } from "@openpilot/plugin-sdk";

import { telegramPlugin, utilityPlugin } from "./workflow-actions";

export const pluginRegistry = new PluginRegistry();
pluginRegistry.register(utilityPlugin);
pluginRegistry.register(telegramPlugin);

export interface AuthenticatedWorkflowActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly requestId: string;
}

export async function enqueueWorkflowRun(
  env: {
    readonly DB?: D1Database;
    readonly WORKFLOW_QUEUE?: Queue<WorkflowJobMessage>;
  },
  actor: AuthenticatedWorkflowActor,
  workflowId: string,
  idempotencyKey?: string,
): Promise<DurableWorkflowRun> {
  if (!env.DB || !env.WORKFLOW_QUEUE) {
    throw new Error("Workflow execution bindings are unavailable.");
  }

  return createDurableWorkflow({
    database: env.DB,
    queue: env.WORKFLOW_QUEUE,
    registry: pluginRegistry,
    tenantId: actor.tenantId,
    userId: actor.userId,
    requestId: actor.requestId,
    workflowId,
    idempotencyKey,
  });
}
