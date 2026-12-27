import { describe, expect, it } from "vitest";
import { executeNativeAction } from "@openpilot/plugin-sdk";
import { pluginRegistry } from "../src/workflows";

describe("registered utility workflow actions", () => {
  const context = {
    tenantId: "tenant",
    userId: "user",
    requestId: "request",
    idempotencyKey: "tenant:run:0",
    signal: new AbortController().signal,
  };

  it("registers an executable echo action", async () => {
    const action = pluginRegistry.getAction("utility", "echo")?.action;
    expect(action?.approvalPolicy).toBe("never");
    if (!action) throw new Error("Missing echo action");
    await expect(
      executeNativeAction(action, { message: "Hello" }, context),
    ).resolves.toEqual({ message: "Hello" });
    await expect(
      executeNativeAction(action, { message: "" }, context),
    ).rejects.toThrow();
  });

  it("marks the approval action for a durable approval pause", () => {
    const action = pluginRegistry.getAction(
      "utility",
      "requestApproval",
    )?.action;
    expect(action?.approvalPolicy).toBe("always");
    expect(
      action?.inputSchema.safeParse({ message: "Review this" }).success,
    ).toBe(true);
    expect(action?.inputSchema.safeParse({}).success).toBe(false);
  });
});

describe("Telegram AI workflow action", () => {
  it("registers the free Workers AI reply action with bounded input", () => {
    const action = pluginRegistry.getAction("telegram", "aiReply")?.action;
    expect(action?.approvalPolicy).toBe("never");
    expect(
      action?.inputSchema.safeParse({
        message: "Hello OpenPilot",
        chatId: "6069964318",
      }).success,
    ).toBe(true);
    expect(
      action?.inputSchema.safeParse({
        message: "x".repeat(2001),
        chatId: "6069964318",
      }).success,
    ).toBe(false);
    expect(
      action?.inputSchema.safeParse({
        message: "Hello",
        chatId: "not-a-chat-id",
      }).success,
    ).toBe(false);
  });
});
