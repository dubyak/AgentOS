import type { DatabaseSync } from "node:sqlite";

interface Migration {
  version: number;
  sql: string;
  requiresForeignKeysOff?: boolean;
  applies?(database: DatabaseSync): boolean;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_event_id TEXT NOT NULL,
        title TEXT NOT NULL,
        workflow TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_url TEXT,
        requested_engine TEXT,
        classification TEXT,
        project TEXT,
        metadata_json TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'inbox', 'ready', 'running', 'needs_review', 'blocked', 'failed', 'cancelled', 'completed'
        )),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source, source_event_id)
      );

      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN (
          'claimed', 'running', 'cancelling', 'completed', 'failed', 'cancelled'
        )),
        engine TEXT NOT NULL,
        process_id INTEGER,
        attempt_number INTEGER NOT NULL,
        attempt_token TEXT NOT NULL UNIQUE,
        lease_expires_at TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        output_text TEXT,
        error_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX one_active_run_per_work
      ON runs(work_item_id) WHERE status IN ('claimed','running','cancelling');

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX events_by_work_item ON events(work_item_id, id);

      CREATE TABLE reviews (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        decision_note TEXT
      );

      CREATE INDEX reviews_by_work_item ON reviews(work_item_id, requested_at);

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX artifacts_by_work_item ON artifacts(work_item_id, created_at);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE runs ADD COLUMN process_group_id INTEGER;
      ALTER TABLE runs ADD COLUMN process_started_at TEXT;
      ALTER TABLE runs ADD COLUMN process_ownership_token TEXT;
      ALTER TABLE runs ADD COLUMN retry_consumed INTEGER NOT NULL DEFAULT 1
        CHECK (retry_consumed IN (0, 1));

      CREATE TABLE worker_failures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        work_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        error_summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE runs ADD COLUMN workflow_id TEXT;
      ALTER TABLE runs ADD COLUMN workflow_version TEXT;

      CREATE TABLE workflow_versions (
        workflow_id TEXT NOT NULL,
        version TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        definition_hash TEXT NOT NULL CHECK (definition_hash GLOB 'sha256:*'),
        created_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, version)
      );

      CREATE TABLE run_stages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('deterministic','agent','human_gate')),
        position INTEGER NOT NULL CHECK (position >= 0),
        status TEXT NOT NULL CHECK (status IN (
          'pending','running','waiting_for_human','retrying','passed','failed','skipped','cancelled'
        )),
        started_at TEXT,
        ended_at TEXT,
        output_text TEXT,
        error_summary TEXT,
        UNIQUE(run_id, position),
        UNIQUE(run_id, stage_key)
      );
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE run_stages ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
        CHECK (attempt_count >= 0);
      UPDATE run_stages
      SET attempt_count = 1
      WHERE status IN ('running', 'retrying', 'passed', 'failed', 'cancelled');
    `,
  },
  {
    version: 5,
    requiresForeignKeysOff: true,
    sql: `
      CREATE TABLE work_items_new (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_event_id TEXT NOT NULL,
        title TEXT NOT NULL,
        workflow TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_url TEXT,
        requested_engine TEXT,
        classification TEXT,
        project TEXT,
        metadata_json TEXT,
        state TEXT NOT NULL CHECK (state IN (
          'inbox', 'ready', 'running', 'needs_input', 'needs_review', 'blocked', 'failed', 'cancelled', 'completed'
        )),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source, source_event_id)
      );

      INSERT INTO work_items_new (
        id, source, source_event_id, title, workflow, payload_json, source_url,
        requested_engine, classification, project, metadata_json, state, created_at, updated_at
      )
      SELECT
        id, source, source_event_id, title, workflow, payload_json, source_url,
        requested_engine, classification, project, metadata_json, state, created_at, updated_at
      FROM work_items;

      DROP TABLE work_items;
      ALTER TABLE work_items_new RENAME TO work_items;

      CREATE TABLE human_gates (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_key TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('input')),
        status TEXT NOT NULL CHECK (status IN ('pending','responded','cancelled')),
        round INTEGER NOT NULL CHECK (round >= 1),
        limit_snapshot INTEGER NOT NULL CHECK (limit_snapshot >= 1),
        request_hash TEXT NOT NULL CHECK (request_hash GLOB 'sha256:*'),
        request_json TEXT NOT NULL,
        response_json TEXT,
        requested_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        UNIQUE(run_id, kind, round)
      );
    `,
  },
  {
    version: 6,
    sql: `
      ALTER TABLE work_items ADD COLUMN mode_override TEXT
        CHECK (mode_override IS NULL OR mode_override IN (
          'workflow_default', 'direct', 'plan', 'deliberate', 'agent_selected', 'plan_only'
        ));
      ALTER TABLE work_items ADD COLUMN yolo INTEGER NOT NULL DEFAULT 0
        CHECK (yolo IN (0, 1));

      ALTER TABLE runs ADD COLUMN selected_mode TEXT
        CHECK (selected_mode IS NULL OR selected_mode IN (
          'workflow_default', 'direct', 'plan', 'deliberate', 'agent_selected', 'plan_only'
        ));
      ALTER TABLE runs ADD COLUMN resolved_mode TEXT
        CHECK (resolved_mode IS NULL OR resolved_mode IN (
          'direct', 'plan', 'agent_selected', 'plan_only'
        ));
      ALTER TABLE runs ADD COLUMN policy_snapshot_json TEXT;
      ALTER TABLE runs ADD COLUMN policy_snapshot_hash TEXT
        CHECK (
          (policy_snapshot_hash IS NULL AND policy_snapshot_json IS NULL)
          OR (
            policy_snapshot_json IS NOT NULL
            AND policy_snapshot_hash IS NOT NULL
            AND length(policy_snapshot_hash) = 64
            AND policy_snapshot_hash NOT GLOB '*[^0-9a-f]*'
          )
        );
      ALTER TABLE runs ADD COLUMN yolo INTEGER NOT NULL DEFAULT 0
        CHECK (yolo IN (0, 1));
      ALTER TABLE runs ADD COLUMN reduced_deliberation INTEGER NOT NULL DEFAULT 0
        CHECK (reduced_deliberation IN (0, 1));
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE agent_invocations (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        stage_key TEXT NOT NULL,
        role TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        profile_id TEXT NOT NULL,
        profile_version TEXT NOT NULL,
        profile_hash TEXT NOT NULL CHECK (
          length(profile_hash) = 64 AND profile_hash NOT GLOB '*[^0-9a-f]*'
        ),
        adapter TEXT NOT NULL,
        provider_family TEXT NOT NULL,
        model_id TEXT,
        execution_location TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','finished')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        result_status TEXT CHECK (result_status IS NULL OR result_status IN (
          'completed','needs_input','failed','cancelled','timed_out','unsupported'
        )),
        error_summary TEXT,
        FOREIGN KEY (run_id, stage_key)
          REFERENCES run_stages(run_id, stage_key) ON DELETE CASCADE,
        UNIQUE(run_id, stage_key, sequence),
        CHECK (
          (status = 'running' AND ended_at IS NULL AND result_status IS NULL AND error_summary IS NULL)
          OR (status = 'finished' AND ended_at IS NOT NULL AND result_status IS NOT NULL)
        )
      );

      CREATE INDEX agent_invocations_by_work_item
      ON agent_invocations(work_item_id, started_at, run_id, stage_key, sequence);
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE agent_invocations ADD COLUMN result_json TEXT;
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE agent_invocations ADD COLUMN profile_json TEXT
        CHECK (profile_json IS NULL OR json_valid(profile_json));
    `,
  },
  {
    version: 10,
    requiresForeignKeysOff: true,
    applies: (database) => database.prepare("PRAGMA table_info(runs)")
      .all()
      .some((column) => column.name === "work_item_id"),
    sql: `
      DROP INDEX IF EXISTS one_active_run_per_work;

      CREATE TABLE runs_new (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN (
          'claimed', 'running', 'cancelling', 'completed', 'failed', 'cancelled'
        )),
        engine TEXT NOT NULL,
        process_id INTEGER,
        attempt_number INTEGER NOT NULL,
        attempt_token TEXT NOT NULL UNIQUE,
        lease_expires_at TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        output_text TEXT,
        error_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        process_group_id INTEGER,
        process_started_at TEXT,
        process_ownership_token TEXT,
        retry_consumed INTEGER NOT NULL DEFAULT 1 CHECK (retry_consumed IN (0, 1)),
        workflow_id TEXT,
        workflow_version TEXT,
        selected_mode TEXT CHECK (selected_mode IS NULL OR selected_mode IN (
          'workflow_default', 'direct', 'plan', 'deliberate', 'agent_selected', 'plan_only'
        )),
        resolved_mode TEXT CHECK (resolved_mode IS NULL OR resolved_mode IN (
          'direct', 'plan', 'deliberate', 'agent_selected', 'plan_only'
        )),
        policy_snapshot_json TEXT,
        policy_snapshot_hash TEXT CHECK (
          (policy_snapshot_hash IS NULL AND policy_snapshot_json IS NULL)
          OR (
            policy_snapshot_json IS NOT NULL
            AND policy_snapshot_hash IS NOT NULL
            AND length(policy_snapshot_hash) = 64
            AND policy_snapshot_hash NOT GLOB '*[^0-9a-f]*'
          )
        ),
        yolo INTEGER NOT NULL DEFAULT 0 CHECK (yolo IN (0, 1)),
        reduced_deliberation INTEGER NOT NULL DEFAULT 0 CHECK (reduced_deliberation IN (0, 1))
      );

      INSERT INTO runs_new (
        id, work_item_id, status, engine, process_id, attempt_number, attempt_token, lease_expires_at,
        started_at, ended_at, exit_code, output_text, error_summary, created_at, updated_at,
        process_group_id, process_started_at, process_ownership_token, retry_consumed,
        workflow_id, workflow_version, selected_mode, resolved_mode, policy_snapshot_json,
        policy_snapshot_hash, yolo, reduced_deliberation
      )
      SELECT
        id, work_item_id, status, engine, process_id, attempt_number, attempt_token, lease_expires_at,
        started_at, ended_at, exit_code, output_text, error_summary, created_at, updated_at,
        process_group_id, process_started_at, process_ownership_token, retry_consumed,
        workflow_id, workflow_version, selected_mode, resolved_mode, policy_snapshot_json,
        policy_snapshot_hash, yolo, reduced_deliberation
      FROM runs;

      DROP TABLE runs;
      ALTER TABLE runs_new RENAME TO runs;

      CREATE UNIQUE INDEX one_active_run_per_work
      ON runs(work_item_id) WHERE status IN ('claimed','running','cancelling');
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE deliberation_candidates (
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK (round >= 1),
        planner_ordinal INTEGER NOT NULL CHECK (planner_ordinal >= 1),
        invocation_id TEXT NOT NULL REFERENCES agent_invocations(id) ON DELETE RESTRICT,
        candidate_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, round, planner_ordinal),
        UNIQUE (invocation_id),
        UNIQUE (candidate_artifact_id),
        UNIQUE (run_id, round, candidate_artifact_id)
      );

      CREATE TABLE deliberation_syntheses (
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK (round >= 1),
        invocation_id TEXT NOT NULL REFERENCES agent_invocations(id) ON DELETE RESTRICT,
        synthesized_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, round),
        UNIQUE (invocation_id),
        UNIQUE (synthesized_artifact_id)
      );

      CREATE TABLE deliberation_synthesis_candidates (
        run_id TEXT NOT NULL,
        round INTEGER NOT NULL CHECK (round >= 1),
        candidate_artifact_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position >= 0),
        PRIMARY KEY (run_id, round, position),
        UNIQUE (run_id, round, candidate_artifact_id),
        FOREIGN KEY (run_id, round)
          REFERENCES deliberation_syntheses(run_id, round) ON DELETE CASCADE,
        FOREIGN KEY (run_id, round, candidate_artifact_id)
          REFERENCES deliberation_candidates(run_id, round, candidate_artifact_id) ON DELETE RESTRICT
      );
    `,
  },
];

export function migrate(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  for (const migration of MIGRATIONS) {
    const foreignKeysEnabled = Number(
      database.prepare("PRAGMA foreign_keys").get()?.foreign_keys,
    ) === 1;
    let transactionOpen = false;
    try {
      if (migration.requiresForeignKeysOff && foreignKeysEnabled) {
        database.exec("PRAGMA foreign_keys=OFF");
      }
      database.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const applied = database
        .prepare("SELECT 1 AS applied FROM schema_migrations WHERE version = ?")
        .get(migration.version);
      if (!applied) {
        const applies = migration.applies?.(database) !== false;
        if (applies) database.exec(migration.sql);
        if (applies && migration.requiresForeignKeysOff) {
          const violations = database.prepare("PRAGMA foreign_key_check").all();
          if (violations.length > 0) throw new Error("Migration produced foreign key violations");
        }
        database
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
      }
      database.exec("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) database.exec("ROLLBACK");
      throw error;
    } finally {
      if (migration.requiresForeignKeysOff && foreignKeysEnabled) {
        database.exec("PRAGMA foreign_keys=ON");
      }
    }
  }
}
