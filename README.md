# AgentOS

AgentOS is a local-first backlog and execution harness for durable agent work.
Local Codex and Claude Code adapters use saved subscription CLI sessions by
default; provider API keys are optional fallbacks.

## Provider login

```sh
codex login status
claude auth status
```

If Codex is not authenticated, run `codex login`. If Claude is not
authenticated, start `claude` and use `/login`. AgentOS asks each CLI to use
its own saved authentication; it does not copy provider credentials into its
database, artifacts, or service configuration.

Run `./scripts/agentos doctor` to see `ready`, `login_required`, `unsupported`,
or `unavailable` for each provider.

## Tests

Run `npm test`. npm runs the `pretest` lifecycle first, which invokes
`npm run browser:install` (`playwright install chromium`). On a fresh machine,
this downloads Playwright's Chromium runtime, so the first run requires network
access and additional time and disk space. Later runs reuse the browser cache;
the install step is idempotent.

To provision Chromium explicitly before running tests:

```sh
npm run browser:install
```

## OpenClaw article capture

OpenClaw is the initial phone adapter for article capture. Install the capture-only `agentos-article` skill with the preview-first commands in [the runbook](docs/runbook.md); it submits readable Markdown to AgentOS over stdin and performs no wiki curation or downstream Slack/Jira action.

Direct Slack intake is outside this slice. Ordinary AgentOS runs remain MCP-free.
