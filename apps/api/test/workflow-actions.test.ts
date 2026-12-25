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
