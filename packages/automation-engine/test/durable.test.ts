import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  approveDurableWorkflow,
  createDurableWorkflow,
  failDeadLetterWorkflowJob,
  processWorkflowJob,
  recoverExpiredWorkflowJobs,
  requestWorkflowCancellation,
  type WorkflowJobMessage,
  type WorkflowQueueProducer,
} from "../src/durable";
import {
  PluginRegistry,
  type ActionExecutionContext,
  type NativePlugin,
} from "@openpilot/plugin-sdk";

class SqliteD1Statement {
  private values: (string | number | bigint | Uint8Array | null)[] = [];

  constructor(
    private readonly statement: ReturnType<DatabaseSync["prepare"]>,
  ) {}

  bind(...values: unknown[]): this {
    this.values = values.map((value) => {
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "bigint" ||
        value instanceof Uint8Array
      ) {
        return value;
      }
      throw new Error("Unsupported SQLite test binding.");
    });
    return this;
  }

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.statement.all(...this.values) as T[] };
  }

  async run(): Promise<{
    meta: { changes: number };
    results: never[];
  }> {
    const result = this.statement.run(...this.values);
    return { meta: { changes: Number(result.changes) }, results: [] };
  }
}

class SqliteD1Database {
  readonly sqlite = new DatabaseSync(":memory:");

  prepare(query: string): SqliteD1Statement {
    return new SqliteD1Statement(this.sqlite.prepare(query));
  }

  async batch(statements: SqliteD1Statement[]): Promise<unknown[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  async migrate(): Promise<void> {
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    for (const migration of [
      "../../../migrations/0001_initial_schema.sql",
      "../../../migrations/0002_durable_workflow_execution.sql",
      "../../../migrations/0004_event_triggers.sql",
    ]) {
      this.sqlite.exec(
        await readFile(new URL(migration, import.meta.url), "utf8"),
      );
    }
  }

  close(): void {
    this.sqlite.close();
  }
}

interface TestQueue extends WorkflowQueueProducer {
  readonly messages: WorkflowJobMessage[];
  failNextSend: boolean;
}

const queue: TestQueue = {
  messages: [],
  failNextSend: false,
  async send(message) {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error("Queue unavailable");
    }
    this.messages.push(message);
  },
};

const execution = vi.fn(
  async (_input: unknown, _context: ActionExecutionContext) => ({ value: 7 }),
);

function createRegistry(approvalPolicy: "never" | "always" = "never") {
  const registry = new PluginRegistry();
  const plugin: NativePlugin = {
    id: "test-plugin",
    displayName: "Test plugin",
    version: "1.0.0",
    description: "Test fixture",
    permissions: ["test:execute"],
    actions: [
      {
        id: "runAction",
        description: "Run test action",
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        requiredPermissions: ["test:execute"],
        approvalPolicy,
        execute: execution,
      },
    ],
  };
  registry.register(plugin);
  return registry;
}

function seed(database: SqliteD1Database, workflowId = "workflow-a"): void {
  database.sqlite.exec(`
    INSERT INTO tenants (id, name) VALUES ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B');
    INSERT INTO users (id, email) VALUES
      ('user-a', 'a@example.test'), ('user-b', 'b@example.test');
    INSERT INTO tenant_members (tenant_id, user_id, role) VALUES
      ('tenant-a', 'user-a', 'owner'), ('tenant-b', 'user-b', 'owner');
    INSERT INTO plugins (id, tenant_id, plugin_id, enabled) VALUES
      ('plugin-a', 'tenant-a', 'test-plugin', 1);
    INSERT INTO plugin_permissions (tenant_id, user_id, plugin_id, permission)
      VALUES ('tenant-a', 'user-a', 'test-plugin', 'test:execute');
  `);
  database
    .prepare(
      `INSERT INTO workflows (id, tenant_id, owner_user_id, name, definition_json)
       VALUES (?, 'tenant-a', 'user-a', 'Test workflow', ?)`,
    )
    .bind(
      workflowId,
      JSON.stringify({
        version: 1,
        steps: [
          {
            id: "first",
            pluginId: "test-plugin",
            actionId: "runAction",
            input: { value: 1 },
          },
        ],
      }),
    )
    .run();
}

