---
name: slack-intake
description: Use when a Claude scheduled task discovers Slack asks or commitments that should enter AgentOS.
---

# Slack Intake

## Core contract

Discover actionable Slack messages and submit each as one source event to `agentos ingest --json -`. AgentOS owns durable deduplication. Slack is read-only; do not search or create Jira issues, post messages, add reactions, mark messages read, write vault files, or update cursors.

## Workflow

1. Read the previous 24 hours relative to actual invocation time on every run. This fixed overlap is intentional.
2. Use the available Slack MCP operations:
   - `slack_read_channel` for each configured channel, paginating all results in the window.
   - `slack_read_thread` for replies under returned parent messages.
   - `slack_search_public_and_private` with `to:me` for mentions and direct-message asks, paginating all results in the window.
3. Keep messages that contain a concrete work ask directed at the configured user or a clear work commitment authored by that user. Exclude bots, empty messages, FYIs, resolved questions, scheduling chatter, and work clearly owned by someone else.
4. Normalize candidates by the immutable key `<channel_id>:<message_ts>`. Collapse duplicate discovery results by that exact key, sort by channel ID then numeric message timestamp, and process one message at a time.
5. For each candidate, submit exactly one JSON envelope on stdin. Do not bundle a thread, conversation, or multiple actions into one envelope. A reply is its own source event.

```json
{
  "source": "slack",
  "source_event_id": "C0123456789:1712345.000100",
  "title": "Draft the launch update",
  "workflow": "slack_task",
  "payload": {
    "channel_id": "C0123456789",
    "message_ts": "1712345.000100",
    "thread_ts": "1712300.000050",
    "sender_user_id": "U012EXAMPLE",
    "text": "Will, please draft the launch update by Friday."
  },
  "source_url": "https://example.slack.com/archives/C0123456789/p1712345000100",
  "classification": "internal"
}
```

Omit `thread_ts` when the message is not a reply. Derive a concise imperative title without changing the source key. Invoke `agentos ingest --json -` separately for every envelope, including events seen in prior runs; a repeated key must return the existing work item. If an ingest fails or its result is uncertain, retry the identical envelope. Never compensate with a downstream write.

## Common mistakes

| Mistake | Required behavior |
|---|---|
| Using timestamp alone | Prefix it with the channel ID. |
| Checking Jira for duplicates | Submit the stable key to AgentOS. |
| Advancing a cursor | Re-read the fixed overlap window. |
| Combining a thread | Submit one envelope per source message. |
| Writing to Slack or another sink | Stop after local AgentOS ingestion. |
