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

## Check the installation

`doctor` is read-only. Before the first start it reports the missing database and secret; after start it checks the database, secret permissions, port, and required adapters. An occupied port passes only when the process responds as the authenticated AgentOS instance for this installation. Codex is required by default; set a comma-separated adapter list when the installation has different requirements:

```bash
./scripts/agentos doctor
AGENTOS_REQUIRED_ADAPTERS="codex,claude" ./scripts/agentos doctor
```

Codex passes the adapter check only when the required safety flags and a nonempty `OPENAI_API_KEY` are available. Interactive Codex login state and `auth.json` are deliberately ignored because a read-only agent could still read a real credential directory. Every run uses a private, empty `CODEX_HOME` under its isolated home; the API key is passed only to the Codex process, excluded from the agent shell environment, and redacted as an exact value from captured output.

Claude runs use an isolated configuration directory and require `ANTHROPIC_API_KEY`; an interactive Claude login outside AgentOS does not make the isolated adapter available.

## Start and stop

```bash
./scripts/agentos start
```

Open <http://127.0.0.1:4310>. When prompted, enter the local access key stored in the runtime directory's `install-secret` file. Stop the foreground service with `Ctrl-C`.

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
