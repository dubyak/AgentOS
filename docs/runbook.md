# AgentOS local runbook

Run these commands from the AgentOS repository unless a command explicitly changes directory.

## Install and build

```bash
npm ci
npm run build
```

The repository launcher compiles the source when build output is absent, so the installed `agentos` command does not depend on a pre-existing `dist` directory. Run `npm ci` first to install the pinned compiler and runtime dependencies, and run `npm run build` after changing source.

AgentOS stores its database and install secret in `~/Library/Application Support/AgentOS` by default. To use another location for every command in a session:

```bash
export AGENTOS_DATA_DIR="/absolute/path/to/agentos-data"
```

## Local-only security boundary

AgentOS is supported only on `127.0.0.1:4310`. Do not expose it with a public bind, port forward, tunnel, reverse proxy, container port publication, or remote browser session. Phase 7 remote execution is a deterministic fixture rail for testing durable background work; it does not provide remote UI access, callbacks, webhooks, live providers, or production external notification delivery.

Treat the runtime directory, database, backups, and `install-secret` as private to the local OS account. The local pairing URL contains a short-lived one-time token, not the installation secret. Do not copy either value into messages, tickets, logs, or URLs. A future non-local deployment requires the separately reviewed identity, authorization, TLS, replay protection, rate-limit, audit, revocation, and deployment controls in the [remote-access threat model](superpowers/specs/2026-08-13-remote-access-threat-model-design.md).

The Phase 7 acceptance guard fails before Node fixture code can use `fetch`, TCP, UDP/dgram, module-level DNS, callback/promise `Resolver` DNS, or common child-process launch APIs, including attempts caught by fixture code. Its no-network result excludes the legacy process-wrapper compatibility fixture because that case intentionally launches a local process; its successful compatibility run is not evidence of egress isolation.

## Check the installation

`doctor` is read-only. Before the first start it reports the missing database and secret; after start it checks the database, secret permissions, port, and required adapters. An occupied port passes only when the process responds as the authenticated AgentOS instance for this installation. Codex is required by default; set a comma-separated adapter list when the installation has different requirements:

```bash
./scripts/agentos doctor
AGENTOS_REQUIRED_ADAPTERS="codex,claude" ./scripts/agentos doctor
AGENTOS_REQUIRED_ADAPTERS=cursor ./scripts/agentos doctor
```

AgentOS uses provider subscription sessions by default. Check or establish them interactively before starting the service:

```bash
codex login status
codex login                 # only when status reports no login

claude auth status
claude                      # then use /login when login is required

./scripts/agentos login cursor
```

`doctor` reports one of four provider states under `adapters.details`: `ready`, `login_required`, `unsupported`, or `unavailable`. A ready provider also reports `subscription` or `api_key` as its authentication mode. The command never initiates login.

Cursor browser login uses AgentOS's dedicated Cursor configuration, data, and home directories. Its browser session is separate from, and does not reuse, personal Cursor state. Login installs a private global Cursor policy with sandbox mode enabled, an empty network allowlist, and hard denies for shell, network, MCP/web-fetch tools, sensitive reads, and secret writes. AgentOS runs Cursor's headless print mode without `--force`: native workspace Write/apply-patch edits remain available, while any tool that requires approval is rejected. The provider process can read its dedicated subscription state, but the model's native Read tool is explicitly denied both dedicated config and data roots. Before launch, AgentOS rejects broken workspace symlinks and any symlink chain that resolves outside the workspace; contained symlinks and the regular `.git` pointer file in a linked worktree remain supported. On macOS, every provider run also uses a private `sandbox-exec` profile: reads from the rest of the user home and all writes outside the exact workspace, run home/TMPDIR, and Cursor data directory are denied. A linked worktree's Git directory remains readable but not writable, and the AgentOS database, backups, and install secret stay denied even if the workspace is inside the runtime directory. Cursor cannot use its approval-gated Delete tool in this mode; remove files in a later supervised step when needed. `doctor` probes from a disposable read-only state and every run probes and hash-checks both boundaries; Cursor is `unsupported` when macOS `sandbox-exec` or any exact rule cannot be enforced.

Codex subscription runs let the Codex parent process use the existing `CODEX_HOME`, but model-generated commands receive an isolated `HOME`, no inherited shell environment, ignored user config and rules, and a permission profile that denies reads outside the run workspace except for minimal system runtime paths. Codex runs are ephemeral.

Claude subscription runs rely on the authentication owned by Claude Code. On macOS, Claude Code accesses its credential through Keychain. Model execution still receives an isolated `HOME` and configuration directory, an empty MCP configuration, no tools, plan permission mode, and no session persistence.

