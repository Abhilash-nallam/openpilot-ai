import { describe, expect, it, vi } from "vitest";
import type { LlmProvider } from "@openpilot/llm-providers";
import {
  ActionPlanSchema,
  planMessage,
  ProviderRoutingError,
} from "../src/index";

describe("AI planning", () => {
  it("classifies common requests without requiring a provider", async () => {
    const result = await planMessage("List my unread Gmail messages.");

    expect(result.source).toBe("rule");
    expect(result.plan).toEqual({
      version: 1,
      intent: "gmail.list_unread",
      actions: [
        {
          pluginId: "gmail",
          actionId: "listUnreadMessages",
          input: {},
          requiresApproval: false,
        },
      ],
      response: "I will check your unread messages.",
    });
  });

  it("requires approval for sensitive deterministic actions", async () => {
    const result = await planMessage(
      "Send an email to alex@example.test about the project",
    );

    expect(result.plan.intent).toBe("gmail.send");
    expect(result.plan.actions[0]?.requiresApproval).toBe(true);
  });

  it("routes unknown intent through providers and validates structured output", async () => {
    const generate = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        version: 1,
        intent: "github.create_issue",
        actions: [
          {
            pluginId: "github",
            actionId: "createIssue",
            input: { repository: "owner/repo", title: "Bug" },
            requiresApproval: false,
          },
        ],
        response: "Ready to create an issue.",
      }),
      inputTokens: 12,
      outputTokens: 8,
    });
    const provider: LlmProvider = { id: "test-provider", generate };

    const result = await planMessage("Open an issue for this bug report", {
      providers: [provider],
    });

    expect(result.source).toBe("llm");
    expect(result.providerId).toBe("test-provider");
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 8 });
    expect(result.plan.actions[0]?.requiresApproval).toBe(true);
    expect(ActionPlanSchema.safeParse(result.plan).success).toBe(true);
  });

  it("rejects unknown plugins, actions, and intent-action mismatches", () => {
    const result = ActionPlanSchema.safeParse({
      version: 1,
      intent: "gmail.list_unread",
      actions: [
        {
          pluginId: "untrusted-plugin",
          actionId: "executeCode",
          input: {},
          requiresApproval: false,
        },
      ],
      response: "done",
    });

    expect(result.success).toBe(false);
  });

  it("falls back to the next provider after malformed structured output", async () => {
    const invalid: LlmProvider = {
      id: "invalid",
      generate: vi.fn().mockResolvedValue({ content: "{not json" }),
    };
    const backup: LlmProvider = {
      id: "backup",
      generate: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          version: 1,
          intent: "unknown",
          actions: [],
          response: "I need more details.",
        }),
      }),
    };

    const result = await planMessage("Help me organize my day", {
      providers: [invalid, backup],
    });

    expect(result.providerId).toBe("backup");
    expect(backup.generate).toHaveBeenCalledOnce();
  });

  it("retries a provider when configured", async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue({
        content: JSON.stringify({
          version: 1,
          intent: "unknown",
          actions: [],
          response: "I need more details.",
        }),
      });

    const result = await planMessage("Help me organize my day", {
      providers: [{ id: "retrying", generate }],
      retriesPerProvider: 1,
    });

    expect(result.providerId).toBe("retrying");
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("reports all provider failures instead of returning a success-shaped response", async () => {
    const provider: LlmProvider = {
      id: "offline",
      generate: vi.fn().mockRejectedValue(new Error("offline")),
    };

    await expect(
      planMessage("Help me organize my day", { providers: [provider] }),
    ).rejects.toBeInstanceOf(ProviderRoutingError);
  });

  it("falls back when a provider exceeds its timeout", async () => {
    const slow: LlmProvider = {
      id: "slow",
      generate: vi.fn(() => new Promise<never>(() => {})),
    };
    const backup: LlmProvider = {
      id: "backup",
      generate: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          version: 1,
          intent: "unknown",
          actions: [],
          response: "I need more details.",
        }),
      }),
    };

    const result = await planMessage("Help me organize my day", {
      providers: [slow, backup],
      timeoutMs: 100,
    });

    expect(result.providerId).toBe("backup");
    expect(backup.generate).toHaveBeenCalledOnce();
  });

  it("returns an explicit deterministic result when providers are not configured", async () => {
    const result = await planMessage("Help me organize my day");

    expect(result.source).toBe("rule");
    expect(result.plan.intent).toBe("unknown");
    expect(result.plan.actions).toEqual([]);
  });
});