describe("D1-backed workflow execution", () => {
  let database: SqliteD1Database;

  beforeEach(async () => {
    execution.mockClear();
    queue.messages.length = 0;
    queue.failNextSend = false;
    database = new SqliteD1Database();
    await database.migrate();
    seed(database);
  });

  afterEach(() => {
    database.close();
  });

  it("retries a failed action with a stable idempotency key and ignores duplicate messages", async () => {
    execution
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({ value: 7 });
    const registry = createRegistry();
    const run = await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry,
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-1",
    });
    const message = queue.messages[0]!;

    await expect(
      processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        message,
      ),
    ).rejects.toThrow("will be retried");
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        message,
      ),
    ).toBe("processed");
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        message,
      ),
    ).toBe("duplicate");
    expect(execution).toHaveBeenCalledTimes(2);
    expect(execution.mock.calls[0]?.[1].idempotencyKey).toBe(
      execution.mock.calls[1]?.[1].idempotencyKey,
    );
    await expect(
      database
        .prepare(
          "SELECT status FROM workflow_runs WHERE tenant_id = ? AND id = ?",
        )
        .bind("tenant-a", run.id)
        .first<{ status: string }>(),
    ).resolves.toEqual({ status: "COMPLETED" });
  });

  it("recovers expired processing jobs and dispatches them after a restart", async () => {
    const registry = createRegistry();
    const run = await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry,
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-recovery",
    });
    const original = queue.messages[0]!;
    queue.messages.length = 0;
    database
      .prepare(
        `UPDATE workflow_queue_jobs
         SET status = 'PROCESSING', lease_expires_at = '2000-01-01T00:00:00.000Z'
         WHERE tenant_id = ? AND workflow_run_id = ? AND id = ?`,
      )
      .bind("tenant-a", run.id, original.jobId)
      .run();

    await recoverExpiredWorkflowJobs(database as unknown as D1Database, queue);
    expect(queue.messages).toHaveLength(1);
    expect(queue.messages[0]?.jobId).toBe(original.jobId);
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        queue.messages[0],
      ),
    ).toBe("processed");
  });

  it("keeps the outbox pending if Queue publishing fails", async () => {
    queue.failNextSend = true;
    await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry: createRegistry(),
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-publish-failure",
    });
    expect(queue.messages).toHaveLength(0);
    await expect(
      database
        .prepare(
          "SELECT status FROM workflow_queue_jobs WHERE tenant_id = 'tenant-a'",
        )
        .all<{ status: string }>(),
    ).resolves.toEqual({ results: [{ status: "PENDING" }] });
  });

  it("persists an exhausted Queue job as a failed workflow run", async () => {
    const run = await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry: createRegistry(),
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-dead-letter",
    });
    await failDeadLetterWorkflowJob(
      database as unknown as D1Database,
      queue.messages[0],
    );
    await expect(
      database
        .prepare(
          "SELECT status FROM workflow_runs WHERE tenant_id = ? AND id = ?",
        )
        .bind("tenant-a", run.id)
        .first<{ status: string }>(),
    ).resolves.toEqual({ status: "FAILED" });
  });

  it("pauses for approval, resumes the same step, and records the decision", async () => {
    const registry = createRegistry("always");
    const run = await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry,
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-approval",
    });
    const firstMessage = queue.messages.shift()!;
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        firstMessage,
      ),
    ).toBe("processed");
    await expect(
      database
        .prepare(
          "SELECT status FROM workflow_runs WHERE tenant_id = ? AND id = ?",
        )
        .bind("tenant-a", run.id)
        .first<{ status: string }>(),
    ).resolves.toEqual({ status: "WAITING_APPROVAL" });
    const approval = await database
      .prepare(
        "SELECT id FROM pending_approvals WHERE tenant_id = ? AND workflow_run_id = ?",
      )
      .bind("tenant-a", run.id)
      .first<{ id: string }>();

    if (!approval) throw new Error("Approval was not created.");
    await approveDurableWorkflow(database as unknown as D1Database, queue, {
      tenantId: "tenant-a",
      approvalId: approval.id,
      userId: "user-a",
      decision: "approved",
    });
    expect(queue.messages).toHaveLength(1);
    await expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        queue.messages[0],
      ),
    ).toBe("processed");
    expect(execution).toHaveBeenCalledTimes(1);
  });

  it("cancels pending work and denies cross-tenant execution and cancellation", async () => {
    const registry = createRegistry();
    const run = await createDurableWorkflow({
      database: database as unknown as D1Database,
      queue,
      registry,
      tenantId: "tenant-a",
      userId: "user-a",
      workflowId: "workflow-a",
      requestId: "request-cancel",
    });
    const message = queue.messages[0]!;
    await expect(
      requestWorkflowCancellation(
        database as unknown as D1Database,
        queue,
        "tenant-b",
        run.id,
        "user-b",
      ),
    ).rejects.toThrow("not found");
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        { ...message, tenantId: "tenant-b" },
      ),
    ).toBe("invalid");

    await requestWorkflowCancellation(
      database as unknown as D1Database,
      queue,
      "tenant-a",
      run.id,
      "user-a",
    );
    expect(
      await processWorkflowJob(
        database as unknown as D1Database,
        registry,
        queue,
        message,
      ),
    ).toBe("duplicate");
    expect(execution).not.toHaveBeenCalled();
  });
});
