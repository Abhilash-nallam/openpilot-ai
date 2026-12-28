-- Track each workflow action once per UTC day so queue retries do not spend quota again.
CREATE TABLE IF NOT EXISTS workers_ai_daily_usage_requests (
  usage_date TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  PRIMARY KEY (usage_date, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS workers_ai_daily_usage_request_limit
AFTER INSERT ON workers_ai_daily_usage_requests
BEGIN
  UPDATE workers_ai_daily_usage
  SET request_count = request_count + 1
  WHERE usage_date = NEW.usage_date AND request_count < 10;

  SELECT CASE
    WHEN changes() = 0 THEN RAISE(ABORT, 'OpenPilot daily AI request limit reached')
  END;
END;
