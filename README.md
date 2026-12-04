# AgentOS

AgentOS is a local-first backlog and execution harness for durable agent work, built with TypeScript, Fastify, SQLite, and a browser workbench. It runs local adapters for Codex, Claude Code, and Cursor, plus an OpenClaw skill for article capture.

This project is shelved and is not production-ready. macOS is the supported runtime.

With AgentOS you can:

- Queue work items from the browser workbench, the CLI, or intake routines.
- Run tasks through local coding agents, with coding work isolated in linked Git worktrees.
- Pause runs for human input, plan review, or explicit approval before protected actions such as applying a Git commit.
- Review outputs, diffs, and test evidence in the workbench or CLI.
- Keep work items, run history, artifacts, and audit events in a local SQLite database.

## Quick start

Requires Node.js 22.18 or newer and npm on macOS. Install and authenticate at least one supported provider CLI before running agent work.

```sh
git clone <repository-url> agentos
cd agentos
npm ci
npm run build
./scripts/agentos start
```

Open <http://127.0.0.1:4310> in a browser. When prompted, enter the local access key from `~/Library/Application Support/AgentOS/install-secret`. That runtime directory also holds the SQLite database (`agentos.sqlite`) and run artifacts. Stop the foreground server with `Ctrl-C`.

While the server is running, `./scripts/agentos open` opens the workbench with a one-time pairing URL. Set `AGENTOS_DATA_DIR` to point AgentOS at a different runtime directory.

![AgentOS workbench](docs/images/workbench.png)

## Workflows

In the workbench, choose **New work** to create an item in Inbox, then move it to Ready when you want the worker to execute it. The form also exposes planning mode (`Workflow default`, `Direct`, `Plan`, `Deliberate`) and a **YOLO** option that skips planning and output review while still requiring approval for protected actions.

- **General**: instruction-based intake for general agent tasks.
- **Research**: instruction-based intake for research tasks.
- **Coding**: executes in a linked Git worktree (`agentos/<run-id>`) for a local repository registered with `./scripts/agentos repository register --json -`. Requires a registered repository ID, an allowed base ref, and repository context; relevant specifications are optional, one per line. AgentOS runs the repository's configured test commands in the worktree, commits the result there, and waits for a `git.apply` approval before fast-forward merging to the target branch. It never pushes.
- **Article**: structured intake for captured articles. The workbench form does not collect its payload; use the OpenClaw `agentos-article` skill (which pipes readable Markdown JSON to `agentos capture-article --json -` over stdin) or the CLI.
- **Meeting follow-up**: structured intake for meeting notes pointers. Use the `meeting-intake` routine or `./scripts/agentos ingest --json -` with the required payload.
- **Slack task**: structured intake for actionable Slack messages. Use the `slack-intake` routine or `./scripts/agentos ingest --json -` with the required payload. Direct Slack intake is outside the OpenClaw article capture slice, and ordinary provider runs stay MCP-free.

## Provider login and doctor

Local Codex, Claude Code, and Cursor adapters use saved subscription CLI sessions by default. `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` are optional fallbacks for Codex and Claude; Cursor uses only its dedicated subscription login. AgentOS does not copy provider credentials into its database, artifacts, or service configuration.

Check or set up provider logins before starting work:

```sh
codex login status
codex login                 # if not logged in

claude auth status
claude                      # then use /login if not logged in

./scripts/agentos login cursor
```

Run `./scripts/agentos doctor` to check the database, `install-secret` permissions, port `127.0.0.1:4310`, and adapter status. Each provider reports `ready`, `login_required`, `unsupported`, or `unavailable`. Codex is required by default; set `AGENTOS_REQUIRED_ADAPTERS` (for example, `AGENTOS_REQUIRED_ADAPTERS="codex,claude"` or `AGENTOS_REQUIRED_ADAPTERS=cursor`) to check another set.

## Safety model

- **Local only**: `startAgentOS` binds strictly to `127.0.0.1:4310` and rejects any other host or port. Requests require the canonical `Host` header, and browser mutations require an `HttpOnly` `SameSite=Strict` session cookie, matching origin, and a short-lived CSRF token. Do not expose AgentOS through a reverse proxy, port forward, or tunnel.
- **Approval gates**: plan reviews, output reviews, and protected actions (including `git.apply`) require explicit approval bound to the exact `payloadHash`. Stale or altered payloads are rejected. External action kinds are refused in v1 because no trusted dispatcher is registered.
- **Provider isolation**: Codex, Claude Code, and Cursor runs execute with isolated `HOME` directories and restricted tool settings. On macOS, Cursor runs also enforce a private `sandbox-exec` profile and a dedicated config and data root separate from personal Cursor state.
- **Redaction**: sensitive keys (`token`, `secret`, `password`, `authorization`, `cookie`, `api_key`), `Authorization` and `Bearer` headers, common token prefixes, and runtime secret values are redacted before persistence in SQLite.

## Tests

Run the full suite with:

```sh
npm test
```

`npm test` runs `pretest` first, which builds the project (`npm run build`) and runs `npm run browser:install` (`playwright install chromium`). On a fresh machine, this downloads Playwright's Chromium binary, so the first run requires network access, extra time, and disk space. Later runs reuse the cached browser.

To install Chromium ahead of time:

```sh
npm run browser:install
```

## Documentation

- [docs/runbook.md](docs/runbook.md): installation checks, LaunchAgent reload commands, CLI intake and review commands, Cursor repository registration, recovery states, routine installers, and database backup and restore.
- [docs/remote-access-threat-model.md](docs/remote-access-threat-model.md): trust boundaries and security requirements for any future non-local access phase.
