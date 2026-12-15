import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const migrationDirectory = new URL("../migrations/", import.meta.url);
const files = (await readdir(migrationDirectory))
  .filter((file) => /^\d+_[a-z0-9_]+\.sql$/.test(file))
  .sort();

if (files.length === 0) {
  throw new Error("No versioned SQL migrations found.");
}

const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON;");

for (const file of files) {
  const sql = await readFile(join(migrationDirectory.pathname, file), "utf8");
  database.exec(sql);
  console.log(`Validated ${file}`);
}

const tables = database
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
  .all()
  .map((row) => row.name);

for (const requiredTable of [
  "users",
  "tenants",
  "workflow_runs",
  "workflow_steps",
  "workflow_queue_jobs",
  "workflow_execution_events",
  "workflow_run_actors",
  "webhook_events",
  "email_verification_tokens",
  "workspace_invitations",
  "api_keys",
  "auth_rate_limits",
  "audit_events",
]) {
  if (!tables.includes(requiredTable)) {
    throw new Error(`Migration is missing required table: ${requiredTable}`);
  }
}

database.exec(`
  INSERT INTO tenants (id, name) VALUES ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B');
  INSERT INTO users (id, email) VALUES ('user-a', 'user-a@example.test');
  INSERT INTO tenant_members (tenant_id, user_id, role)
    VALUES ('tenant-a', 'user-a', 'owner');
  INSERT INTO conversations (id, tenant_id, user_id, channel)
    VALUES ('conversation-a', 'tenant-a', 'user-a', 'web');
`);

let crossTenantMessageRejected = false;
try {
  database
    .prepare(
      "INSERT INTO messages (id, tenant_id, conversation_id, direction, content) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      "message-b",
      "tenant-b",
      "conversation-a",
      "inbound",
      "must be rejected",
    );
} catch (error) {
  if (
    !(error instanceof Error) ||
    !error.message.includes("FOREIGN KEY constraint failed")
  ) {
    throw error;
  }
  crossTenantMessageRejected = true;
}

if (!crossTenantMessageRejected) {
  throw new Error(
    "Database schema allows a message to reference another tenant's conversation.",
  );
}

database.exec(`
  INSERT INTO workflows (id, tenant_id, owner_user_id, name, definition_json)
    VALUES ('workflow-a', 'tenant-a', 'user-a', 'Workflow A', '{"version":1,"steps":[]}');
  INSERT INTO workflow_runs (id, tenant_id, workflow_id, status, idempotency_key)
    VALUES ('run-a', 'tenant-a', 'workflow-a', 'PENDING', 'run-a');
  INSERT INTO workflow_run_actors (tenant_id, workflow_run_id, user_id)
    VALUES ('tenant-a', 'run-a', 'user-a');
`);

for (const [label, statement] of [
  [
    "workflow run actor",
    "INSERT INTO workflow_run_actors (tenant_id, workflow_run_id, user_id) VALUES ('tenant-b', 'run-a', 'user-a')",
  ],
  [
    "workflow queue job",
    "INSERT INTO workflow_queue_jobs (id, tenant_id, workflow_run_id, step_index, job_type, idempotency_key, status, available_at) VALUES ('job-b', 'tenant-b', 'run-a', 0, 'execute', 'job-b', 'PENDING', '2000-01-01T00:00:00.000Z')",
  ],
  [
    "workflow execution event",
    "INSERT INTO workflow_execution_events (id, tenant_id, workflow_run_id, event_type, details_json) VALUES ('event-b', 'tenant-b', 'run-a', 'TEST', '{}')",
  ],
]) {
  let rejected = false;
  try {
    database.exec(statement);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.includes("FOREIGN KEY constraint failed")
    ) {
      throw error;
    }
    rejected = true;
  }
  if (!rejected) {
    throw new Error(`Database schema allows a cross-tenant ${label}.`);
  }
}

database.close();
