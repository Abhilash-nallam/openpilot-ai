-- Cap Workers AI inference on the preview Worker to ten requests per UTC day.
CREATE TABLE IF NOT EXISTS workers_ai_daily_usage (
  usage_date TEXT PRIMARY KEY,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0 AND request_count <= 10)
);

-- Upgrade the existing Telegram echo workflow to the AI reply action in preview.
UPDATE workflows
SET definition_json = json_set(
  definition_json,
  '$.steps[0].pluginId', 'telegram',
  '$.steps[0].actionId', 'aiReply',
  '$.steps[0].input', json_object(
    'message', '{{event.message}}',
    'chatId', '{{event.telegram.chatId}}'
  )
)
WHERE id IN (
  SELECT workflow_id FROM workflow_triggers
  WHERE id = 'b2bc1a61-1ca6-4830-912a-72fffd70b913'
    AND trigger_type = 'webhook'
)
AND json_valid(definition_json)
AND json_type(definition_json, '$.steps[0]') = 'object';
