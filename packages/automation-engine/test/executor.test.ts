import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  PluginRegistry,
  type ActionExecutionContext,
  type NativePlugin,
} from "@openpilot/plugin-sdk";
import {
  WorkflowExecutor,
  WorkflowValidationError,
  type WorkflowActor,
} from "../src/index";

function createRegistry(
  actionOverrides: Partial<NativePlugin["actions"][number]> = {},
): { registry: PluginRegistry; execute: ReturnType<typeof vi.fn> } {
  const registry = new PluginRegistry();
  const execute = vi.fn().mockResolvedValue({ ok: true });
  const plugin: NativePlugin = {
    id: "sample-plugin",
    displayName: "Sample",
    version: "1.0.0",
    description: "Test actions",
    permissions: ["sample:read", "sample:write"],
    actions: [
      {
        id: "readItem",
        description: "Read a sample item",
        inputSchema: z.object({}).strict(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        requiredPermissions: ["sample:read"],
        approvalPolicy: "never",
        execute,
      },
      {
        id: "writeItem",
        description: "Write a sample item",
        inputSchema: z.object({ name: z.string() }).strict(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        requiredPermissions: ["sample:write"],
        approvalPolicy: "always",
        execute,
        ...actionOverrides,
      },
    ],
  };
  registry.register(plugin);
  return { registry, execute };
}

const actor: WorkflowActor = {
  tenantId: "tenant-a",
  userId: "user-a",
  permissions: new Set(["sample:read", "sample:write"]),
  requestId: "request-a",
};

function definition(
  steps: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return { version: 1, steps };
}

describe("WorkflowExecutor", () => {
  it("validates workflows against registered actions and input schemas", () => {
    const executor = new WorkflowExecutor(createRegistry().registry);

    expect(() =>
      executor.validate(
        definition([
          {
            id: "bad",
            pluginId: "unknown",
            actionId: "executeCode",
            input: {},
          },
        ]),
      ),
    ).toThrow(WorkflowValidationError);
    expect(() =>
      executor.validate(
        definition([
          {
            id: "bad-input",
            pluginId: "sample-plugin",
            actionId: "readItem",
            input: { script: "not allowed" },
          },
        ]),
      ),
    ).toThrow("does not match the action schema");
  });

  it("executes sequential actions and evaluates safe output conditions", async () => {
    const { registry, execute } = createRegistry();
    const executor = new WorkflowExecutor(registry);

    const run = await executor.start(
      definition([
        {
          id: "read",
          pluginId: "sample-plugin",
          actionId: "readItem",
          input: {},
        },
        {
          id: "write",
          pluginId: "sample-plugin",
          actionId: "writeItem",
          input: { name: "item" },
          condition: { stepId: "read", outputPath: "ok", equals: true },
        },
      ]),
      actor,
    );

    expect(run.status).toBe("WAITING_APPROVAL");
    expect(run.pendingApprovalStepId).toBe("write");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("skips a conditional step when the earlier output does not match", async () => {
    const { registry, execute } = createRegistry();
    const executor = new WorkflowExecutor(registry);

    const run = await executor.start(
      definition([
        {
          id: "read",
          pluginId: "sample-plugin",
          actionId: "readItem",
          input: {},
        },
        {
          id: "write",
          pluginId: "sample-plugin",
          actionId: "writeItem",
          input: { name: "item" },
          condition: { stepId: "read", outputPath: "ok", equals: false },
        },
      ]),
      actor,
    );

    expect(run.status).toBe("COMPLETED");
    expect(run.steps.map((step) => step.status)).toEqual([
      "COMPLETED",
      "SKIPPED",
    ]);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("pauses for approval and resumes without re-running earlier actions", async () => {
    const { registry, execute } = createRegistry();
    const executor = new WorkflowExecutor(registry);
    const run = await executor.start(
      definition([
        {
          id: "read",
          pluginId: "sample-plugin",
          actionId: "readItem",
          input: {},
        },
        {
          id: "write",
          pluginId: "sample-plugin",
          actionId: "writeItem",
          input: { name: "item" },
        },
      ]),
      actor,
    );
    expect(run.status).toBe("WAITING_APPROVAL");
    expect(execute).toHaveBeenCalledTimes(1);

    const resumed = await executor.approve(run.id, "write", true, {
      tenantId: "tenant-a",
      userId: "approver",
      canApprove: true,
    });

    expect(resumed.status).toBe("COMPLETED");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(resumed.steps.map((step) => step.status)).toEqual([
      "COMPLETED",
      "WAITING_APPROVAL",
      "COMPLETED",
    ]);
  });

  it("prevents cross-tenant approvals and rejects unapproved actions", async () => {
    const executor = new WorkflowExecutor(createRegistry().registry);
    const run = await executor.start(
      definition([
        {
          id: "write",
          pluginId: "sample-plugin",
          actionId: "writeItem",
          input: { name: "item" },
        },
      ]),
      actor,
    );

    await expect(
      executor.approve(run.id, "write", true, {
        tenantId: "tenant-b",
        userId: "attacker",
        canApprove: true,
      }),
    ).rejects.toThrow("Workflow run was not found.");
    await expect(
      executor.approve(run.id, "write", false, {
        tenantId: "tenant-a",
        userId: "user-b",
        canApprove: false,
      }),
    ).rejects.toThrow("Approval permission is required.");

    const rejected = await executor.approve(run.id, "write", false, {
      tenantId: "tenant-a",
      userId: "approver",
      canApprove: true,
    });
    expect(rejected.status).toBe("CANCELLED");
  });

  it("requires granted permissions before invoking an action", async () => {
    const { registry, execute } = createRegistry();
    const executor = new WorkflowExecutor(registry);
    const run = await executor.start(
      definition([
        {
          id: "read",
          pluginId: "sample-plugin",
          actionId: "readItem",
          input: {},
        },
      ]),
      { ...actor, permissions: new Set() },
    );

    expect(run.status).toBe("FAILED");
    expect(run.error).toBe("Required action permission was not granted.");
    expect(execute).not.toHaveBeenCalled();
  });

  it("scopes idempotency keys to a tenant", async () => {
    const { registry, execute } = createRegistry();
    const executor = new WorkflowExecutor(registry);
    const workflow = definition([
      {
        id: "read",
        pluginId: "sample-plugin",
        actionId: "readItem",
        input: {},
      },
    ]);

    const first = await executor.start(workflow, actor, "same-key");
    const duplicate = await executor.start(workflow, actor, "same-key");
    const anotherTenant = await executor.start(
      workflow,
      { ...actor, tenantId: "tenant-b" },
      "same-key",
    );

    expect(duplicate.id).toBe(first.id);
    expect(anotherTenant.id).not.toBe(first.id);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("supports cancellation while an action is running", async () => {
    const { registry, execute } = createRegistry();
    execute.mockImplementation(
      (_input: unknown, context: ActionExecutionContext) =>
        new Promise((_, reject) => {
          context.signal.addEventListener(
            "abort",
            () => reject(new Error("cancelled")),
            { once: true },
          );
        }),
    );
    const executor = new WorkflowExecutor(registry);
    const created = executor.create(
      definition([
        {
          id: "read",
          pluginId: "sample-plugin",
          actionId: "readItem",
          input: {},
        },
      ]),
      actor,
    );
    const executing = executor.execute(created.id, actor.tenantId);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

    executor.cancel(created.id, actor);
    const cancelled = await executing;

    expect(cancelled.status).toBe("CANCELLED");
  });

  it("does not expose handler errors in workflow results", async () => {
    const { registry } = createRegistry({
      execute: vi.fn().mockRejectedValue(new Error("secret-token")),
      approvalPolicy: "never",
    });
    const executor = new WorkflowExecutor(registry);
    const run = await executor.start(
      definition([
        {
          id: "write",
          pluginId: "sample-plugin",
          actionId: "writeItem",
          input: { name: "item" },
        },
      ]),
      actor,
    );

    expect(run.status).toBe("FAILED");
    expect(run.error).toBe("Action execution failed.");
    expect(JSON.stringify(run)).not.toContain("secret-token");
  });

  it("redacts credentials from action outputs and returns detached snapshots", async () => {
    const registry = new PluginRegistry();
    const plugin: NativePlugin = {
      id: "secrets-plugin",
      displayName: "Secrets",
      version: "1.0.0",
      description: "Test output redaction",
      permissions: ["secrets:read"],
      actions: [
        {
          id: "readSecret",
          description: "Read a value",
          inputSchema: z.object({}).strict(),
          outputSchema: z
            .object({
              access_token: z.string(),
              details: z.object({ name: z.string() }),
            })
            .strict(),
          requiredPermissions: ["secrets:read"],
          approvalPolicy: "never",
          execute: vi.fn().mockResolvedValue({
            access_token: "sensitive-value",
            details: { name: "safe" },
          }),
        },
      ],
    };
    registry.register(plugin);
    const executor = new WorkflowExecutor(registry);
    const workflow = definition([
      {
        id: "read",
        pluginId: "secrets-plugin",
        actionId: "readSecret",
        input: {},
      },
    ]);
    const run = await executor.start(
      workflow,
      {
        ...actor,
        permissions: new Set(["secrets:read"]),
      },
      "redacted-output",
    );
    const output = run.steps[0]?.output as {
      access_token: string;
      details: { name: string };
    };
    output.details.name = "caller mutation";

    const freshSnapshot = executor.create(
      workflow,
      {
        ...actor,
        permissions: new Set(["secrets:read"]),
      },
      "redacted-output",
    );

    expect(output.access_token).toBe("[REDACTED]");
    expect(freshSnapshot.steps[0]?.output).toEqual({
      access_token: "[REDACTED]",
      details: { name: "safe" },
    });
  });
});
