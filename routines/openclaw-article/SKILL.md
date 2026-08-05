---
name: agentos-article
description: Capture a readable article from an existing OpenClaw phone channel and hand it to AgentOS.
---

# AgentOS Article Capture

## Trigger

Use this skill when a user sends a URL or article through an existing OpenClaw phone channel and explicitly asks to capture it. Natural-language intent must be explicit, such as “save this article” or “process this article.” A bare URL is insufficient; ask what the user wants instead of capturing it automatically.

## Capture and submit

1. Fetch the source and extract the complete readable article as Markdown, including its heading and meaningful body text. Capture the canonical source URL when available, the article title, the current ISO 8601 timestamp, and the channel name `openclaw`.
2. If readable source capture fails or the full body is unavailable, report the failure to the originating OpenClaw conversation and stop. Do not submit a partial body.
3. Build exactly one JSON payload with this envelope:

```json
{
  "source_url": "https://example.com/article",
  "title": "Article title",
  "raw_markdown": "# Article title\n\nCaptured source text...",
  "captured_at": "2026-08-05T14:30:00.000Z",
  "capture_channel": "openclaw",
  "requested_engine": "codex"
}
```

4. Serialize that complete envelope and send it on stdin to `agentos capture-article --json -` exactly once for the submission attempt. Raw article text must stay on stdin; never place it or the JSON payload in argv.
5. After a confirmed response, report the returned work-item ID to the originating conversation and stop. After an uncertain submission, retry the identical JSON payload without recapturing, editing, or adding fields. AgentOS deduplicates the retry.

## Hard boundaries

- Stop after capture submission. Do not curate or advance the resulting work item.
- Do not write any final wiki, source, concept, index, or log pages yourself.
- Do not post to Slack, do not create Jira issues, and do not advance AgentOS state.
- Do not call `ready`, approval, worker, or publication commands.
- Do not edit OpenClaw channels, skills, memory, heartbeat, or configuration.

## Common mistakes

| Mistake | Required behavior |
|---|---|
| Treating a pasted URL as consent | Require an explicit capture request. |
| Sending article text as a shell argument | Send one complete JSON envelope through stdin. |
| Submitting an excerpt after extraction fails | Report the capture failure and submit nothing. |
| Rebuilding a payload after a timeout | Retry the byte-for-byte identical payload. |
| Curating the wiki after capture | Stop after AgentOS acknowledges submission. |
