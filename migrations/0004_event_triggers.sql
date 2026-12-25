ALTER TABLE workflow_runs ADD COLUMN input_context_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_context_json));

CREATE TABLE workflow_triggers (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('webhook', 'schedule', 'app_event')),
  event_name TEXT,
  secret_hash TEXT,
  interval_minutes INTEGER CHECK (interval_minutes IS NULL OR interval_minutes BETWEEN 1 AND 525600),
  next_run_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_fired_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (tenant_id, workflow_id) REFERENCES workflows(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES tenant_members(tenant_id, user_id) ON DELETE CASCADE,
  CHECK (
    (trigger_type = 'webhook' AND secret_hash IS NOT NULL AND event_name IS NOT NULL AND interval_minutes IS NULL AND next_run_at IS NULL)
    OR (trigger_type = 'app_event' AND secret_hash IS NULL AND event_name IS NOT NULL AND interval_minutes IS NULL AND next_run_at IS NULL)
    OR (trigger_type = 'schedule' AND secret_hash IS NULL AND event_name IS NULL AND (next_run_at IS NOT NULL OR enabled = 0))
  )
);
CREATE INDEX workflow_triggers_event_idx
  ON workflow_triggers(tenant_id, trigger_type, event_name, enabled);
CREATE INDEX workflow_triggers_schedule_idx
  ON workflow_triggers(enabled, trigger_type, next_run_at);
