---
name: meeting-intake
description: Use when a Claude scheduled task finds completed Calendar events with Gemini meeting notes that should enter AgentOS.
---

# Meeting Intake

## Core contract

Submit one completed Calendar event as one source event to `agentos ingest --json -`. AgentOS owns durable deduplication and later retrieval of canonical notes. Do not read or copy the notes body, create Jira issues, write transcript or vault files, post to Slack, or update an external cursor.

## Workflow

1. On every run, use the Google Calendar MCP `list_events` operation for the previous 72 hours relative to actual invocation time. Keep only events whose end time is in the past.
2. Resolve the Notes by Gemini Google document without reading its body:
   - Prefer an event attachment whose title contains `Notes by Gemini`.
   - Otherwise use a `docs.google.com/document/d/...` link in the event description.
   - Extract the immutable Drive document ID from the URL. If no document pointer exists, skip the event; the overlap window will retry it later.
3. Collapse duplicate Calendar results by exact event ID, then sort by event end time and event ID.
4. For each event, submit exactly one JSON envelope on stdin. The Calendar event ID is the complete `source_event_id`; titles, dates, filenames, and document IDs are not deduplication keys.

```json
{
  "source": "google_meet",
  "source_event_id": "calendar-event-7f3c9a",
  "title": "Process follow-ups from AgentOS planning",
  "workflow": "meeting_followup",
  "payload": {
    "calendar_event_id": "calendar-event-7f3c9a",
    "notes_document_id": "1GeminiNotesDocumentId",
    "notes_document_url": "https://docs.google.com/document/d/1GeminiNotesDocumentId/edit",
    "ended_at": "2026-08-04T15:30:00Z"
  },
  "source_url": "https://docs.google.com/document/d/1GeminiNotesDocumentId/edit",
  "classification": "confidential"
}
```

Derive the concise title from the event summary without changing the source key. Invoke `agentos ingest --json -` separately for each event, including events seen in prior runs. If an ingest fails or its result is uncertain, retry the identical envelope. Never compensate with a downstream write.

## Common mistakes

| Mistake | Required behavior |
|---|---|
| Reading or embedding transcript text | Submit only the Calendar/Drive pointer and minimal metadata. |
| Using the notes filename or title as a key | Use the exact Calendar event ID. |
| Creating one item per action | Submit one item for the whole source event. |
| Checking Jira or the vault for duplicates | Submit the stable key to AgentOS. |
| Exporting notes or advancing a cursor | Stop after local AgentOS ingestion. |
