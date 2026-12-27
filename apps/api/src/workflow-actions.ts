import {
  type ActionExecutionContext,
  type NativePlugin,
} from "@openpilot/plugin-sdk";
import { z } from "zod";

const messageSchema = z
  .object({
    message: z.string().min(1).max(10000),
  })
  .strict();
const resultSchema = z.object({ message: z.string() }).strict();

interface WorkerAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

interface ActionRuntime {
  DB?: D1Database;
  AI?: WorkerAiBinding;
  TELEGRAM_BOT_TOKEN?: string;
}

const aiReplyInput = z
  .object({
    message: z.string().trim().min(1).max(2000),
    // Workflow event templates are resolved before execution and validated again.\n    chatId: z.string().refine(\n      (value) =>\n        /^-?\d{1,20}$/.test(value) ||\n        /^\{\{event\\.[A-Za-z0-9_.-]+\}\}$/.test(value),\n      "Expected a Telegram chat ID or an event template.",\n    ),
  })
  .strict();

const aiReplyOutput = z
  .object({
    reply: z.string(),
    provider: z.literal("cloudflare-workers-ai"),
    model: z.string(),
    delivered: z.boolean(),
  })
  .strict();

const freePlanModel = "@cf/google/gemma-4-26b-a4b-it";
const dailyRequestLimit = 10;

async function generateAndSendTelegramReply(
  input: z.infer<typeof aiReplyInput>,
  context: ActionExecutionContext,
): Promise<z.infer<typeof aiReplyOutput>> {
  const runtime = (context.runtime ?? {}) as ActionRuntime;
  if (!runtime.DB || !runtime.AI || !runtime.TELEGRAM_BOT_TOKEN) {
    throw new Error("Telegram AI runtime bindings are not configured.");
  }

  const day = new Date().toISOString().slice(0, 10);
  const quota = await runtime.DB.prepare(
    "INSERT INTO workers_ai_daily_usage (usage_date, request_count) VALUES (?, 1) ON CONFLICT(usage_date) DO UPDATE SET request_count = request_count + 1 WHERE request_count < ? RETURNING request_count",
  )
    .bind(day, dailyRequestLimit)
    .first<{ request_count: number }>();
  if (!quota) {
    throw new Error("OpenPilot daily AI request limit reached.");
  }

  const generated = await runtime.AI.run(freePlanModel, {
    messages: [
      {
        role: "system",
        content:
          "You are OpenPilot, a helpful Telegram assistant. Answer clearly and safely. Keep replies concise. Do not claim to perform actions you have not performed.",
      },
      { role: "user", content: input.message },
    ],
    max_tokens: 160,
  });
  if (
    !generated ||
    typeof generated !== "object" ||
    typeof (generated as { response?: unknown }).response !== "string"
  ) {
    throw new Error("Workers AI returned an invalid response.");
  }
  const reply = (generated as { response: string }).response
    .trim()
    .slice(0, 3500);
  if (!reply) {
    throw new Error("Workers AI returned an empty response.");
  }

  const response = await fetch(
    "https://api.telegram.org/bot" +
      runtime.TELEGRAM_BOT_TOKEN +
      "/sendMessage",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: context.signal,
      body: JSON.stringify({
        chat_id: input.chatId,
        text: reply,
        disable_web_page_preview: true,
      }),
    },
  );
  if (!response.ok) {
    throw new Error("Telegram message delivery failed.");
  }
  const telegramResult: unknown = await response.json();
  if (
    !telegramResult ||
    typeof telegramResult !== "object" ||
    (telegramResult as { ok?: unknown }).ok !== true
  ) {
    throw new Error("Telegram rejected the reply.");
  }

  return {
    reply,
    provider: "cloudflare-workers-ai",
    model: freePlanModel,
    delivered: true,
  };
}

export const utilityPlugin: NativePlugin = {
  id: "utility",
  displayName: "Workflow utilities",
  version: "1.0.0",
  description: "Local text and approval steps for workflow demonstrations.",
  permissions: [],
  actions: [
    {
      id: "echo",
      description: "Return the supplied message.",
      inputSchema: messageSchema,
      outputSchema: resultSchema,
      requiredPermissions: [],
      approvalPolicy: "never",
      async execute(input) {
        return messageSchema.parse(input);
      },
    },
    {
      id: "requestApproval",
      description:
        "Pause for an owner or admin decision, then return the message.",
      inputSchema: messageSchema,
      outputSchema: resultSchema,
      requiredPermissions: [],
      approvalPolicy: "always",
      async execute(input) {
        return messageSchema.parse(input);
      },
    },
  ],
};

export const telegramPlugin: NativePlugin = {
  id: "telegram",
  displayName: "Telegram AI",
  version: "1.0.0",
  description:
    "Generate a concise reply with Cloudflare Workers AI and deliver it to Telegram.",
  permissions: [],
  actions: [
    {
      id: "aiReply",
      description:
        "Generate an AI response to an incoming Telegram message and send it to that chat.",
      inputSchema: aiReplyInput,
      outputSchema: aiReplyOutput,
      requiredPermissions: [],
      approvalPolicy: "never",
      execute(input, context) {
        return generateAndSendTelegramReply(aiReplyInput.parse(input), context);
      },
    },
  ],
};