If `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` is explicitly present in the service environment, AgentOS uses that provider's API-key mode instead. API keys are passed only to the provider parent process and redacted from captured output. Do not place API keys or OAuth tokens directly in a LaunchAgent plist.

Missing login, expired authentication, and unsupported safety flags block the affected work item without automatic retry. An unpinned non-coding workflow may fall back once a provider reports usage exhaustion; a workflow explicitly pinned to Cursor remains blocked. Other adapters and queued work remain available.

## Start and stop

```bash
./scripts/agentos start
```

Open <http://127.0.0.1:4310>. When prompted, enter the local access key stored in the runtime directory's `install-secret` file. Stop the foreground service with `Ctrl-C`.

For the installed macOS LaunchAgent, rebuild before restarting the exact service label. Unload only this AgentOS service, then reload its existing plist:

```bash
npm run build
launchctl bootout "gui/$(id -u)/com.example.agentos" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.agentos.plist"
```

Verify the installation and the nonce-bound health response without printing the install secret:

```bash
./scripts/agentos doctor
health_nonce="$(openssl rand -hex 32)"
curl --fail --silent --show-error \
  "http://127.0.0.1:4310/api/health?nonce=$health_nonce"
```

The health JSON must identify `service` as `agentos`, echo the nonce, and include a 64-character hexadecimal proof. `doctor` verifies that proof against the private install secret.

## Ingest work

```bash
./scripts/agentos ingest --json - <<'JSON'
{
  "source": "manual",
  "source_event_id": "manual-read-only-example-001",
  "title": "Summarize a launch note",
  "workflow": "research",
  "payload": {
    "instructions": "Summarize this note in one sentence: The launch moved to Friday after final accessibility checks. Do not use tools or contact external systems."
  },
  "requested_engine": "codex",
  "classification": "internal"
}
JSON
```

The command prints the stable work-item ID. Queue it and inspect it with:

```bash
./scripts/agentos ready <work-item-id>
./scripts/agentos show <work-item-id>
./scripts/agentos list
```

`show` includes the item's runs, review requests, artifacts, and event timeline. Use the review ID it reports to decide a pending review:

```bash
./scripts/agentos approve <review-id> <payload-hash>
./scripts/agentos reject <review-id> <payload-hash>
```

Pass the exact `payloadHash` from the same `show` output you reviewed; AgentOS rejects a stale or changed payload.
V1 completes reviewed `agent.output` actions locally. It refuses approval for external action kinds because no trusted dispatcher is registered, so an approval cannot falsely report an undispatched side effect as complete.

## Run work with Cursor

Use the dedicated subscription profile, register each local coding repository once, then ingest and run work through the same AgentOS queue:

```bash
./scripts/agentos login cursor
./scripts/agentos repository register --json -
./scripts/agentos ingest --json -
./scripts/agentos ready <work-item-id>
./scripts/agentos start
./scripts/agentos show <work-item-id>
./scripts/agentos approve <git-apply-review-id> <payload-hash>
./scripts/agentos workspace abandon <run-id>
```

`repository register --json -` reads a local-only policy such as:

```json
{
  "id": "my-repository",
  "canonicalPath": "/absolute/path/to/repository",
  "allowedBaseBranches": ["main"],
  "targetBranch": "main",
  "testCommands": [["npm", "test"]]
}
```

For coding intake, use `workflow: "coding"`, `requested_engine: "cursor"`, and include the registered `repository_id` plus an allowed `base_ref` in the payload. Cursor edits only the AgentOS-created linked worktree. AgentOS runs the registered test commands there, creates one result commit, and leaves the primary checkout unchanged until the exact `git.apply` review is approved. Approval rechecks the repository, commit, diff, tests, and payload hash, then performs a fast-forward-only merge. It never pushes.

Recovery states have these meanings:

- `login_required`: run `./scripts/agentos login cursor`, confirm `AGENTOS_REQUIRED_ADAPTERS=cursor ./scripts/agentos doctor`, then ready a new or reconciled item. AgentOS does not read a Cursor API key.
- Stale base: the registered target branch moved after the run was prepared. The reviewed commit is not applied; inspect the retained worktree and start a new run from the current approved base.
- Dirty primary checkout: `git.apply` stops without touching the checkout. Commit, move, or otherwise resolve the local changes yourself, then retry only if every reviewed binding is still exact.
- Failed tests: no result commit or `git.apply` review is created. Inspect the immutable test evidence and start a corrected run.
- Unexpected Cursor config: a repository or worktree `.cursor/cli.json` or `.cursor/mcp.json` blocks execution because project policy can override AgentOS's global boundary. AgentOS never removes or ignores it; remove it only as an explicit repository decision, then start a new run.
- Unsupported submodules: v1 coding repositories and worktrees must not contain Git submodules. AgentOS rejects Gitlink mode `160000` before worktree creation, finalization, approval, recovery, or cleanup; use a repository without submodules rather than bypassing the check.
- Retained worktree: pending, rejected, blocked, cancelled, or uncertain work remains available under the run directory for inspection. It is not applied to the primary checkout.
- Explicit abandonment: after deciding the retained work is no longer needed, run `./scripts/agentos workspace abandon <run-id>`. AgentOS removes only the recognized unchanged worktree and its matching `agentos/<run-id>` branch, and records the terminal abandonment.

