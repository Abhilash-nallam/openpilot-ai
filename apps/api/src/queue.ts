import {
  failDeadLetterWorkflowJob,
  processWorkflowJob,
  type StructuredWorkflowLogger,
  type WorkflowJobMessage,
} from "@openpilot/automation-engine/durable";
import type { PluginRegistry } from "@openpilot/plugin-sdk";

const deadLetterQueueName = "openpilot-ai-workflows-dlq";

interface QueueEnvironment {
  readonly DB?: D1Database;
  readonly WORKFLOW_QUEUE?: Queue<WorkflowJobMessage>;
  readonly AI?: {
    run(model: string, input: Record<string, unknown>): Promise<unknown>;
  };
  readonly TELEGRAM_BOT_TOKEN?: string;
}

const logger: StructuredWorkflowLogger = {
  info: (fields) => console.info(JSON.stringify(fields)),
  warn: (fields) => console.warn(JSON.stringify(fields)),
  error: (fields) => console.error(JSON.stringify(fields)),
};

export function createWorkflowQueueHandler(registry: PluginRegistry) {
  return async function handleWorkflowQueue(
    batch: MessageBatch<WorkflowJobMessage>,
    env: QueueEnvironment,
  ): Promise<void> {
    if (!env.DB || !env.WORKFLOW_QUEUE) {
      for (const message of batch.messages) {
        message.retry({ delaySeconds: 30 });
      }
      return;
    }

    for (const message of batch.messages) {
      try {
        if (batch.queue === deadLetterQueueName) {
          await failDeadLetterWorkflowJob(env.DB, message.body, logger);
          message.ack();
          continue;
        }

        const result = await processWorkflowJob(
          env.DB,
          registry,
          env.WORKFLOW_QUEUE,
          message.body,
          logger,
          {
            DB: env.DB,
            AI: env.AI,
            TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
          },
        );
        if (result === "busy") {
          message.retry({ delaySeconds: 30 });
        } else {
          if (result === "invalid") {
            logger.warn({
              event: "workflow.job.invalid_message",
              queue_message_id: message.id,
            });
          }
          message.ack();
        }
      } catch (error) {
        const original =
          error instanceof Error
            ? error
            : new Error("Unknown queue consumer error");
        const errorName = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(original.name)
          ? original.name
          : "QueueConsumerError";
        const errorMessage = original.message
          .replace(/bot\\d+:[A-Za-z0-9_-]+/gi, "[redacted]")
          .replace(/Bearer\\s+\\S+/gi, "Bearer [redacted]")
          .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
          .slice(0, 180);
        logger.error({
          event: "workflow.job.consumer_error",
          queue_message_id: message.id,
          attempt: message.attempts,
          error_name: errorName,
          error_message: errorMessage || "No error message provided.",
        });
        message.retry({
          delaySeconds: Math.min(60, 2 ** Math.min(message.attempts, 6)),
        });
      }
    }
  };
}
