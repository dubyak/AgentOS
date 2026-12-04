# AgentOS

A local-first backlog and execution harness for running coding agents on your own machine, built with TypeScript, Fastify, SQLite, and a browser workbench. It runs local adapters for Codex, Claude Code, and Cursor, plus an OpenClaw skill for article capture.

*Note: This is an archived personal R&D prototype built for macOS, not a hosted or production service.*

![AgentOS Flight Deck workbench](docs/images/workbench.png)

## What you can do with it

- **Queue work in one place:** Capture tasks from the browser workbench, CLI, or intake routines (General, Research, Coding, Article, Meeting follow-up, and Slack task).
- **Run coding agents in isolation:** Coding tasks execute inside linked Git worktrees (`agentos/<run-id>`) with isolated `HOME` directories and restricted tool settings.
- **Keep a human in the loop:** Pause runs for input, plan review, or explicit hash-bound approval before protected actions like applying a Git commit.
- **Inspect evidence locally:** Review outputs, diffs, test results, artifacts, and audit events backed by a local SQLite database.

## How it works

Every work item moves through a local queue, runs against an isolated provider CLI session, and waits for explicit approval before changing your main branch.

```mermaid
flowchart LR
  intake["Intake<br/>Workbench, CLI, or OpenClaw"] --> board[("Local SQLite Backlog<br/>Inbox -> Ready")]
  board --> runner["Provider Adapter<br/>Codex, Claude Code, or Cursor"]
  runner --> wt["Isolated Git Worktree<br/>Run code + configured tests"]
  wt --> gate{"Approval Gate<br/>Plan, output, git.apply<br/>bound to payloadHash"}
  gate -->|approved| merge["Local Fast-Forward Merge<br/>Never auto-pushes"]
```

### Workflows

In the workbench, choose **New work** to add an item to Inbox, then move it to Ready to execute. You can set planning mode (`Workflow default`, `Direct`, `Plan`, `Deliberate`) or toggle **YOLO** to skip planning and output review while still enforcing protected-action approvals.

- **General** and **Research:** Instruction-based intake for general tasks and research.
- **Coding:** Executes in a linked Git worktree for a local repo registered via `./scripts/agentos repository register --json -`. Runs the repo's configured tests, commits inside the worktree, and waits for `git.apply` approval before fast-forward merging. It never pushes.
- **Article:** Structured intake via the OpenClaw `agentos-article` skill (piping readable Markdown JSON to `agentos capture-article --json -`) or the CLI.
- **Meeting follow-up** and **Slack task:** Structured intake via the `meeting-intake` / `slack-intake` routines or `./scripts/agentos ingest --json -`. Ordinary provider runs stay MCP-free.

## Quick start

Requires Node.js 22.18+ and npm on macOS, plus at least one authenticated provider CLI.

```sh
git clone https://github.com/dubyak/AgentOS.git
cd AgentOS
npm ci
npm run build
./scripts/agentos start
```

Open <http://127.0.0.1:4310> in your browser and enter the local access key from `~/Library/Application Support/AgentOS/install-secret` (that runtime directory also holds `agentos.sqlite` and run artifacts). While the server is running, `./scripts/agentos open` opens the workbench with a one-time pairing URL. Set `AGENTOS_DATA_DIR` to point at a different directory, and stop the server with `Ctrl-C`.

### Provider login and doctor

Local adapters use saved subscription CLI sessions by default (`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` are optional fallbacks for Codex and Claude; Cursor uses its dedicated login). AgentOS never copies provider credentials into its database or artifacts.

```sh
codex login status          # or: codex login
claude auth status          # or: claude -> /login
./scripts/agentos login cursor
./scripts/agentos doctor
```

Each provider reports `ready`, `login_required`, `unsupported`, or `unavailable`. Codex is checked by default; set `AGENTOS_REQUIRED_ADAPTERS="codex,claude"` (or `cursor`) to check another set.

## Safety model

- **Local only:** `startAgentOS` binds strictly to `127.0.0.1:4310`, checks the canonical `Host` header, and requires an `HttpOnly` `SameSite=Strict` cookie, matching origin, and short-lived CSRF token for browser mutations. Do not expose it via a reverse proxy or tunnel.
- **Hash-bound approval gates:** Plan reviews, output reviews, and protected actions (`git.apply`) require explicit approval bound to the exact `payloadHash`. Stale or altered payloads are rejected, and external action kinds are refused in v1.
- **Provider isolation:** Provider runs use isolated `HOME` directories and restricted tool settings. On macOS, Cursor runs also enforce a private `sandbox-exec` profile with its own config/data root.
- **Persistence redaction:** Sensitive keys (`token`, `secret`, `password`, `authorization`, `cookie`, `api_key`), `Authorization` / `Bearer` headers, common token prefixes, and runtime secrets are redacted before hitting SQLite.

## Tests & documentation

```sh
npm test                    # builds, installs Playwright Chromium on first run, and runs Vitest + E2E
npm run browser:install     # optional: pre-install Chromium
```

- [docs/runbook.md](docs/runbook.md): installation checks, LaunchAgent reload commands, CLI intake/review, repo registration, recovery states, and backups.
- [docs/remote-access-threat-model.md](docs/remote-access-threat-model.md): trust boundaries and security requirements for any future non-local access phase.

Licensed under the [MIT license](LICENSE).
