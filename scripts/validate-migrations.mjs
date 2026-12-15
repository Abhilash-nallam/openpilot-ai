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
  "webhook_events",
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

database.close();
