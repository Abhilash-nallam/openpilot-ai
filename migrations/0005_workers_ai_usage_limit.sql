-- Cap Workers AI inference on the preview Worker to ten requests per UTC day.
CREATE TABLE IF NOT EXISTS workers_ai_daily_usage (
  usage_date TEXT PRIMARY KEY,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0 AND request_count <= 10)
);
