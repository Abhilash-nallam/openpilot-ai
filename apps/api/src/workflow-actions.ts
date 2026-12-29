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
    // Workflow event templates are resolved before execution and validated again.
    chatId: z.union([
      z.string().regex(/^-?\d{1,20}$/),
      z.string().regex(/^\{\{event\.[A-Za-z0-9_.-]+\}\}$/),
    ]),
  })
  .strict();

const aiReplyOutput = z
  .object({
    reply: z.string(),
    provider: z.enum(["cloudflare-workers-ai", "openpilot-limit"]),
    model: z.string(),
    delivered: z.boolean(),
  })
  .strict();

const freePlanModel = "@cf/google/gemma-4-26b-a4b-it";
const quotaReply =
  "Thanks for your message! I have reached today’s free AI usage limit. Please try again after 5:30 AM IST.";

function extractGeneratedText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const result = value as {
    response?: unknown;
    choices?: Array<{
      message?: { content?: unknown };
    }>;
  };
  if (typeof result.response === "string") return result.response;
  const content = result.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : null;
}

async function sendTelegramMessage(
  chatId: string,
  text: string,
  runtime: ActionRuntime,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(
    "https://api.telegram.org/bot" +
      runtime.TELEGRAM_BOT_TOKEN +
      "/sendMessage",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    },
  );
  if (!response.ok) {
    throw new Error("Telegram message delivery failed.");
  }
  const result: unknown = await response.json();
  if (
    !result ||
    typeof result !== "object" ||
    (result as { ok?: unknown }).ok !== true
  ) {
    throw new Error("Telegram rejected the reply.");
  }
}

async function generateAndSendTelegramReply(
  input: z.infer<typeof aiReplyInput>,
  context: ActionExecutionContext,
): Promise<z.infer<typeof aiReplyOutput>> {
  const runtime = (context.runtime ?? {}) as ActionRuntime;
  if (!runtime.DB || !runtime.AI || !runtime.TELEGRAM_BOT_TOKEN) {
    throw new Error("Telegram AI runtime bindings are not configured.");
  }

  const day = new Date().toISOString().slice(0, 10);
  try {
    await runtime.DB.batch([
      runtime.DB.prepare(
        "INSERT OR IGNORE INTO workers_ai_daily_usage (usage_date, request_count) VALUES (?, 0)",
      ).bind(day),
      runtime.DB.prepare(
        "INSERT OR IGNORE INTO workers_ai_daily_usage_requests (usage_date, idempotency_key) VALUES (?, ?)",
      ).bind(day, context.idempotencyKey),
    ]);
  } catch (error) {
    if (String(error).includes("OpenPilot daily AI request limit reached")) {
      await sendTelegramMessage(
        input.chatId,
        quotaReply,
        runtime,
        context.signal,
      );
      return {
        reply: quotaReply,
        provider: "openpilot-limit",
        model: "none",
        delivered: true,
      };
    }
    throw error;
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
    max_completion_tokens: 160,
    chat_template_kwargs: { enable_thinking: false },
  });
  const generatedText = extractGeneratedText(generated);
  if (generatedText === null) {
    throw new Error("Workers AI returned an unsupported response format.");
  }
  const reply = generatedText.trim().slice(0, 3500);
  if (!reply) {
    throw new Error("Workers AI returned an empty response.");
  }

  await sendTelegramMessage(input.chatId, reply, runtime, context.signal);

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
