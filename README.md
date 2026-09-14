# AgentOS

AgentOS is a local-first backlog and execution harness for durable agent work.
Local Codex and Claude Code adapters use saved subscription CLI sessions by
default; provider API keys are optional fallbacks.

The browser workbench tracks work from intake through execution, human input,
review, and completion. SQLite stores work items, run history, and review state.

## Quick start

Use Node.js 22.18 or newer and npm. The current local runtime targets macOS.
Install and authenticate a supported provider CLI before running agent work.

```sh
git clone https://github.com/dubyak/AgentOS.git
cd AgentOS
npm ci
npm run build
./scripts/agentos start
```

Open [the local workbench](http://127.0.0.1:4310). Enter the local access key
from `~/Library/Application Support/AgentOS/install-secret` when prompted.
The same runtime directory holds the database and run artifacts. Stop the
foreground server with Ctrl-C.

AgentOS is supported only on `127.0.0.1:4310`; it is not a public web service.
See [the runbook](docs/runbook.md) for configuration, installation checks,
repository registration, reviews, backups, and recovery.

## Creating work

Choose **New work**, enter a title and instructions, and select a workflow.
Created items enter Inbox; queue an item when it is ready to execute.

- **General** and **Research** support instruction-based intake.
- **Coding** requires an existing registered repository ID, an allowed base
  ref, and repository context. Relevant specifications are optional, one per
  line. Register the repository using the procedure in the runbook first.
- **Article**, **Meeting follow-up**, and **Slack task** require structured
  intake payloads. Their current form options do not collect those payloads;
  use the documented intake routines or CLI with the appropriate payload.

Planning mode and YOLO control orchestration. Protected actions still require
their own approval.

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
the build and `npm run browser:install` (`playwright install chromium`). On a fresh machine,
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
