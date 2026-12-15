ALTER TABLE workflow_runs
  ADD COLUMN current_step_index INTEGER NOT NULL DEFAULT 0
    CHECK (current_step_index >= 0);

ALTER TABLE workflow_runs
  ADD COLUMN cancel_requested_at TEXT;

ALTER TABLE workflow_runs
  ADD COLUMN started_at TEXT;

ALTER TABLE workflow_runs
  ADD COLUMN completed_at TEXT;

ALTER TABLE workflow_runs
  ADD COLUMN lease_expires_at TEXT;

ALTER TABLE workflow_runs
  ADD COLUMN last_error TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN step_key TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN plugin_id TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN action_id TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN idempotency_key TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (attempt_count >= 0);

ALTER TABLE workflow_steps
  ADD COLUMN started_at TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN completed_at TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN error_message TEXT;

ALTER TABLE workflow_steps
  ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1));

CREATE UNIQUE INDEX workflow_steps_tenant_idempotency_idx
  ON workflow_steps(tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE pending_approvals
  ADD COLUMN step_index INTEGER NOT NULL DEFAULT 0
    CHECK (step_index >= 0);

ALTER TABLE pending_approvals
  ADD COLUMN decision_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE pending_approvals
  ADD COLUMN updated_at TEXT;

CREATE UNIQUE INDEX pending_approvals_one_pending_step_idx
  ON pending_approvals(tenant_id, workflow_run_id, step_index)
  WHERE status = 'pending';

CREATE TABLE workflow_queue_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  workflow_run_id TEXT NOT NULL,
  step_index INTEGER NOT NULL CHECK (step_index >= 0),
  job_type TEXT NOT NULL CHECK (job_type IN ('execute')),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'ENQUEUING', 'ENQUEUED', 'PROCESSING', 'COMPLETED', 'FAILED')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  available_at TEXT NOT NULL,
  lease_expires_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, workflow_run_id)
    REFERENCES workflow_runs(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX workflow_queue_jobs_outbox_idx
  ON workflow_queue_jobs(status, available_at, lease_expires_at);

CREATE INDEX workflow_queue_jobs_tenant_run_idx
  ON workflow_queue_jobs(tenant_id, workflow_run_id, step_index);

CREATE TABLE workflow_execution_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  workflow_run_id TEXT NOT NULL,
  step_index INTEGER,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (tenant_id, workflow_run_id)
    REFERENCES workflow_runs(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX workflow_execution_events_tenant_run_idx
  ON workflow_execution_events(tenant_id, workflow_run_id, created_at);

CREATE INDEX workflow_execution_events_tenant_created_idx
  ON workflow_execution_events(tenant_id, created_at);

CREATE TABLE workflow_run_actors (
  tenant_id TEXT NOT NULL,
  workflow_run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, workflow_run_id),
  FOREIGN KEY (tenant_id, workflow_run_id)
    REFERENCES workflow_runs(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id)
    REFERENCES tenant_members(tenant_id, user_id) ON DELETE CASCADE
);
