import type { DatabaseSync } from "node:sqlite";

interface Migration {
  version: number;
  sql: string;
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
];

export function migrate(database: DatabaseSync): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = database.prepare("SELECT version FROM schema_migrations");
    const record = database.prepare(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    );

    const appliedVersions = new Set(applied.all().map((row) => Number(row.version)));
    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) continue;
      database.exec(migration.sql);
      record.run(migration.version, new Date().toISOString());
    }

    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
