# Workflow event triggers

OpenPilot AI stores trigger definitions in D1 and starts runs through the existing durable workflow queue. Triggers are workspace-scoped and execute using the workflow creator's membership.

## Create a trigger

Send an authenticated request with `X-Tenant-ID` and a user session or API key with `workflow:execute`.

### Webhook

```http
POST /triggers
Content-Type: application/json
X-Tenant-ID: <tenant-id>

{
  "workflowId": "<workflow-id>",
  "triggerType": "webhook",
  "eventName": "message.received"
}
```

The response includes `webhookUrl` and `webhookSecret` once. Store the secret in the sending service's secret manager. OpenPilot AI stores only its SHA-256 hash.

Send events to the returned URL:

```http
POST /events/webhooks/<trigger-id>
Authorization: Bearer <webhook-secret>
Idempotency-Key: <stable-source-event-id>
Content-Type: application/json

{
  "event": "message.received",
  "message": "A student needs help"
}
```

A mismatched `event` value is acknowledged but ignored. Reusing the same idempotency key does not create a second run.

### Application event

Create an `app_event` trigger with an event name such as `form.submitted`, then send an authenticated request:

```http
POST /events/ingest
Content-Type: application/json
X-Tenant-ID: <tenant-id>

{
  "eventName": "form.submitted",
  "eventId": "form-42",
  "payload": {
    "message": "A new form was submitted"
  }
}
```

This common interface is suitable for app adapters that observe email, form, or record events. The adapter must call this endpoint; provider-specific OAuth/webhook subscriptions are configured separately.

### Schedule

Create an interval schedule:

```json
{
  "workflowId": "<workflow-id>",
  "triggerType": "schedule",
  "intervalMinutes": 60
}
```

Or a one-time schedule:

```json
{
  "workflowId": "<workflow-id>",
  "triggerType": "schedule",
  "runAt": "2030-01-01T09:00:00.000Z"
}
```

The existing Cloudflare cron runs every minute and claims due schedule rows before enqueueing them. One-time schedules disable themselves after firing.

## Use event data in an action

For string-valued action inputs, use a template such as:

```json
{
  "message": "{{event.message}}"
}
```

Nested values are supported (for example, `{{event.user.name}}`). The durable worker resolves the template from the event payload and validates the resolved input against the registered action schema before execution. Missing paths resolve to an empty string.

## Manage triggers

- `GET /triggers` lists triggers in the selected tenant.
- `DELETE /triggers/:triggerId` deletes a trigger.
- `POST /events/ingest` requires the `workflow:execute` permission.
- `POST /events/webhooks/:triggerId` requires the trigger-specific bearer secret.
