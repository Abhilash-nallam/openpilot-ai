CREATE TABLE IF NOT EXISTS event_x_events (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'sending', 'sent', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  notified_at TEXT,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS event_x_events_due_idx
  ON event_x_events (status, scheduled_at);

CREATE INDEX IF NOT EXISTS event_x_events_chat_idx
  ON event_x_events (chat_id, status, scheduled_at);

CREATE TABLE IF NOT EXISTS event_x_drafts (
  chat_id TEXT PRIMARY KEY,
  step TEXT NOT NULL CHECK (step IN ('title', 'datetime')),
  title TEXT,
  updated_at TEXT NOT NULL
);