For a harmless live check, first run:

```bash
AGENTOS_REQUIRED_ADAPTERS=cursor ./scripts/agentos doctor
```

Use a non-coding Strategy item to verify the disposable workspace and output review. For the first coding check, create a new temporary Git repository with no remote, register a trivial local test, and verify `git remote` remains empty before and after approval. Do not use the AgentOS repository for that first check. Approve only `agent.output` or `git.apply`; do not invoke Slack, Jira, GitHub, Obsidian, publishing, push, or pull-request actions during these checks.

## Install routines and the `agentos` command

The installer is a dry run unless `--apply` is explicitly supplied. Preview both routine and command destinations first:

```bash
mkdir -p "$HOME/.claude/skills" "$HOME/.local/bin"
./scripts/install-routines.sh \
  --target "$HOME/.claude/skills" \
  --command-dir "$HOME/.local/bin"
```

If every printed destination is correct, apply that exact installation. The installer refuses to overwrite any existing routine or command:

```bash
./scripts/install-routines.sh \
  --target "$HOME/.claude/skills" \
  --command-dir "$HOME/.local/bin" \
  --apply
```

Add the command directory to `PATH` if it is not already present, then the stable command is available from any directory:

```bash
export PATH="$HOME/.local/bin:$PATH"
agentos doctor
```

## Install the OpenClaw article capture skill

OpenClaw remains the initial phone adapter for article capture. Its `agentos-article` workspace skill extracts readable source Markdown and metadata, submits one JSON envelope to the local `agentos capture-article --json -` command over stdin, and stops. It does not curate the wiki, advance AgentOS state, or contact Slack or Jira.

Preview the single destination first:

```bash
./scripts/install-openclaw-routine.sh --target "$HOME/Documents/vault/skills"
```

Apply only after the preview is correct:

```bash
./scripts/install-openclaw-routine.sh --target "$HOME/Documents/vault/skills" --apply
```

The target directory must already exist and must not be a symlink. The installer refuses an existing `agentos-article` destination and does not edit any OpenClaw skill, channel, memory, heartbeat, or configuration file.

Direct Slack intake is outside this article-capture slice. Ordinary AgentOS provider runs remain MCP-free.

## Back up the database

Stop AgentOS with `Ctrl-C` before copying the SQLite database, then run:

```bash
data_directory="${AGENTOS_DATA_DIR:-${HOME}/Library/Application Support/AgentOS}"
mkdir -p "$data_directory/backups"
cp -p "$data_directory/agentos.sqlite" "$data_directory/backups/agentos-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
```

Keep the `install-secret` file private. Database backups contain captured work and agent output and should receive the same protection as the live data directory.

## Recover from a backup

Stop AgentOS with `Ctrl-C`, identify the backup, preserve the current database at an atomically reserved path, and restore the selected copy. Record the printed safety-copy path for rollback:

```bash
prepare_agentos_recovery() (
  set -euo pipefail
  data_directory="${AGENTOS_DATA_DIR:-${HOME}/Library/Application Support/AgentOS}"
  backup_database="/absolute/path/to/agentos-backup.sqlite"
  data_directory="$(cd -- "$data_directory" && pwd -P)"
  current_database="$data_directory/agentos.sqlite"
  test -f "$current_database"
  test -f "$backup_database"
  current_database_backup="$(mktemp "$data_directory/agentos.sqlite.before-recovery.XXXXXX")"
  if ! cp -p -- "$current_database" "$current_database_backup"; then
    rm -f -- "$current_database_backup"
    exit 1
  fi
  printf 'Current database backup: %s\n' "$current_database_backup"
  cp -p -- "$backup_database" "$current_database"
)
prepare_agentos_recovery
./scripts/agentos doctor
./scripts/agentos start
```

If verification fails, stop AgentOS and restore the preserved database:

```bash
set -euo pipefail
data_directory="${AGENTOS_DATA_DIR:-${HOME}/Library/Application Support/AgentOS}"
data_directory="$(cd -- "$data_directory" && pwd -P)"
current_database_backup="/absolute/path/printed-by-prepare_agentos_recovery"
test -f "$current_database_backup"
cp -p -- "$current_database_backup" "$data_directory/agentos.sqlite"
```
