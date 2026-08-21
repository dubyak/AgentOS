import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { migrate } from "../src/db/migrations.js";
import {
  AgentRepository,
  parseAgentInvocationResult,
  RunAttemptNotActiveError,
  type DeliberationCandidateRecord,
  type StagedRecoveryResult,
} from "../src/db/repository.js";
import { defaultProfileRegistry, ProfileRegistry } from "../src/runner/profile-registry.js";
import { canonicalProfileBytes, parseAgentProfile, profileHash } from "../src/runner/profile.js";
import { GENERAL_WORKFLOW_V1_1 } from "../src/workflows/definition.js";
import { CODING_WORKFLOW_PACK } from "../src/workflows/pack.js";
import { writeWorkflowPackResult } from "../src/workflows/pack-result.js";

const slackEnvelope = {
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Draft the launch update",
  workflow: "slack_task" as const,
  payload: { channel: "C123", text: "Draft the launch update" },
};

const generalEnvelope = {
  ...slackEnvelope,
  source_event_id: "general-workflow",
  workflow: "general" as const,
  mode: "direct" as const,
  yolo: false,
};

const codingEnvelope = {
  ...slackEnvelope,
  source_event_id: "coding-workflow",
  workflow: "coding" as const,
  payload: {
    instructions: "Draft the launch update",
    repository_id: "agentos-test",
    base_ref: "main",
    repository: "agentos/service",
    relevant_specs: ["docs/workflows.md"],
  },
};

const resolvedFakeProfile = defaultProfileRegistry.resolve({
  role: "executor",
  requiredCapabilities: ["testing"],
  classification: "internal",
  requestedEngine: "fake",
}, { fake: { status: "ready" } });

function resolvedRemoteProfile(role: string, requiredCapabilities: string[]) {
  return defaultProfileRegistry.resolve({
    role,
    requiredCapabilities: [...requiredCapabilities, "background"],
    classification: "internal",
    requestedEngine: "cursor_cloud_fixture",
  }, { cursor_cloud_fixture: { status: "ready" } });
}

function invocationInput(workItemId: string, stageKey = "execute") {
  return {
    workItemId,
    stageKey,
    role: "executor",
    resolvedProfile: resolvedFakeProfile,
  };
}

const GENERAL_DEFAULT_POLICY_SNAPSHOT = "{\"definition\":{\"id\":\"general\",\"version\":\"2.0.0\"},\"policy\":{\"defaultMode\":\"agent_selected\",\"fallback\":{\"insufficientPlanners\":\"single_planner\"},\"gates\":{\"output\":\"required\",\"plan\":\"required\",\"protectedActions\":\"required\"},\"limits\":{\"clarificationRounds\":3,\"outputRevisions\":2,\"planRevisions\":2},\"planning\":{\"count\":1,\"selectors\":[{\"capability\":\"planning\"}]},\"roles\":{\"executor\":{\"selectors\":[{\"capability\":\"execution\"}]}}},\"reducedDeliberation\":false,\"resolvedMode\":\"agent_selected\",\"selectedMode\":\"workflow_default\",\"yolo\":false}";

const articleEnvelope = {
  ...slackEnvelope,
  source_event_id: "article-workflow",
  workflow: "article" as const,
  payload: {
    raw_relative_path: "Research/karpathy-llm-wiki/raw/article--aaaaaaaaaaaa.md",
    captured_at: "2026-08-05T14:30:00.000Z",
    capture_channel: "openclaw",
  },
};

const researchEnvelope = {
  ...slackEnvelope,
  source_event_id: "research-workflow",
  workflow: "research" as const,
  payload: { instructions: "Compare this harness." },
  project: "AgentOS",
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createRepositoryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-repository-"));
  const databasePath = join(directory, "agentos.sqlite");
  const database = openDatabase(databasePath);
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { database, databasePath, directory, repository: new AgentRepository(database) };
}

function createSensitiveRepositoryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-repository-sensitive-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    database,
    repository: new AgentRepository(database, { sensitiveValues: ["installation-secret"] }),
  };
}

function createRepository(): AgentRepository {
  return createRepositoryFixture().repository;
}

const inputGateRequest = {
  questions: [{ id: "project", prompt: "Which project should I use?" }],
  reason: "The request names no project.",
  suggestedAssumptions: ["Use AgentOS"],
} as const;

function claimExecutingGeneralRun(repository: AgentRepository, sourceEventId: string) {
  const item = repository.ingest({ ...generalEnvelope, source_event_id: sourceEventId });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  return { item, claim };
}

function claimExecutingResearchRun(repository: AgentRepository, sourceEventId: string) {
  const item = repository.ingest({
    ...researchEnvelope,
    source_event_id: sourceEventId,
    mode: "direct",
    yolo: false,
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  const resolvedProfile = defaultProfileRegistry.resolve({
    role: "executor",
    requiredCapabilities: ["research", "public_web_read"],
    classification: "internal",
    requestedEngine: "fake",
  }, { fake: { status: "ready" } });
  const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
    workItemId: item.id,
    stageKey: "execute",
    role: "executor",
    resolvedProfile,
  });
  const output = JSON.stringify({
    title: "Repository research",
    markdown: "Bound result. [source:s1]",
    sources: [{ id: "s1", url: "https://example.com", title: "Example" }],
  });
  repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
    status: "completed",
    result: { status: "completed", output, artifacts: [] },
  });
  return { item, claim, invocation, output };
}

function claimPlanningRun(
  repository: AgentRepository,
  sourceEventId: string,
  mode: "plan" | "plan_only" = "plan",
) {
  const item = repository.ingest({
    ...generalEnvelope,
    source_event_id: sourceEventId,
    mode,
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
  return { item, claim };
}

function claimDeliberatingRun(repository: AgentRepository, sourceEventId: string) {
  const item = repository.ingest({
    ...generalEnvelope,
    source_event_id: sourceEventId,
    mode: "deliberate",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
  return { item, claim };
}

function recordDeliberationArtifact(
  repository: AgentRepository,
  runId: string,
  attemptToken: string,
  name: string,
  kind: "agent.plan_candidate" | "agent.plan",
  metadata: Record<string, unknown> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-deliberation-artifact-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `${name}.md`);
  const text = `# ${name}\n`;
  writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o400);
  return repository.recordRunArtifact(runId, attemptToken, {
    kind,
    path,
    metadata,
  });
}

function recordPlanArtifact(
  repository: AgentRepository,
  runId: string,
  attemptToken: string,
  round: number,
  plan = `# Plan ${round}\n\nExecute safely.`,
) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-plan-artifact-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `plan-${round}.md`);
  writeFileSync(path, plan, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o400);
  const artifactHash = createHash("sha256").update(plan, "utf8").digest("hex");
  const artifact = repository.recordRunArtifact(runId, attemptToken, {
    kind: "agent.plan",
    path,
    metadata: {
      label: `Plan ${round}`,
      media_type: "text/markdown",
      sha256: artifactHash,
      bytes: Buffer.byteLength(plan, "utf8"),
    },
  });
  return { artifact, artifactHash, plan };
}

function claimStaleArticleContinuation(
  repository: AgentRepository,
  database: DatabaseSync,
  sourceEventId: string,
) {
  const item = repository.ingest({
    ...articleEnvelope,
    source_event_id: sourceEventId,
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(claim.run.id);
  database.prepare(`
    UPDATE runs
    SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
        policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
    WHERE id = ?
  `).run(claim.run.id);
  const paused = repository.pauseRunForInput(
    claim.run.id,
    claim.run.attemptToken,
    inputGateRequest,
  );
  if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
  repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
  const claimedAt = new Date("2026-08-04T12:00:00.000Z");
  const stale = repository.claimInputContinuation({ leaseMs: 1_000, now: claimedAt })!;
  const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
  const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;
  return { item, gate: paused.gate, stale, recoveredAt, recovery };
}

function claimStaleResearchContinuation(
  repository: AgentRepository,
  database: DatabaseSync,
  sourceEventId: string,
) {
  const item = repository.ingest({ ...researchEnvelope, source_event_id: sourceEventId });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" })!;
  database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(claim.run.id);
  database.prepare(`
    UPDATE runs
    SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
        policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
    WHERE id = ?
  `).run(claim.run.id);
  const paused = repository.pauseRunForInput(
    claim.run.id,
    claim.run.attemptToken,
    inputGateRequest,
  );
  if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
  repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
  const claimedAt = new Date("2026-08-04T12:00:00.000Z");
  const stale = repository.claimInputContinuation({ leaseMs: 1_000, now: claimedAt })!;
  const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
  const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;
  return { item, gate: paused.gate, stale, recoveredAt, recovery };
}

describe("AgentRepository", () => {
  it("applies the versioned schema and required connection pragmas", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migrations-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });

    const tables = database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name)
      .sort();
    expect(tables).toEqual([
      "agent_invocations",
      "artifacts",
      "coding_workspaces",
      "deliberation_candidates",
      "deliberation_syntheses",
      "deliberation_synthesis_candidates",
      "events",
      "human_gates",
      "notification_outbox",
      "remote_job_observations",
      "remote_jobs",
      "repository_catalog",
      "reviews",
      "run_stages",
      "runs",
      "schema_migrations",
      "work_items",
      "worker_failures",
      "workflow_versions",
    ]);
    expect(database.prepare("SELECT version FROM schema_migrations").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
    ]);
    expect(database.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(database.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(database.prepare("PRAGMA table_info(runs)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "retry_consumed", dflt_value: "1" }),
        expect.objectContaining({ name: "selected_mode", notnull: 0 }),
        expect.objectContaining({ name: "resolved_mode", notnull: 0 }),
        expect.objectContaining({ name: "policy_snapshot_json", notnull: 0 }),
        expect.objectContaining({ name: "policy_snapshot_hash", notnull: 0 }),
        expect.objectContaining({ name: "yolo", notnull: 1, dflt_value: "0" }),
        expect.objectContaining({ name: "reduced_deliberation", notnull: 1, dflt_value: "0" }),
      ]),
    );
    expect(database.prepare("PRAGMA table_info(work_items)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mode_override", notnull: 0 }),
        expect.objectContaining({ name: "yolo", notnull: 1, dflt_value: "0" }),
      ]),
    );
    expect(database.prepare("PRAGMA table_info(run_stages)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "attempt_count", dflt_value: "0" })]),
    );
    expect(database.prepare("PRAGMA table_info(human_gates)").all().map((row) => row.name)).toEqual([
      "id",
      "work_item_id",
      "run_id",
      "stage_key",
      "kind",
      "status",
      "round",
      "limit_snapshot",
      "request_hash",
      "request_json",
      "response_json",
      "requested_at",
      "resolved_at",
      "resolved_by",
      "binding_json",
      "binding_hash",
    ]);
    expect(database.prepare("PRAGMA foreign_key_list(human_gates)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "runs", from: "run_id", to: "id", on_delete: "CASCADE" }),
        expect.objectContaining({ table: "work_items", from: "work_item_id", to: "id", on_delete: "CASCADE" }),
      ]),
    );
    const gateTableSql = String(database.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'human_gates'",
    ).get()?.sql);
    expect(gateTableSql).toContain("UNIQUE(run_id, kind, round)");
    expect(gateTableSql).toContain("request_hash GLOB 'sha256:*'");
  });

  it("upgrades populated migration-10 databases with empty deliberation lineage tables", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-11-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    const legacyRepository = new AgentRepository(legacyDatabase);
    const item = legacyRepository.ingest({ ...generalEnvelope, source_event_id: "legacy-v10-lineage" });
    legacyRepository.transition(item.id, "ready");
    const claim = legacyRepository.claimNext({ engine: "fake" })!;
    const artifact = legacyRepository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "legacy.artifact",
      path: "/tmp/legacy-v10.txt",
    });
    legacyDatabase.exec(`
      DROP TABLE IF EXISTS deliberation_synthesis_candidates;
      DROP TABLE IF EXISTS deliberation_syntheses;
      DROP TABLE IF EXISTS deliberation_candidates;
      DELETE FROM schema_migrations WHERE version = 11;
    `);
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database);

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all())
      .toEqual(Array.from({ length: 18 }, (_, index) => ({ version: index + 1 })));
    expect(repository.getWorkItem(item.id)).toMatchObject({ id: item.id, state: "running" });
    expect(repository.listRuns(item.id)).toEqual([expect.objectContaining({ id: claim.run.id })]);
    expect(repository.getArtifact(artifact.id)).toEqual(artifact);
    expect(database.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name LIKE 'deliberation_%'
      ORDER BY name
    `).all()).toEqual([
      { name: "deliberation_candidates" },
      { name: "deliberation_syntheses" },
      { name: "deliberation_synthesis_candidates" },
    ]);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("applies migrations 10 and 11 to populated migration-9 databases", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-9-to-11-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    const legacyRepository = new AgentRepository(legacyDatabase);
    const item = legacyRepository.ingest({ ...generalEnvelope, source_event_id: "legacy-v9-lineage" });
    legacyRepository.transition(item.id, "ready");
    const claim = legacyRepository.claimNext({ engine: "fake" })!;
    legacyRepository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    legacyRepository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    legacyRepository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const invocation = legacyRepository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );
    const artifact = legacyRepository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "legacy.artifact",
      path: "/tmp/legacy-v9.txt",
    });
    legacyDatabase.exec("PRAGMA foreign_keys=OFF");
    legacyDatabase.exec(`
      BEGIN IMMEDIATE;
      DROP INDEX IF EXISTS one_active_run_per_work;
      CREATE TABLE runs_v9 (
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
          'direct', 'plan', 'agent_selected', 'plan_only'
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
      INSERT INTO runs_v9 SELECT * FROM runs;
      DROP TABLE runs;
      ALTER TABLE runs_v9 RENAME TO runs;
      CREATE UNIQUE INDEX one_active_run_per_work
      ON runs(work_item_id) WHERE status IN ('claimed','running','cancelling');
      DROP TABLE IF EXISTS deliberation_synthesis_candidates;
      DROP TABLE IF EXISTS deliberation_syntheses;
      DROP TABLE IF EXISTS deliberation_candidates;
      DELETE FROM schema_migrations WHERE version IN (10, 11);
      COMMIT;
    `);
    legacyDatabase.exec("PRAGMA foreign_keys=ON");
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all())
      .toEqual(Array.from({ length: 18 }, (_, index) => ({ version: index + 1 })));
    const repository = new AgentRepository(database);
    expect(repository.getWorkItem(item.id)).toMatchObject({ id: item.id, state: "running" });
    expect(repository.listRuns(item.id)).toEqual([expect.objectContaining({ id: claim.run.id })]);
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toEqual([
      expect.objectContaining({ id: invocation.id }),
    ]);
    expect(repository.getArtifact(artifact.id)).toEqual(artifact);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("persists fenced ordered deliberation candidate and synthesis lineage", () => {
    const { database, repository } = createSensitiveRepositoryFixture();
    const first = claimDeliberatingRun(repository, "deliberation-lineage");
    const firstInvocation = repository.startAgentInvocation(
      first.claim.run.id,
      first.claim.run.attemptToken,
      invocationInput(first.item.id, "plan"),
    );
    const firstArtifact = recordDeliberationArtifact(
      repository,
      first.claim.run.id,
      first.claim.run.attemptToken,
      "candidate-one",
      "agent.plan_candidate",
      { candidate_text: "Candidate contains installation-secret" },
    );
    const firstCandidate = repository.recordDeliberationCandidate(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 1,
        invocationId: firstInvocation.id,
        candidateArtifactId: firstArtifact.id,
      },
    );

    expect(firstCandidate).toMatchObject({
      runId: first.claim.run.id,
      workItemId: first.item.id,
      round: 1,
      plannerOrdinal: 1,
      invocationId: firstInvocation.id,
      candidateArtifactId: firstArtifact.id,
    });
    expect(Object.isFrozen(firstCandidate)).toBe(true);
    expect(() => {
      (firstCandidate as unknown as { plannerOrdinal: number }).plannerOrdinal = 99;
    }).toThrow(TypeError);
    expect(JSON.stringify(firstArtifact.metadata)).not.toContain("installation-secret");
    expect(JSON.stringify(repository.events(first.item.id))).not.toContain("installation-secret");
    expect(() => repository.verifyPlanArtifact(firstArtifact.id)).toThrow("Artifact is not an agent plan");

    const duplicateInvocation = repository.startAgentInvocation(
      first.claim.run.id,
      first.claim.run.attemptToken,
      invocationInput(first.item.id, "plan"),
    );
    const duplicateArtifact = recordDeliberationArtifact(
      repository,
      first.claim.run.id,
      first.claim.run.attemptToken,
      "candidate-duplicate",
      "agent.plan_candidate",
    );
    expect(() => repository.recordDeliberationCandidate(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 1,
        invocationId: duplicateInvocation.id,
        candidateArtifactId: duplicateArtifact.id,
      },
    )).toThrow(/UNIQUE constraint failed/);
    expect(() => repository.recordDeliberationCandidate(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 2,
        invocationId: firstInvocation.id,
        candidateArtifactId: duplicateArtifact.id,
      },
    )).toThrow(/UNIQUE constraint failed/);

    const secondInvocation = repository.startAgentInvocation(
      first.claim.run.id,
      first.claim.run.attemptToken,
      invocationInput(first.item.id, "plan"),
    );
    const secondArtifact = recordDeliberationArtifact(
      repository,
      first.claim.run.id,
      first.claim.run.attemptToken,
      "candidate-two",
      "agent.plan_candidate",
    );
    const secondCandidate = repository.recordDeliberationCandidate(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 2,
        invocationId: secondInvocation.id,
        candidateArtifactId: secondArtifact.id,
      },
    );
    const foreign = claimDeliberatingRun(repository, "deliberation-lineage-foreign");
    const foreignArtifact = recordDeliberationArtifact(
      repository,
      foreign.claim.run.id,
      foreign.claim.run.attemptToken,
      "foreign-candidate",
      "agent.plan_candidate",
    );
    const foreignInvocation = repository.startAgentInvocation(
      foreign.claim.run.id,
      foreign.claim.run.attemptToken,
      invocationInput(foreign.item.id, "plan"),
    );
    const foreignCandidate = repository.recordDeliberationCandidate(
      foreign.claim.run.id,
      foreign.claim.run.attemptToken,
      {
        workItemId: foreign.item.id,
        round: 1,
        plannerOrdinal: 1,
        invocationId: foreignInvocation.id,
        candidateArtifactId: foreignArtifact.id,
      },
    );
    expect(() => repository.recordDeliberationCandidate(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 3,
        invocationId: duplicateInvocation.id,
        candidateArtifactId: foreignArtifact.id,
      },
    )).toThrow("Candidate artifact does not belong to this run");
    expect(() => repository.recordDeliberationCandidate(
      first.claim.run.id,
      "stale-token",
      {
        workItemId: first.item.id,
        round: 1,
        plannerOrdinal: 3,
        invocationId: duplicateInvocation.id,
        candidateArtifactId: duplicateArtifact.id,
      },
    )).toThrow(RunAttemptNotActiveError);

    repository.transitionRunStage(first.claim.run.id, first.claim.run.attemptToken, "plan", "passed");
    repository.transitionRunStage(first.claim.run.id, first.claim.run.attemptToken, "synthesis", "running");
    const synthesisInvocation = repository.startAgentInvocation(
      first.claim.run.id,
      first.claim.run.attemptToken,
      invocationInput(first.item.id, "synthesis"),
    );
    const synthesisArtifact = recordDeliberationArtifact(
      repository,
      first.claim.run.id,
      first.claim.run.attemptToken,
      "synthesis",
      "agent.plan",
    );
    const synthesis = repository.recordDeliberationSynthesis(
      first.claim.run.id,
      first.claim.run.attemptToken,
      {
        workItemId: first.item.id,
        round: 1,
        invocationId: synthesisInvocation.id,
        synthesizedArtifactId: synthesisArtifact.id,
        candidateIds: [secondCandidate.candidateArtifactId, firstCandidate.candidateArtifactId],
      },
    );

    const candidates = repository.listDeliberationCandidates(first.item.id, first.claim.run.id);
    expect(candidates).toEqual([
      firstCandidate,
      secondCandidate,
    ]);
    expect(Object.isFrozen(candidates)).toBe(true);
    expect(candidates.every(Object.isFrozen)).toBe(true);
    expect(() => {
      (candidates as unknown as DeliberationCandidateRecord[]).pop();
    }).toThrow(TypeError);
    expect(synthesis).toMatchObject({
      runId: first.claim.run.id,
      workItemId: first.item.id,
      round: 1,
      invocationId: synthesisInvocation.id,
      synthesizedArtifactId: synthesisArtifact.id,
      candidateIds: [secondCandidate.candidateArtifactId, firstCandidate.candidateArtifactId],
    });
    expect(Object.isFrozen(synthesis)).toBe(true);
    expect(Object.isFrozen(synthesis.candidateIds)).toBe(true);
    expect(() => {
      (synthesis.candidateIds as unknown as string[]).push(foreignCandidate.candidateArtifactId);
    }).toThrow(TypeError);
    const loadedSynthesis = repository.getDeliberationSynthesis(first.item.id, first.claim.run.id, 1)!;
    expect(loadedSynthesis).toEqual(synthesis);
    expect(Object.isFrozen(loadedSynthesis)).toBe(true);
    expect(Object.isFrozen(loadedSynthesis.candidateIds)).toBe(true);
    expect(() => database.prepare(`
      INSERT INTO deliberation_synthesis_candidates (run_id, round, candidate_artifact_id, position)
      VALUES (?, ?, ?, ?)
    `).run(first.claim.run.id, 1, foreignCandidate.candidateArtifactId, 2)).toThrow();
  });

  it("preserves version-4 rows and foreign keys while adding input gates", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-5-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    legacyDatabase.exec("PRAGMA foreign_keys=OFF");
    legacyDatabase.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE work_items_v4 (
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
      INSERT INTO work_items_v4 (
        id, source, source_event_id, title, workflow, payload_json, source_url,
        requested_engine, classification, project, metadata_json, state, created_at, updated_at
      )
      SELECT
        id, source, source_event_id, title, workflow, payload_json, source_url,
        requested_engine, classification, project, metadata_json, state, created_at, updated_at
      FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v4 RENAME TO work_items;
      DROP TABLE IF EXISTS human_gates;
      ALTER TABLE runs DROP COLUMN selected_mode;
      ALTER TABLE runs DROP COLUMN resolved_mode;
      ALTER TABLE runs DROP COLUMN policy_snapshot_hash;
      ALTER TABLE runs DROP COLUMN policy_snapshot_json;
      ALTER TABLE runs DROP COLUMN yolo;
      ALTER TABLE runs DROP COLUMN reduced_deliberation;
      DELETE FROM schema_migrations WHERE version = 5;
      DELETE FROM schema_migrations WHERE version = 6;
      COMMIT;
    `);
    legacyDatabase.exec("PRAGMA foreign_keys=ON");
    legacyDatabase.exec(`
      INSERT INTO work_items (
        id, source, source_event_id, title, workflow, payload_json, state, created_at, updated_at
      ) VALUES (
        'legacy-work', 'slack', 'legacy-event', 'Legacy item', 'general', '{}', 'needs_review',
        '2026-08-09T00:00:00.000Z', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES (
        'general', 'legacy', '{}', 'sha256:legacy', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO runs (
        id, work_item_id, status, engine, attempt_number, attempt_token, started_at,
        workflow_id, workflow_version, created_at, updated_at
      ) VALUES (
        'legacy-run', 'legacy-work', 'completed', 'codex', 1, 'legacy-token',
        '2026-08-09T00:00:00.000Z', 'general', 'legacy',
        '2026-08-09T00:00:00.000Z', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO run_stages (
        id, run_id, stage_key, kind, position, status, attempt_count, started_at, ended_at
      ) VALUES (
        'legacy-stage', 'legacy-run', 'execute', 'agent', 0, 'passed', 1,
        '2026-08-09T00:00:00.000Z', '2026-08-09T00:01:00.000Z'
      );
      INSERT INTO reviews (
        id, work_item_id, run_id, action, payload_hash, payload_json, status, requested_at
      ) VALUES (
        'legacy-review', 'legacy-work', 'legacy-run', 'agent.output', 'sha256:legacy', '{}',
        'approved', '2026-08-09T00:01:00.000Z'
      );
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, created_at)
      VALUES (
        'legacy-artifact', 'legacy-work', 'legacy-run', 'final', '/tmp/legacy.txt',
        '2026-08-09T00:01:00.000Z'
      );
      INSERT INTO events (work_item_id, run_id, type, data_json, created_at)
      VALUES (
        'legacy-work', 'legacy-run', 'legacy.event', '{}', '2026-08-09T00:01:00.000Z'
      );
    `);
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database);

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
    ]);
    expect(repository.getWorkItem("legacy-work")).toMatchObject({ id: "legacy-work", state: "needs_review" });
    expect(repository.listRuns("legacy-work")).toEqual([
      expect.objectContaining({ id: "legacy-run", workflowId: "general", workflowVersion: "legacy" }),
    ]);
    expect(repository.listRunStages("legacy-run")).toEqual([
      expect.objectContaining({ id: "legacy-stage", status: "passed", attemptCount: 1 }),
    ]);
    expect(repository.listReviews("legacy-work")).toEqual([
      expect.objectContaining({ id: "legacy-review", status: "approved" }),
    ]);
    expect(repository.listArtifacts("legacy-work")).toEqual([
      expect.objectContaining({ id: "legacy-artifact", path: "/tmp/legacy.txt" }),
    ]);
    expect(repository.events("legacy-work")).toEqual([
      expect.objectContaining({ type: "legacy.event" }),
    ]);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  it("upgrades a populated version-7 invocation table without changing provenance", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-8-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    legacyDatabase.exec(`
      DELETE FROM schema_migrations WHERE version = 9;
      ALTER TABLE agent_invocations DROP COLUMN profile_json;
      DELETE FROM schema_migrations WHERE version = 8;
      ALTER TABLE agent_invocations DROP COLUMN result_json;
      INSERT INTO work_items (
        id, source, source_event_id, title, workflow, payload_json, state, created_at, updated_at
      ) VALUES (
        'legacy-v7-work', 'test', 'legacy-v7-event', 'Legacy v7', 'general', '{}',
        'completed', '2026-08-11T00:00:00.000Z', '2026-08-11T00:02:00.000Z'
      );
      INSERT INTO runs (
        id, work_item_id, status, engine, attempt_number, attempt_token, started_at, ended_at,
        created_at, updated_at
      ) VALUES (
        'legacy-v7-run', 'legacy-v7-work', 'completed', 'fake', 1, 'legacy-v7-token',
        '2026-08-11T00:00:00.000Z', '2026-08-11T00:02:00.000Z',
        '2026-08-11T00:00:00.000Z', '2026-08-11T00:02:00.000Z'
      );
      INSERT INTO run_stages (
        id, run_id, stage_key, kind, position, status, attempt_count, started_at, ended_at
      ) VALUES (
        'legacy-v7-stage', 'legacy-v7-run', 'execute', 'agent', 0, 'passed', 1,
        '2026-08-11T00:00:00.000Z', '2026-08-11T00:01:00.000Z'
      );
      INSERT INTO agent_invocations (
        id, work_item_id, run_id, stage_key, role, sequence, profile_id, profile_version,
        profile_hash, adapter, provider_family, execution_location, status, started_at,
        ended_at, result_status
      ) VALUES (
        'legacy-v7-invocation', 'legacy-v7-work', 'legacy-v7-run', 'execute', 'executor', 1,
        'fake', '1.0.0', '${"a".repeat(64)}', 'fake', 'test', 'local', 'finished',
        '2026-08-11T00:00:00.000Z', '2026-08-11T00:01:00.000Z', 'completed'
      );
    `);
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database);

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all())
      .toEqual(Array.from({ length: 18 }, (_, index) => ({ version: index + 1 })));
    expect(repository.listAgentInvocations("legacy-v7-work", "legacy-v7-run")).toEqual([
      expect.objectContaining({
        id: "legacy-v7-invocation",
        profileId: "fake",
        resultStatus: "completed",
        result: undefined,
      }),
    ]);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("preserves populated version-5 rows and foreign keys while adding frozen policy fields", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-6-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    const workColumns = legacyDatabase.prepare("PRAGMA table_info(work_items)").all().map((row) => row.name);
    const runColumns = legacyDatabase.prepare("PRAGMA table_info(runs)").all().map((row) => row.name);
    if (workColumns.includes("mode_override")) {
      legacyDatabase.exec(`
        ALTER TABLE work_items DROP COLUMN mode_override;
        ALTER TABLE work_items DROP COLUMN yolo;
      `);
    }
    if (runColumns.includes("selected_mode")) {
      legacyDatabase.exec(`
        ALTER TABLE runs DROP COLUMN selected_mode;
        ALTER TABLE runs DROP COLUMN resolved_mode;
        ALTER TABLE runs DROP COLUMN policy_snapshot_hash;
        ALTER TABLE runs DROP COLUMN policy_snapshot_json;
        ALTER TABLE runs DROP COLUMN yolo;
        ALTER TABLE runs DROP COLUMN reduced_deliberation;
      `);
    }
    legacyDatabase.exec(`
      DELETE FROM schema_migrations WHERE version = 6;
      INSERT INTO work_items (
        id, source, source_event_id, title, workflow, payload_json, state, created_at, updated_at
      ) VALUES (
        'legacy-v5-work', 'slack', 'legacy-v5-event', 'Legacy v5 item', 'general', '{}',
        'needs_input', '2026-08-09T00:00:00.000Z', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES (
        'general', 'legacy-v5', '{}', 'sha256:legacy-v5', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO runs (
        id, work_item_id, status, engine, attempt_number, attempt_token, started_at,
        workflow_id, workflow_version, created_at, updated_at
      ) VALUES (
        'legacy-v5-run', 'legacy-v5-work', 'running', 'codex', 1, 'legacy-v5-token',
        '2026-08-09T00:00:00.000Z', 'general', 'legacy-v5',
        '2026-08-09T00:00:00.000Z', '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO run_stages (
        id, run_id, stage_key, kind, position, status, attempt_count, started_at
      ) VALUES (
        'legacy-v5-stage', 'legacy-v5-run', 'execute', 'agent', 0, 'waiting_for_human', 1,
        '2026-08-09T00:00:00.000Z'
      );
      INSERT INTO reviews (
        id, work_item_id, run_id, action, payload_hash, payload_json, status, requested_at
      ) VALUES (
        'legacy-v5-review', 'legacy-v5-work', 'legacy-v5-run', 'agent.output',
        'sha256:legacy-v5', '{}', 'pending', '2026-08-09T00:01:00.000Z'
      );
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, created_at)
      VALUES (
        'legacy-v5-artifact', 'legacy-v5-work', 'legacy-v5-run', 'final', '/tmp/legacy-v5.txt',
        '2026-08-09T00:01:00.000Z'
      );
      INSERT INTO human_gates (
        id, work_item_id, run_id, stage_key, kind, status, round, limit_snapshot,
        request_hash, request_json, requested_at
      ) VALUES (
        'legacy-v5-gate', 'legacy-v5-work', 'legacy-v5-run', 'execute', 'input', 'pending', 1, 3,
        'sha256:legacy-v5',
        '{"questions":[],"reason":"Legacy","suggestedAssumptions":[]}',
        '2026-08-09T00:01:00.000Z'
      );
    `);
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database);

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
    ]);
    expect(repository.getWorkItem("legacy-v5-work")).toMatchObject({
      id: "legacy-v5-work",
      mode: undefined,
      yolo: false,
    });
    expect(repository.listRuns("legacy-v5-work")).toEqual([
      expect.objectContaining({
        id: "legacy-v5-run",
        selectedMode: undefined,
        resolvedMode: undefined,
        yolo: false,
        reducedDeliberation: false,
        policySnapshot: undefined,
        policySnapshotHash: undefined,
      }),
    ]);
    expect(repository.listRunStages("legacy-v5-run")).toHaveLength(1);
    expect(repository.listReviews("legacy-v5-work")).toHaveLength(1);
    expect(repository.listArtifacts("legacy-v5-work")).toHaveLength(1);
    expect(repository.listHumanGates("legacy-v5-work")).toHaveLength(1);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  it("preserves every populated version-6 relation while adding empty invocation history", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-7-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = openDatabase(databasePath);
    legacyDatabase.exec(`
      DROP TABLE IF EXISTS agent_invocations;
      DELETE FROM schema_migrations WHERE version = 7;
      DELETE FROM schema_migrations WHERE version = 8;
      DELETE FROM schema_migrations WHERE version = 9;
      INSERT INTO work_items (
        id, source, source_event_id, title, workflow, payload_json, state, created_at, updated_at
      ) VALUES (
        'legacy-v6-work', 'slack', 'legacy-v6-event', 'Legacy v6 item', 'general', '{}',
        'completed', '2026-08-10T00:00:00.000Z', '2026-08-10T00:02:00.000Z'
      );
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES (
        'general', 'legacy-v6', '{}', 'sha256:legacy-v6', '2026-08-10T00:00:00.000Z'
      );
      INSERT INTO runs (
        id, work_item_id, status, engine, attempt_number, attempt_token, started_at,
        ended_at, workflow_id, workflow_version, created_at, updated_at
      ) VALUES (
        'legacy-v6-run', 'legacy-v6-work', 'completed', 'codex', 1, 'legacy-v6-token',
        '2026-08-10T00:00:00.000Z', '2026-08-10T00:02:00.000Z', 'general', 'legacy-v6',
        '2026-08-10T00:00:00.000Z', '2026-08-10T00:02:00.000Z'
      );
      INSERT INTO run_stages (
        id, run_id, stage_key, kind, position, status, attempt_count, started_at, ended_at
      ) VALUES (
        'legacy-v6-stage', 'legacy-v6-run', 'execute', 'agent', 0, 'passed', 1,
        '2026-08-10T00:00:00.000Z', '2026-08-10T00:01:00.000Z'
      );
      INSERT INTO reviews (
        id, work_item_id, run_id, action, payload_hash, payload_json, status,
        requested_at, decided_at, decided_by
      ) VALUES (
        'legacy-v6-review', 'legacy-v6-work', 'legacy-v6-run', 'agent.output',
        'sha256:legacy-v6', '{}', 'approved', '2026-08-10T00:01:00.000Z',
        '2026-08-10T00:01:30.000Z', 'reviewer'
      );
      INSERT INTO human_gates (
        id, work_item_id, run_id, stage_key, kind, status, round, limit_snapshot,
        request_hash, request_json, response_json, requested_at, resolved_at, resolved_by
      ) VALUES (
        'legacy-v6-gate', 'legacy-v6-work', 'legacy-v6-run', 'execute', 'input', 'responded', 1, 3,
        'sha256:legacy-v6',
        '{"questions":[],"reason":"Legacy","suggestedAssumptions":[]}',
        '{"response":"Continue"}', '2026-08-10T00:00:30.000Z',
        '2026-08-10T00:00:45.000Z', 'reviewer'
      );
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, created_at)
      VALUES (
        'legacy-v6-artifact', 'legacy-v6-work', 'legacy-v6-run', 'final',
        '/tmp/legacy-v6.txt', '2026-08-10T00:01:00.000Z'
      );
      INSERT INTO events (work_item_id, run_id, type, data_json, created_at)
      VALUES (
        'legacy-v6-work', 'legacy-v6-run', 'legacy.v6', '{}', '2026-08-10T00:01:00.000Z'
      );
    `);
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database);

    expect(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
    ]);
    expect(repository.getWorkItem("legacy-v6-work")).toMatchObject({ id: "legacy-v6-work" });
    expect(repository.listRuns("legacy-v6-work")).toHaveLength(1);
    expect(repository.listRunStages("legacy-v6-run")).toHaveLength(1);
    expect(repository.listReviews("legacy-v6-work")).toHaveLength(1);
    expect(repository.listHumanGates("legacy-v6-work")).toHaveLength(1);
    expect(repository.listArtifacts("legacy-v6-work")).toHaveLength(1);
    expect(repository.events("legacy-v6-work")).toHaveLength(1);
    expect(repository.listAgentInvocations("legacy-v6-work", "legacy-v6-run")).toEqual([]);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("starts an invocation only for the active run, work item, stage, and exact profile hash", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "invocation-start-fences");

    expect(() => repository.startAgentInvocation(
      claim.run.id,
      "stale-token",
      invocationInput(item.id),
    )).toThrow(RunAttemptNotActiveError);
    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput("other-work-item"),
    )).toThrow("Invocation work item does not match run");
    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id, "missing-stage"),
    )).toThrow("Run stage not found: missing-stage");
    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      {
        ...invocationInput(item.id),
        resolvedProfile: { ...resolvedFakeProfile, profileHash: "0".repeat(64) },
      },
    )).toThrow("Agent profile hash mismatch");

    const invocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );
    expect(invocation).toMatchObject({
      workItemId: item.id,
      runId: claim.run.id,
      stageKey: "execute",
      role: "executor",
      sequence: 1,
      profileId: "fake",
      profileVersion: "1.0.0",
      profileHash: resolvedFakeProfile.profileHash,
      profileSnapshot: resolvedFakeProfile.profile,
      adapter: "fake",
      providerFamily: "test",
      modelId: undefined,
      executionLocation: "local",
      status: "running",
      resultStatus: undefined,
      endedAt: undefined,
    });
    expect(database.prepare(
      "SELECT profile_json FROM agent_invocations WHERE id = ?",
    ).get(invocation.id)).toEqual({
      profile_json: canonicalProfileBytes(resolvedFakeProfile.profile),
    });
    expect(canonicalProfileBytes(invocation.profileSnapshot!)).not.toMatch(
      /api[_-]?key|token|secret|password|credential/i,
    );
  });

  it("rejects a self-consistent profile that is absent from the active registry", () => {
    const repository = createRepository();
    const { item, claim } = claimExecutingGeneralRun(repository, "invocation-unregistered-profile");
    const unregisteredProfile = parseAgentProfile({
      ...resolvedFakeProfile.profile,
      id: "unregistered_fixture",
    });

    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      {
        ...invocationInput(item.id),
        resolvedProfile: {
          profile: unregisteredProfile,
          profileHash: profileHash(unregisteredProfile),
        },
      },
    )).toThrow("Agent profile is not registered: unregistered_fixture");
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toEqual([]);
  });

  it("rejects a profile snapshot containing a configured sensitive value", () => {
    const profile = parseAgentProfile({
      ...resolvedFakeProfile.profile,
      id: "sensitive_fixture",
      capabilities: ["opaque-profile-value"],
    });
    const directory = mkdtempSync(join(tmpdir(), "agentos-profile-sensitive-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const repository = new AgentRepository(database, {
      profileRegistry: new ProfileRegistry([profile]),
      sensitiveValues: ["opaque-profile-value"],
    });
    const { item, claim } = claimExecutingGeneralRun(repository, "invocation-sensitive-profile");

    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      {
        ...invocationInput(item.id),
        resolvedProfile: { profile, profileHash: profileHash(profile) },
      },
    )).toThrow("Agent profile contains sensitive data");
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toEqual([]);
  });

  it("rejects invocation start after cancellation is requested", () => {
    const repository = createRepository();
    const { item, claim } = claimExecutingGeneralRun(repository, "invocation-cancellation-race");
    expect(repository.requestCancellation(item.id)).toBe(true);

    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toEqual([]);
  });

  it("rejects invocation start after the owning lease expires", () => {
    const repository = createRepository();
    const claimedAt = new Date("2026-08-11T12:00:00.000Z");
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "invocation-expired-start" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;

    expect(() => repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id, "prepare"),
      new Date("2026-08-11T12:00:02.000Z"),
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toEqual([]);
  });

  it.each([
    "completed",
    "needs_input",
    "failed",
    "cancelled",
    "timed_out",
    "unsupported",
  ] as const)("finishes an invocation exactly once with %s", (status) => {
    const { database, repository } = createSensitiveRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, `invocation-finish-${status}`);
    const invocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );

    expect(() => repository.finishAgentInvocation(
      invocation.id,
      claim.run.id,
      "stale-token",
      { status, errorSummary: "installation-secret provider detail" },
    )).toThrow(RunAttemptNotActiveError);
    const finished = repository.finishAgentInvocation(
      invocation.id,
      claim.run.id,
      claim.run.attemptToken,
      { status, errorSummary: "installation-secret provider detail" },
    );
    expect(finished).toMatchObject({
      id: invocation.id,
      status: "finished",
      resultStatus: status,
      errorSummary: "[REDACTED] provider detail",
      endedAt: expect.any(String),
    });
    expect(() => repository.finishAgentInvocation(
      invocation.id,
      claim.run.id,
      claim.run.attemptToken,
      { status },
    )).toThrow("Agent invocation is already settled");
    expect(JSON.stringify(database.prepare("SELECT * FROM agent_invocations").all()))
      .not.toContain("installation-secret");
    expect(JSON.stringify(database.prepare("SELECT data_json FROM events").all()))
      .not.toContain("installation-secret");
  });

  it("persists a strict sanitized invocation result checkpoint with settlement", () => {
    const { database, repository } = createSensitiveRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "invocation-result-checkpoint");
    const invocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );

    const finished = repository.finishAgentInvocation(
      invocation.id,
      claim.run.id,
      claim.run.attemptToken,
      {
        status: "completed",
        result: {
          status: "completed",
          output: "installation-secret result",
          artifacts: [],
          diagnostics: ["installation-secret diagnostic"],
        },
      },
    );

    expect(finished.result).toEqual({
      status: "completed",
      output: "[REDACTED] result",
      artifacts: [],
      diagnostics: ["[REDACTED] diagnostic"],
    });
    expect(JSON.stringify(database.prepare("SELECT result_json FROM agent_invocations").all()))
      .not.toContain("installation-secret");
    const malformedInvocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );
    expect(() => repository.finishAgentInvocation(
      malformedInvocation.id,
      claim.run.id,
      claim.run.attemptToken,
      {
        status: "completed",
        result: { status: "completed", output: "bad", artifacts: [], diagnostics: "bad" },
      },
    )).toThrow();
  });

  it.each([
    {
      status: "needs_input",
      questions: [
        { id: "scope", prompt: "Which scope?" },
        { id: "scope", prompt: "Which repository?" },
      ],
      reason: "Scope is required.",
      suggestedAssumptions: [],
    },
    {
      status: "needs_input",
      questions: [{ id: "scope", prompt: "   " }],
      reason: "Scope is required.",
      suggestedAssumptions: [],
    },
    {
      status: "needs_input",
      questions: [],
      reason: "Scope is required.",
      suggestedAssumptions: [],
    },
    { status: "completed", output: "x".repeat(1024 * 1024 + 1), artifacts: [] },
  ])("rejects an invalid canonical invocation result checkpoint", (result) => {
    expect(() => parseAgentInvocationResult(result)).toThrow();
  });

  it("recovers the open invocation under the replacement token without changing provenance", () => {
    const repository = createRepository();
    const claimedAt = new Date("2026-08-11T12:00:00.000Z");
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "invocation-recovery" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "prepare",
      "running",
      {},
      claimedAt,
    );
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "prepare",
      "passed",
      {},
      claimedAt,
    );
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "execute",
      "running",
      {},
      claimedAt,
    );
    const invocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
      claimedAt,
    );
    const recoveryAt = new Date("2026-08-11T12:00:02.000Z");
    const recovery = repository.claimStaleRun(claim.run, recoveryAt)!;

    expect(() => repository.recoverOpenAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      { status: "failed", errorSummary: "Worker lease expired" },
      recoveryAt,
    )).toThrow(RunAttemptNotActiveError);
    const recovered = repository.recoverOpenAgentInvocation(
      claim.run.id,
      recovery.recoveryToken,
      { status: "failed", errorSummary: "Worker lease expired" },
      recoveryAt,
    );

    expect(recovered).toMatchObject({
      id: invocation.id,
      status: "finished",
      resultStatus: "failed",
      errorSummary: "Worker lease expired",
      profileId: invocation.profileId,
      profileVersion: invocation.profileVersion,
      profileHash: invocation.profileHash,
      adapter: invocation.adapter,
      providerFamily: invocation.providerFamily,
      modelId: invocation.modelId,
      executionLocation: invocation.executionLocation,
    });
  });

  it("upgrades version-3 stage rows with attempt counts matching their status", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-migration-upgrade-"));
    const databasePath = join(directory, "agentos.sqlite");
    const legacyDatabase = new DatabaseSync(databasePath);
    legacyDatabase.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '2026-08-09T00:00:00.000Z');
      INSERT INTO schema_migrations VALUES (2, '2026-08-09T00:00:00.000Z');
      INSERT INTO schema_migrations VALUES (3, '2026-08-09T00:00:00.000Z');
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
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source, source_event_id)
      );
      CREATE TABLE runs (id TEXT PRIMARY KEY);
      CREATE TABLE run_stages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        stage_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        position INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        output_text TEXT,
        error_summary TEXT
      );
    `);
    const insert = legacyDatabase.prepare(`
      INSERT INTO run_stages (id, run_id, stage_key, kind, position, status)
      VALUES (?, 'run', ?, 'agent', ?, ?)
    `);
    ["pending", "running", "waiting_for_human", "retrying", "passed", "failed", "skipped", "cancelled"]
      .forEach((status, position) => insert.run(status, status, position, status));
    legacyDatabase.close();

    const database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });

    expect(database.prepare("SELECT status, attempt_count FROM run_stages ORDER BY position").all()).toEqual([
      { status: "pending", attempt_count: 0 },
      { status: "running", attempt_count: 1 },
      { status: "waiting_for_human", attempt_count: 0 },
      { status: "retrying", attempt_count: 1 },
      { status: "passed", attempt_count: 1 },
      { status: "failed", attempt_count: 1 },
      { status: "skipped", attempt_count: 0 },
      { status: "cancelled", attempt_count: 1 },
    ]);
  });

  it("parks a versioned general execution behind an immutable input gate", () => {
    const { repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "first-input-gate");
    const identity = {
      pid: 8123,
      processGroupId: 8123,
      startedAt: "2026-08-09T12:00:00.000Z",
      ownershipToken: "11111111-1111-4111-8111-111111111111",
    };
    repository.recordProcessIdentity(claim.run.id, claim.run.attemptToken, identity);

    const paused = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );

    expect(paused).toMatchObject({
      kind: "waiting",
      workItem: { id: item.id, state: "needs_input" },
      gate: {
        workItemId: item.id,
        runId: claim.run.id,
        stageKey: "execute",
        kind: "input",
        status: "pending",
        round: 1,
        limitSnapshot: 3,
        request: inputGateRequest,
      },
    });
    if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");
    expect(paused.gate.requestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(repository.listHumanGates(item.id)).toEqual([paused.gate]);
    expect(repository.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: claim.run.id,
        status: "running",
        attemptNumber: 1,
        attemptToken: claim.run.attemptToken,
        leaseExpiresAt: undefined,
        processId: undefined,
        processGroupId: undefined,
        processStartedAt: undefined,
        processOwnershipToken: undefined,
        endedAt: undefined,
      }),
    ]);
    expect(repository.listRunStages(claim.run.id).map((stage) => ({
      stageKey: stage.stageKey,
      status: stage.status,
      attemptCount: stage.attemptCount,
      endedAt: stage.endedAt,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1, endedAt: expect.any(String) },
      { stageKey: "plan", status: "skipped", attemptCount: 0, endedAt: expect.any(String) },
      { stageKey: "plan_review", status: "skipped", attemptCount: 0, endedAt: expect.any(String) },
      { stageKey: "execute", status: "waiting_for_human", attemptCount: 1, endedAt: undefined },
      { stageKey: "review", status: "pending", attemptCount: 0, endedAt: undefined },
    ]);
    expect(repository.events(item.id).slice(-3).map((event) => event.type)).toEqual([
      "stage.transitioned",
      "gate.requested",
      "work.transitioned",
    ]);
  });

  it("recovers a Coding pack execution waiting for responded input", () => {
    const { repository } = createRepositoryFixture();
    const item = repository.ingest({
      ...codingEnvelope,
      source_event_id: "coding-waiting-recovery",
      mode: "direct",
      yolo: false,
      payload: {
        instructions: "Continue the Coding task.",
        repository_id: "agentos-test",
        base_ref: "main",
        repository: "agentos/recovery",
        relevant_specs: ["docs/recovery.md"],
      },
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, inputGateRequest);
    if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
    repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "Use the existing module.");
    const claimedAt = new Date("2026-08-12T12:00:00.000Z");
    const stale = repository.claimInputContinuation({ leaseMs: 1_000, now: claimedAt })!;
    const recoveredAt = new Date("2026-08-12T12:00:02.000Z");
    const recovery = repository.claimStaleRun(
      repository.listStaleRuns(recoveredAt)[0]!,
      recoveredAt,
    )!;

    const resumed = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    );

    expect(resumed.kind).toBe("resumed");
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "execute"))
      .toMatchObject({ status: "waiting_for_human" });
  });

  it("does not preserve an adversarial workflow-pack review marker without a run-bound result artifact", () => {
    const { repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "adversarial-pack-review" });
    const payload = {
      output: JSON.stringify({ summary: "Bearer review-secret" }),
      workflow_pack_result: {
        invocation_id: "not-a-run-bound-invocation",
        output_sha256: "0".repeat(64),
      },
    };

    expect(() => repository.createReview(item.id, {
      action: "agent.output",
      payload,
      payloadHash: repository.workflowPackReviewPayloadHash(payload),
    })).toThrow(/review payload hash mismatch/i);
    expect(repository.listReviews(item.id)).toEqual([]);
  });

  it("authorizes a Coding review only when its read-only result file binds the run and execution", () => {
    const { database, directory, repository } = createRepositoryFixture();
    const item = repository.ingest({
      ...codingEnvelope,
      source_event_id: "coding-review-result-proof",
      mode: "direct",
      yolo: false,
      payload: {
        instructions: "Implement it.",
        repository_id: "agentos-test",
        base_ref: "main",
        repository: "agentos/service",
        relevant_specs: ["docs/implementation.md"],
      },
      requested_engine: "fake",
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const profile = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["coding"],
      classification: "internal",
      requestedEngine: "fake",
    }, { fake: { status: "ready" } });
    const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: profile,
    });
    const output = JSON.stringify({ summary: "Implemented.", changes: [], verification: ["npm test"] });
    repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output, artifacts: [] },
    });
    const runDirectory = join(directory, claim.run.id);
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    const checkpoint = writeWorkflowPackResult(
      CODING_WORKFLOW_PACK,
      output,
      runDirectory,
      claim.run.id,
      invocation.id,
    );
    const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "coding.result",
      path: checkpoint.path,
      metadata: {
        bytes: checkpoint.bytes,
        sha256: checkpoint.sha256,
        output_sha256: createHash("sha256").update(output).digest("hex"),
        run_id: claim.run.id,
        execution_invocation_id: invocation.id,
        pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
        result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
        result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
      },
    });
    const payload = {
      output,
      workflow_pack_result: {
        invocation_id: invocation.id,
        output_sha256: createHash("sha256").update(output).digest("hex"),
        pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
        result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
        result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
      },
    };

    const validReview = repository.createReview(item.id, {
      runId: claim.run.id,
      action: "agent.output",
      payload,
      payloadHash: repository.workflowPackReviewPayloadHash(payload),
    });
    expect(validReview.payload).toMatchObject({ output, workflow_pack_result: payload.workflow_pack_result });

    const forgedOutput = JSON.stringify({
      summary: "Implemented.",
      changes: [],
      verification: ["npm test"],
      unexpected: "forged",
    });
    const forgedInvocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: profile,
    });
    repository.finishAgentInvocation(forgedInvocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: forgedOutput, artifacts: [] },
    });
    const forgedOutputHash = createHash("sha256").update(forgedOutput).digest("hex");
    const forgedContent = `${JSON.stringify({
      workflow: "coding",
      version: "3.0.0",
      run_id: claim.run.id,
      invocation_id: forgedInvocation.id,
      output_sha256: forgedOutputHash,
      output: JSON.parse(forgedOutput),
    }, null, 2)}\n`;
    chmodSync(checkpoint.path, 0o600);
    writeFileSync(checkpoint.path, forgedContent, "utf8");
    chmodSync(checkpoint.path, 0o400);
    database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?").run(JSON.stringify({
      bytes: Buffer.byteLength(forgedContent, "utf8"),
      sha256: createHash("sha256").update(forgedContent).digest("hex"),
      output_sha256: forgedOutputHash,
      run_id: claim.run.id,
      execution_invocation_id: forgedInvocation.id,
    }), artifact.id);
    const forgedPayload = {
      output: forgedOutput,
      workflow_pack_result: {
        invocation_id: forgedInvocation.id,
        output_sha256: forgedOutputHash,
      },
    };

    expect(() => repository.createReview(item.id, {
      runId: claim.run.id,
      action: "agent.output",
      payload: forgedPayload,
      payloadHash: repository.workflowPackReviewPayloadHash(forgedPayload),
    })).toThrow(/workflow pack review authorization/i);
    expect(repository.listReviews(item.id)).toEqual([validReview]);

    database.prepare("UPDATE runs SET status = 'completed', lease_expires_at = NULL WHERE id = ?")
      .run(claim.run.id);
    database.prepare("UPDATE work_items SET state = 'needs_review' WHERE id = ?").run(item.id);
    database.prepare("UPDATE run_stages SET status = 'passed' WHERE run_id = ? AND stage_key = 'execute'")
      .run(claim.run.id);
    database.prepare("UPDATE run_stages SET status = 'waiting_for_human' WHERE run_id = ? AND stage_key = 'review'")
      .run(claim.run.id);
    expect(() => repository.approveReview(
      validReview.id,
      validReview.payloadHash,
      "reviewer",
    )).toThrow(/workflow pack review authorization/i);
    expect(repository.getReview(validReview.id)?.status).toBe("pending");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
  });

  it("verifies input request bytes before responding and continues the same fenced run", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "respond-input-gate");
    const paused = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );
    if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");
    const gate = paused.gate;

    expect(() => repository.transition(item.id, "ready")).toThrow(
      "Pending input gate must be resolved through an input decision",
    );
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(() => repository.respondToInputGate(gate.id, "sha256:wrong", "AgentOS", "will"))
      .toThrow("Input gate request hash mismatch");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.listHumanGates(item.id)).toEqual([gate]);

    const originalRequestJson = String(database.prepare(
      "SELECT request_json FROM human_gates WHERE id = ?",
    ).get(gate.id)?.request_json);
    database.prepare("UPDATE human_gates SET request_json = ? WHERE id = ?")
      .run(`${originalRequestJson} `, gate.id);
    expect(() => repository.respondToInputGate(gate.id, gate.requestHash, "AgentOS", "will"))
      .toThrow("Input gate request hash mismatch");
    expect(repository.listHumanGates(item.id)[0]).toMatchObject({ status: "pending" });
    database.prepare("UPDATE human_gates SET request_json = ? WHERE id = ?")
      .run(originalRequestJson, gate.id);

    const responded = repository.respondToInputGate(gate.id, gate.requestHash, "AgentOS", "will");
    expect(responded).toMatchObject({
      ...gate,
      status: "responded",
      response: { response: "AgentOS" },
      resolvedBy: "will",
      resolvedAt: expect.any(String),
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(repository.claimNext({ engine: "claude" })).toBeUndefined();
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(() => repository.respondToInputGate(gate.id, gate.requestHash, "duplicate"))
      .toThrow("Input gate is no longer pending");
    expect(repository.listHumanGates(item.id)).toEqual([responded]);

    const continued = repository.claimInputContinuation({ leaseMs: 10_000 })!;
    expect(continued.workItem.state).toBe("running");
    expect(continued.run).toMatchObject({
      id: claim.run.id,
      attemptNumber: claim.run.attemptNumber,
      status: "running",
      leaseExpiresAt: expect.any(String),
    });
    expect(continued.run.attemptToken).not.toBe(claim.run.attemptToken);
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(() => repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.heartbeat(claim.run.id, claim.run.attemptToken)).toBe(false);
    expect(() => repository.finishRun(claim.run.id, claim.run.attemptToken, { state: "failed" }))
      .toThrow(RunAttemptNotActiveError);
  });

  it("continues only the newest responded gate on the current fenced attempt", () => {
    const { repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "continue-stage-after-input");
    const firstPause = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );
    if (firstPause.kind !== "waiting") throw new Error("Expected a waiting gate");
    repository.respondToInputGate(firstPause.gate.id, firstPause.gate.requestHash, "AgentOS");
    const firstContinuation = repository.claimInputContinuation()!;

    expect(() => repository.continueRunStageAfterInput(
      claim.run.id,
      claim.run.attemptToken,
      "execute",
      firstPause.gate.id,
    )).toThrow(RunAttemptNotActiveError);

    const firstStage = repository.continueRunStageAfterInput(
      firstContinuation.run.id,
      firstContinuation.run.attemptToken,
      "execute",
      firstPause.gate.id,
    );
    expect(firstStage).toMatchObject({ status: "running", attemptCount: 1 });

    const secondPause = repository.pauseRunForInput(
      firstContinuation.run.id,
      firstContinuation.run.attemptToken,
      { ...inputGateRequest, reason: "A second clarification is required." },
    );
    if (secondPause.kind !== "waiting") throw new Error("Expected a second waiting gate");
    repository.respondToInputGate(secondPause.gate.id, secondPause.gate.requestHash, "AgentOS v2");
    const secondContinuation = repository.claimInputContinuation()!;

    expect(() => repository.continueRunStageAfterInput(
      secondContinuation.run.id,
      secondContinuation.run.attemptToken,
      "execute",
      firstPause.gate.id,
    )).toThrow("Input gate is not the newest gate for this run");

    const continuedStage = repository.continueRunStageAfterInput(
      secondContinuation.run.id,
      secondContinuation.run.attemptToken,
      "execute",
      secondPause.gate.id,
    );
    expect(continuedStage).toMatchObject({ status: "running", attemptCount: 1 });
    expect(repository.events(item.id).at(-1)).toMatchObject({
      type: "stage.transitioned",
      data: {
        stage_key: "execute",
        from: "waiting_for_human",
        to: "running",
        attempt_count: 1,
      },
    });
  });

  it("rejects a continuation gate from another run or without a response", () => {
    const { database, repository } = createRepositoryFixture();
    const first = claimExecutingGeneralRun(repository, "gate-fence-first");
    const firstPause = repository.pauseRunForInput(
      first.claim.run.id,
      first.claim.run.attemptToken,
      inputGateRequest,
    );
    if (firstPause.kind !== "waiting") throw new Error("Expected a waiting gate");
    repository.respondToInputGate(firstPause.gate.id, firstPause.gate.requestHash, "AgentOS");
    const firstContinuation = repository.claimInputContinuation()!;

    const second = claimExecutingGeneralRun(repository, "gate-fence-second");
    const secondPause = repository.pauseRunForInput(
      second.claim.run.id,
      second.claim.run.attemptToken,
      inputGateRequest,
    );
    if (secondPause.kind !== "waiting") throw new Error("Expected another waiting gate");

    expect(() => repository.continueRunStageAfterInput(
      firstContinuation.run.id,
      firstContinuation.run.attemptToken,
      "execute",
      secondPause.gate.id,
    )).toThrow("Input gate does not belong to this run stage");

    database.prepare("UPDATE human_gates SET status = 'pending', response_json = NULL WHERE id = ?")
      .run(firstPause.gate.id);
    expect(() => repository.continueRunStageAfterInput(
      firstContinuation.run.id,
      firstContinuation.run.attemptToken,
      "execute",
      firstPause.gate.id,
    )).toThrow("Input gate has not been responded to");
  });

  it("redacts and validates input gate requests and responses before persistence", () => {
    const { database, repository } = createSensitiveRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "redacted-input-gate");

    expect(() => repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      questions: [{ id: "", prompt: "Which installation-secret?" }],
      reason: "installation-secret",
      suggestedAssumptions: [],
    })).toThrow();
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listHumanGates(item.id)).toEqual([]);

    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      questions: [{ id: "project", prompt: "Which installation-secret?" }],
      reason: "installation-secret",
      suggestedAssumptions: ["installation-secret"],
    });
    if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");
    expect(paused.gate.request).toEqual({
      questions: [{ id: "project", prompt: "Which [REDACTED]?" }],
      reason: "[REDACTED]",
      suggestedAssumptions: ["[REDACTED]"],
    });
    const responded = repository.respondToInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "installation-secret",
      "installation-secret",
    );
    expect(responded.response).toEqual({ response: "[REDACTED]" });
    expect(responded.resolvedBy).toBe("[REDACTED]");
    expect(JSON.stringify(database.prepare("SELECT * FROM human_gates").all()))
      .not.toContain("installation-secret");
  });

  it("cancels a pending gate, its run, work item, and unfinished stages atomically", () => {
    const repository = createRepository();
    const { item, claim } = claimExecutingGeneralRun(repository, "cancel-input-gate");
    const paused = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );
    if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");

    expect(() => repository.cancelInputGate(paused.gate.id, "sha256:wrong", "will"))
      .toThrow("Input gate request hash mismatch");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.listHumanGates(item.id)[0]).toMatchObject({ status: "pending" });

    const cancelled = repository.cancelInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "will",
    );
    expect(cancelled).toMatchObject({
      status: "cancelled",
      resolvedAt: expect.any(String),
      resolvedBy: "will",
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      id: claim.run.id,
      status: "cancelled",
      leaseExpiresAt: undefined,
      endedAt: expect.any(String),
    });
    expect(repository.listRunStages(claim.run.id).map((stage) => stage.status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "cancelled",
      "cancelled",
    ]);
  });

  it("blocks a fourth input request while preserving the first three gate rounds", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "gate-limit" });
    repository.transition(item.id, "ready");
    let claim = repository.claimNext({ engine: "fake" })!;

    for (let round = 1; round <= 3; round += 1) {
      const paused = repository.pauseRunForInput(
        claim.run.id,
        claim.run.attemptToken,
        {
          ...inputGateRequest,
          reason: `Round ${round}`,
        },
        round === 1 ? 3 : 99,
      );
      if (paused.kind !== "waiting") throw new Error(`Expected waiting round ${round}`);
      expect(paused.gate).toMatchObject({ round, limitSnapshot: 3, status: "pending" });
      repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, `response-${round}`);
      claim = repository.claimInputContinuation()!;
    }
    const priorGates = repository.listHumanGates(item.id);

    const exhausted = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
      99,
    );

    expect(exhausted).toMatchObject({ kind: "limit_exhausted", workItem: { state: "blocked" } });
    expect(repository.listHumanGates(item.id)).toEqual(priorGates);
    expect(repository.listHumanGates(item.id)).toHaveLength(3);
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      id: claim.run.id,
      status: "failed",
      errorSummary: "Clarification limit exhausted",
    });
    expect(repository.events(item.id).filter((event) => event.type === "run.finished")).toEqual([
      expect.objectContaining({
        runId: claim.run.id,
        data: {
          state: "blocked",
          exit_code: null,
          error_summary: "Clarification limit exhausted",
        },
      }),
    ]);
    expect(repository.events(item.id).at(-1)).toMatchObject({
      type: "gate.limit_exhausted",
      data: { limit: 3 },
    });
  });

  it("orders same-millisecond input gates by numeric round instead of gate id", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "gate-ordering" });
    repository.transition(item.id, "ready");
    let claim = repository.claimNext({ engine: "fake" })!;

    for (let round = 1; round <= 3; round += 1) {
      const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
        ...inputGateRequest,
        reason: `Round ${round}`,
      });
      if (paused.kind !== "waiting") throw new Error(`Expected waiting round ${round}`);
      repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, `response-${round}`);
      claim = repository.claimInputContinuation()!;
    }
    database.prepare(`
      UPDATE human_gates
      SET requested_at = '2026-08-09T12:00:00.000Z',
          id = 'gate-' || (4 - round)
      WHERE work_item_id = ?
    `).run(item.id);

    expect(repository.listHumanGates(item.id).map((gate) => ({ id: gate.id, round: gate.round })))
      .toEqual([
        { id: "gate-3", round: 1 },
        { id: "gate-2", round: 2 },
        { id: "gate-1", round: 3 },
      ]);
  });

  it.each([
    ["workflow_default", "agent_selected", false, ["pending", "pending", "pending", "pending", "pending"]],
    ["direct", "direct", false, ["pending", "skipped", "skipped", "pending", "pending"]],
    ["plan", "plan", false, ["pending", "pending", "pending", "pending", "pending"]],
    ["deliberate", "deliberate", false, ["pending", "pending", "pending", "pending", "pending", "pending"]],
    ["agent_selected", "agent_selected", false, ["pending", "pending", "pending", "pending", "pending"]],
    ["plan_only", "plan_only", false, ["pending", "pending", "pending", "skipped", "skipped"]],
  ] as const)("freezes %s mode and materializes its stage applicability", (
    mode,
    resolvedMode,
    reducedDeliberation,
    statuses,
  ) => {
    const { repository } = createRepositoryFixture();
    const item = repository.ingest({
      ...generalEnvelope,
      source_event_id: `general-${mode}`,
      mode,
    });
    repository.transition(item.id, "ready");

    const claim = repository.claimNext({ engine: "fake" })!;

    expect(claim.workItem).toMatchObject({ mode, yolo: false });
    expect(claim.run).toMatchObject({
      workflowId: "general",
      workflowVersion: mode === "deliberate" ? "3.0.0" : "2.0.0",
      selectedMode: mode,
      resolvedMode,
      yolo: false,
      reducedDeliberation,
      policySnapshot: expect.any(String),
      policySnapshotHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(repository.listRunStages(claim.run.id).map((stage) => stage.status)).toEqual(statuses);
  });

  it("defaults legacy intake to an exact frozen general policy snapshot", () => {
    const { database, repository } = createRepositoryFixture();
    const { mode: _mode, yolo: _yolo, ...legacyEnvelope } = generalEnvelope;
    const item = repository.ingest(legacyEnvelope);
    repository.transition(item.id, "ready");

    const claim = repository.claimNext({ engine: "fake" })!;

    expect(claim.workItem).toMatchObject({ mode: undefined, yolo: false });
    expect(claim.run).toMatchObject({
      workflowId: "general",
      workflowVersion: "2.0.0",
      selectedMode: "workflow_default",
      resolvedMode: "agent_selected",
      yolo: false,
      reducedDeliberation: false,
      policySnapshot: GENERAL_DEFAULT_POLICY_SNAPSHOT,
      policySnapshotHash: "2abf012d3258d2760662a7df17fa70dd779e99bd9c4f2b7cc9dc1a904acfbe50",
    });
    expect(database.prepare("SELECT workflow_id, version, definition_hash FROM workflow_versions").all()).toEqual([{
      workflow_id: "general",
      version: "2.0.0",
      definition_hash: "sha256:5ea3b308f90345dadf4a5ffc2521595ca827bfa7d3246540d8bbbbceab3d6b44",
    }]);
  });

  it("freezes coding defaults and skips planning plus output review under YOLO", () => {
    const { repository } = createRepositoryFixture();
    const coding = repository.ingest(codingEnvelope);
    repository.transition(coding.id, "ready");
    const codingClaim = repository.claimNext({ engine: "fake" })!;

    expect(codingClaim.run).toMatchObject({
      workflowId: "coding",
      workflowVersion: "4.0.0",
      selectedMode: "workflow_default",
      resolvedMode: "plan",
      yolo: false,
    });

    const yolo = repository.ingest({
      ...generalEnvelope,
      source_event_id: "general-yolo",
      mode: "plan",
      yolo: true,
    });
    repository.transition(yolo.id, "ready");
    const yoloClaim = repository.claimNext({ engine: "fake" })!;
    expect(yoloClaim.run).toMatchObject({
      selectedMode: "plan",
      resolvedMode: "direct",
      yolo: true,
      reducedDeliberation: false,
    });
    expect(repository.listRunStages(yoloClaim.run.id).map((stage) => stage.status)).toEqual([
      "pending",
      "skipped",
      "skipped",
      "pending",
      "skipped",
    ]);

    const deliberateYolo = repository.ingest({
      ...generalEnvelope,
      source_event_id: "general-deliberate-yolo",
      mode: "deliberate",
      yolo: true,
    });
    repository.transition(deliberateYolo.id, "ready");
    const deliberateYoloClaim = repository.claimNext({ engine: "fake" })!;
    expect(deliberateYoloClaim.run).toMatchObject({
      workflowVersion: "2.0.0",
      selectedMode: "deliberate",
      resolvedMode: "direct",
      yolo: true,
    });
    expect(repository.listRunStages(deliberateYoloClaim.run.id).map((stage) => stage.status)).toEqual([
      "pending",
      "skipped",
      "skipped",
      "pending",
      "skipped",
    ]);
  });

  it("reads a frozen run policy without recomputing it from the workflow registry", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "registry-immunity" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    const frozen = claim.run.policySnapshot;

    database.prepare(`
      UPDATE workflow_versions
      SET definition_json = '{}', definition_hash = 'sha256:registry-changed'
      WHERE workflow_id = 'general' AND version = '2.0.0'
    `).run();

    expect(repository.listRuns(item.id)[0]?.policySnapshot).toBe(frozen);
  });

  it("rejects a persisted policy snapshot whose bytes no longer match its hash", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "policy-hash-mismatch" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    database.prepare("UPDATE runs SET policy_snapshot_json = policy_snapshot_json || ' ' WHERE id = ?")
      .run(claim.run.id);

    expect(() => repository.listRuns(item.id)).toThrow(`Run policy snapshot hash mismatch: ${claim.run.id}`);
  });

  it("rejects a one-sided persisted policy snapshot pair", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "policy-hash-pair" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;

    expect(() => database.prepare(`
      UPDATE runs SET policy_snapshot_hash = NULL WHERE id = ?
    `).run(claim.run.id)).toThrow(/CHECK constraint failed/);
  });

  it("rolls back a general claim when the stored workflow version has a different hash", () => {
    const { database, repository } = createRepositoryFixture();
    database.prepare(`
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES ('general', '2.0.0', '{}', ?, '2026-08-06T12:00:00.000Z')
    `).run(`sha256:${"0".repeat(64)}`);
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "hash-mismatch" });
    repository.transition(item.id, "ready");

    expect(() => repository.claimNext({ engine: "fake" })).toThrow(
      "Workflow definition hash mismatch: general@2.0.0",
    );

    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRuns(item.id)).toEqual([]);
    expect(database.prepare("SELECT * FROM run_stages").all()).toEqual([]);
  });

  it("rolls back a general claim when stored workflow bytes do not match the expected hash", () => {
    const { database, repository } = createRepositoryFixture();
    database.prepare(`
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES ('general', '2.0.0', '{}', ?, '2026-08-06T12:00:00.000Z')
    `).run("sha256:5ea3b308f90345dadf4a5ffc2521595ca827bfa7d3246540d8bbbbceab3d6b44");
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "definition-bytes-mismatch" });
    repository.transition(item.id, "ready");

    expect(() => repository.claimNext({ engine: "fake" })).toThrow(
      "Workflow definition hash mismatch: general@2.0.0",
    );

    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRuns(item.id)).toEqual([]);
    expect(database.prepare("SELECT * FROM run_stages").all()).toEqual([]);
  });

  it("enforces ordered stage transitions and redacts persisted stage results", () => {
    const { repository } = createSensitiveRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "ordered-stages" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;

    expect(() => repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "execute",
      "running",
    )).toThrow("Earlier stages must pass before execute can start");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {
      output: "installation-secret",
    });
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "failed", {
      errorSummary: "installation-secret",
    });
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "review", "skipped");

    expect(repository.listRunStages(claim.run.id).map((stage) => ({
      stageKey: stage.stageKey,
      status: stage.status,
      output: stage.output,
      errorSummary: stage.errorSummary,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", output: "[REDACTED]", errorSummary: undefined },
      { stageKey: "plan", status: "skipped", output: undefined, errorSummary: undefined },
      { stageKey: "plan_review", status: "skipped", output: undefined, errorSummary: undefined },
      { stageKey: "execute", status: "failed", output: undefined, errorSummary: "[REDACTED]" },
      { stageKey: "review", status: "skipped", output: undefined, errorSummary: undefined },
    ]);
  });

  it("fences stage transitions with the active run attempt token", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "stale-stage-token" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;

    expect(() => repository.transitionRunStage(
      claim.run.id,
      "stale-token",
      "prepare",
      "running",
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listRunStages(claim.run.id).map((stage) => ({
      status: stage.status,
      attemptCount: stage.attemptCount,
    }))).toEqual([
      { status: "pending", attemptCount: 0 },
      { status: "skipped", attemptCount: 0 },
      { status: "skipped", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
      { status: "pending", attemptCount: 0 },
    ]);
  });

  it("rejects starts after a stage exhausts its attempt budget", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "stage-attempt-budget" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;

    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "failed");
    database.prepare("UPDATE run_stages SET status = 'retrying' WHERE run_id = ? AND stage_key = 'prepare'").run(claim.run.id);

    expect(() => repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running"))
      .toThrow("Stage attempt limit reached: prepare");
    expect(repository.listRunStages(claim.run.id)[0]?.attemptCount).toBe(1);
  });

  it("rejects worker stage writes after cancellation begins", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "cancelled-stage-owner" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    expect(repository.requestCancellation(item.id)).toBe(true);

    expect(() => repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "prepare",
      "running",
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listRunStages(claim.run.id).map((stage) => stage.status)).toEqual([
      "pending",
      "skipped",
      "skipped",
      "pending",
      "pending",
    ]);
  });

  it("parks an owned planning run behind one exact artifact-bound plan review", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-review-pause");
    const identity = {
      pid: 8123,
      processGroupId: 8123,
      startedAt: "2026-08-10T12:00:00.000Z",
      ownershipToken: "11111111-1111-4111-8111-111111111111",
    };
    repository.recordProcessIdentity(claim.run.id, claim.run.attemptToken, identity);
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );

    const paused = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );

    expect(paused).toMatchObject({
      workItem: { id: item.id, state: "needs_review" },
      review: {
        workItemId: item.id,
        runId: claim.run.id,
        action: "agent.plan",
        status: "pending",
        payloadHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        payload: { artifact_id: artifact.id, artifact_sha256: artifactHash },
      },
    });
    expect(repository.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: claim.run.id,
        status: "running",
        attemptNumber: claim.run.attemptNumber,
        attemptToken: claim.run.attemptToken,
        leaseExpiresAt: undefined,
        processId: undefined,
        processGroupId: undefined,
        processStartedAt: undefined,
        processOwnershipToken: undefined,
        endedAt: undefined,
      }),
    ]);
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "waiting_for_human" },
      { stageKey: "execute", status: "pending" },
      { stageKey: "review", status: "pending" },
    ]);
    expect(repository.listReviews(item.id)).toEqual([paused.review]);
    expect(repository.listPlanHistory(item.id, claim.run.id)).toEqual([{
      round: 1,
      artifact,
      review: paused.review,
      revisionNotes: undefined,
    }]);
    expect(repository.claimPlanContinuation()).toBeUndefined();
  });

  it("fences plan review pause by the active token and exact same-run artifact hash", () => {
    const repository = createRepository();
    const first = claimPlanningRun(repository, "plan-review-fence-first");
    const firstPlan = recordPlanArtifact(
      repository,
      first.claim.run.id,
      first.claim.run.attemptToken,
      1,
    );
    const second = claimPlanningRun(repository, "plan-review-fence-second");
    const secondPlan = recordPlanArtifact(
      repository,
      second.claim.run.id,
      second.claim.run.attemptToken,
      1,
      "# Other plan",
    );
    const stagesBefore = repository.listRunStages(first.claim.run.id);

    expect(() => repository.pauseRunForPlanReview(
      first.claim.run.id,
      "stale-token",
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    )).toThrow(RunAttemptNotActiveError);
    expect(() => repository.pauseRunForPlanReview(
      first.claim.run.id,
      first.claim.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: "0".repeat(64) },
    )).toThrow("Plan artifact hash mismatch");
    expect(() => repository.pauseRunForPlanReview(
      first.claim.run.id,
      first.claim.run.attemptToken,
      { artifactId: secondPlan.artifact.id, artifactHash: secondPlan.artifactHash },
    )).toThrow("Plan artifact does not belong to this run");

    expect(repository.getWorkItem(first.item.id)?.state).toBe("running");
    expect(repository.listRunStages(first.claim.run.id)).toEqual(stagesBefore);
    expect(repository.listReviews(first.item.id)).toEqual([]);

    const paused = repository.pauseRunForPlanReview(
      first.claim.run.id,
      first.claim.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    );
    const duplicatePayload = {
      artifact_id: firstPlan.artifact.id,
      artifact_sha256: firstPlan.artifactHash,
    };
    expect(() => repository.createReview(first.item.id, {
      runId: first.claim.run.id,
      action: "agent.plan",
      payload: duplicatePayload,
      payloadHash: repository.reviewPayloadHash(duplicatePayload),
    })).toThrow("Plan reviews must be created through pauseRunForPlanReview");
    expect(() => repository.pauseRunForPlanReview(
      first.claim.run.id,
      first.claim.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listReviews(first.item.id)).toEqual([paused.review]);

    repository.requestPlanRevision(
      paused.review.id,
      paused.review.payloadHash,
      "Revise the approach.",
    );
    const continued = repository.claimPlanContinuation()!;
    repository.transitionRunStage(
      continued.run.id,
      continued.run.attemptToken,
      "plan",
      "running",
    );
    const continuedStages = repository.listRunStages(first.claim.run.id);
    expect(() => repository.pauseRunForPlanReview(
      continued.run.id,
      continued.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    )).toThrow("Plan artifact already has a review");
    expect(repository.getWorkItem(first.item.id)?.state).toBe("running");
    expect(repository.listRunStages(first.claim.run.id)).toEqual(continuedStages);
    expect(repository.listReviews(first.item.id)).toEqual([
      expect.objectContaining({ id: paused.review.id, status: "rejected" }),
    ]);
  });

  it("approves only an exact pending plan review and continues the same run with a rotated token", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-review-approval");
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const { review } = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );

    expect(() => repository.approvePlanReview(review.id, "sha256:wrong", "will"))
      .toThrow("Review payload hash mismatch");
    expect(() => repository.rejectReview(review.id, review.payloadHash, "will", "wrong path"))
      .toThrow("Plan reviews require a specialized decision");
    expect(repository.getReview(review.id)).toEqual(review);

    const approved = repository.approvePlanReview(review.id, review.payloadHash, "will");
    expect(approved).toMatchObject({
      status: "approved",
      decidedBy: "will",
      decidedAt: expect.any(String),
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan_review"))
      .toMatchObject({ status: "passed", endedAt: expect.any(String) });
    expect(repository.claimNext()).toBeUndefined();

    const continued = repository.claimPlanContinuation({ engine: "claude", leaseMs: 10_000 })!;
    expect(continued.workItem.state).toBe("running");
    expect(continued.run).toMatchObject({
      id: claim.run.id,
      attemptNumber: claim.run.attemptNumber,
      status: "running",
      leaseExpiresAt: expect.any(String),
    });
    expect(continued.run.attemptToken).not.toBe(claim.run.attemptToken);
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(repository.heartbeat(claim.run.id, claim.run.attemptToken)).toBe(false);
    expect(() => repository.approvePlanReview(review.id, review.payloadHash))
      .toThrow("Review is no longer pending");
  });

  it("completes plan-only work at plan approval without making it claimable", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-only-approval", "plan_only");
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const { review } = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );

    repository.approvePlanReview(review.id, review.payloadHash, "will");

    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(repository.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: claim.run.id,
        status: "completed",
        leaseExpiresAt: undefined,
        endedAt: expect.any(String),
      }),
    ]);
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "passed" },
      { stageKey: "execute", status: "skipped" },
      { stageKey: "review", status: "skipped" },
    ]);
    expect(repository.claimPlanContinuation()).toBeUndefined();
  });

  it("rejects plan-only approval when the reviewed physical plan bytes changed", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-only-tampered", "plan_only");
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const { review } = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );
    chmodSync(artifact.path, 0o600);
    writeFileSync(artifact.path, "# Replaced plan\n\nUnsafe bytes.", "utf8");
    chmodSync(artifact.path, 0o400);

    expect(() => repository.approvePlanReview(review.id, review.payloadHash, "will"))
      .toThrow("Plan artifact bytes do not match metadata");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.getReview(review.id)?.status).toBe("pending");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      status: "running",
      leaseExpiresAt: undefined,
    });
  });

  it("allows plan revision when the reviewed physical plan bytes changed", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-revision-tampered");
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const { review } = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );
    chmodSync(artifact.path, 0o600);
    writeFileSync(artifact.path, "# Replaced plan\n\nUnsafe bytes.", "utf8");
    chmodSync(artifact.path, 0o400);

    const revised = repository.requestPlanRevision(
      review.id,
      review.payloadHash,
      "Replace the corrupted plan.",
      "will",
    );

    expect(revised).toMatchObject({
      status: "rejected",
      decisionNote: "Replace the corrupted plan.",
      decidedBy: "will",
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      status: "running",
      leaseExpiresAt: undefined,
    });
  });

  it("allows plan cancellation when the reviewed physical plan file is missing", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-cancel-missing");
    const { artifact, artifactHash } = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const { review } = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: artifact.id, artifactHash },
    );
    rmSync(artifact.path);

    const cancelled = repository.cancelPendingReview(
      review.id,
      review.payloadHash,
      "will",
    );

    expect(cancelled).toMatchObject({
      status: "rejected",
      decisionNote: "Cancellation requested",
      decidedBy: "will",
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      status: "cancelled",
      leaseExpiresAt: undefined,
      errorSummary: "Cancellation requested",
    });
  });

  it.each(["approval", "revision"] as const)(
    "cancels a lease-free plan continuation after %s without orphaning its run",
    (decision) => {
      const repository = createRepository();
      const { item, claim } = claimPlanningRun(repository, `cancel-plan-${decision}`);
      const { artifact, artifactHash } = recordPlanArtifact(
        repository,
        claim.run.id,
        claim.run.attemptToken,
        1,
      );
      const { review } = repository.pauseRunForPlanReview(
        claim.run.id,
        claim.run.attemptToken,
        { artifactId: artifact.id, artifactHash },
      );
      if (decision === "approval") {
        repository.approvePlanReview(review.id, review.payloadHash);
      } else {
        repository.requestPlanRevision(review.id, review.payloadHash, "Add rollback steps.");
      }

      expect(() => repository.transition(item.id, "cancelled"))
        .toThrow("Active run must be cancelled through requestCancellation");
      expect(repository.requestCancellation(item.id)).toBe(true);
      expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
      expect(repository.listRuns(item.id)).toEqual([expect.objectContaining({
        id: claim.run.id,
        status: "cancelled",
        leaseExpiresAt: undefined,
        errorSummary: "Cancellation requested",
      })]);
      expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
        stageKey,
        status,
      }))).toEqual(decision === "approval" ? [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "passed" },
        { stageKey: "plan_review", status: "passed" },
        { stageKey: "execute", status: "cancelled" },
        { stageKey: "review", status: "skipped" },
      ] : [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "cancelled" },
        { stageKey: "plan_review", status: "skipped" },
        { stageKey: "execute", status: "skipped" },
        { stageKey: "review", status: "skipped" },
      ]);
    },
  );

  it("records notes on immutable plan revisions and makes the same attempt claimable", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-review-revision");
    const firstPlan = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const firstPause = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    );

    expect(() => repository.requestPlanRevision(
      firstPause.review.id,
      firstPause.review.payloadHash,
      "   ",
      "will",
    )).toThrow("Plan revision notes are required");
    expect(repository.getReview(firstPause.review.id)).toEqual(firstPause.review);

    const rejected = repository.requestPlanRevision(
      firstPause.review.id,
      firstPause.review.payloadHash,
      "Add a rollback step.",
      "will",
    );
    expect(rejected).toMatchObject({
      status: "rejected",
      decisionNote: "Add a rollback step.",
      decidedBy: "will",
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "retrying" },
      { stageKey: "plan_review", status: "pending" },
      { stageKey: "execute", status: "pending" },
      { stageKey: "review", status: "pending" },
    ]);

    const continued = repository.claimPlanContinuation()!;
    expect(continued.run).toMatchObject({
      id: claim.run.id,
      attemptNumber: claim.run.attemptNumber,
      status: "running",
    });
    expect(continued.run.attemptToken).not.toBe(claim.run.attemptToken);
    repository.transitionRunStage(
      continued.run.id,
      continued.run.attemptToken,
      "plan",
      "running",
    );
    const secondPlan = recordPlanArtifact(
      repository,
      continued.run.id,
      continued.run.attemptToken,
      2,
      "# Revised plan\n\nAdd rollback.",
    );
    const secondPause = repository.pauseRunForPlanReview(
      continued.run.id,
      continued.run.attemptToken,
      { artifactId: secondPlan.artifact.id, artifactHash: secondPlan.artifactHash },
    );

    expect(repository.getArtifact(firstPlan.artifact.id)).toEqual(firstPlan.artifact);
    expect(repository.listPlanHistory(item.id, claim.run.id).map((entry) => ({
      round: entry.round,
      artifactId: entry.artifact.id,
      reviewStatus: entry.review.status,
      revisionNotes: entry.revisionNotes,
    }))).toEqual([
      {
        round: 1,
        artifactId: firstPlan.artifact.id,
        reviewStatus: "rejected",
        revisionNotes: "Add a rollback step.",
      },
      {
        round: 2,
        artifactId: secondPlan.artifact.id,
        reviewStatus: "pending",
        revisionNotes: undefined,
      },
    ]);
    expect(repository.listReviews(item.id)).toEqual([rejected, secondPause.review]);
  });

  it("blocks the third plan revision request using the frozen limit of two", () => {
    const repository = createRepository();
    const { item, claim } = claimPlanningRun(repository, "plan-review-limit");
    let activeClaim = claim;
    let blockedReviewId: string | undefined;

    expect(JSON.parse(claim.run.policySnapshot!).policy.limits.planRevisions).toBe(2);
    for (let round = 1; round <= 3; round += 1) {
      const plan = recordPlanArtifact(
        repository,
        activeClaim.run.id,
        activeClaim.run.attemptToken,
        round,
      );
      const paused = repository.pauseRunForPlanReview(
        activeClaim.run.id,
        activeClaim.run.attemptToken,
        { artifactId: plan.artifact.id, artifactHash: plan.artifactHash },
      );
      blockedReviewId = paused.review.id;
      repository.requestPlanRevision(
        paused.review.id,
        paused.review.payloadHash,
        `Revision ${round} notes.`,
      );
      if (round < 3) {
        activeClaim = repository.claimPlanContinuation()!;
        repository.transitionRunStage(
          activeClaim.run.id,
          activeClaim.run.attemptToken,
          "plan",
          "running",
        );
      }
    }

    expect(repository.getReview(blockedReviewId!)?.status).toBe("rejected");
    expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
    expect(repository.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: claim.run.id,
        status: "failed",
        leaseExpiresAt: undefined,
        endedAt: expect.any(String),
        errorSummary: "Plan revision limit exhausted",
      }),
    ]);
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "failed" },
      { stageKey: "execute", status: "skipped" },
      { stageKey: "review", status: "skipped" },
    ]);
    expect(repository.listReviews(item.id).map(({ status, decisionNote }) => ({
      status,
      decisionNote,
    }))).toEqual([
      { status: "rejected", decisionNote: "Revision 1 notes." },
      { status: "rejected", decisionNote: "Revision 2 notes." },
      { status: "rejected", decisionNote: "Revision 3 notes." },
    ]);
    expect(repository.claimPlanContinuation()).toBeUndefined();
  });

  it("rejects stale plan decisions, altered artifact identity, and output reviews without changes", () => {
    const { database, repository } = createRepositoryFixture();
    const planning = claimPlanningRun(repository, "plan-decision-fences");
    const plan = recordPlanArtifact(
      repository,
      planning.claim.run.id,
      planning.claim.run.attemptToken,
      1,
    );
    const paused = repository.pauseRunForPlanReview(
      planning.claim.run.id,
      planning.claim.run.attemptToken,
      { artifactId: plan.artifact.id, artifactHash: plan.artifactHash },
    );
    const stateBefore = repository.getWorkItem(planning.item.id);
    const stagesBefore = repository.listRunStages(planning.claim.run.id);

    database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?").run(
      JSON.stringify({ sha256: "0".repeat(64) }),
      plan.artifact.id,
    );
    expect(() => repository.approvePlanReview(
      paused.review.id,
      paused.review.payloadHash,
    )).toThrow("Plan artifact hash mismatch");
    expect(repository.getReview(paused.review.id)).toEqual(paused.review);
    expect(repository.getWorkItem(planning.item.id)).toEqual(stateBefore);
    expect(repository.listRunStages(planning.claim.run.id)).toEqual(stagesBefore);

    const outputItem = repository.ingest({
      ...slackEnvelope,
      source_event_id: "plan-decision-output-review",
    });
    repository.transition(outputItem.id, "ready");
    const outputClaim = repository.claimNext({ engine: "fake" })!;
    const payload = { output: "Draft", exit_code: 0 };
    repository.finishRun(outputClaim.run.id, outputClaim.run.attemptToken, {
      state: "needs_review",
      review: {
        action: "agent.output",
        payload,
        payloadHash: repository.reviewPayloadHash(payload),
      },
    });
    const outputReview = repository.listReviews(outputItem.id)[0]!;

    expect(() => repository.approvePlanReview(outputReview.id, outputReview.payloadHash))
      .toThrow("Review is not a plan review");
    expect(() => repository.requestPlanRevision(
      outputReview.id,
      outputReview.payloadHash,
      "Revise the output.",
    )).toThrow("Review is not a plan review");
    expect(repository.getReview(outputReview.id)).toEqual(outputReview);
    expect(repository.getWorkItem(outputItem.id)?.state).toBe("needs_review");
  });

  it("requires the plan review to be the sole pending review before deciding it", () => {
    const repository = createRepository();
    const planning = claimPlanningRun(repository, "plan-review-sole-pending");
    const plan = recordPlanArtifact(
      repository,
      planning.claim.run.id,
      planning.claim.run.attemptToken,
      1,
    );
    const paused = repository.pauseRunForPlanReview(
      planning.claim.run.id,
      planning.claim.run.attemptToken,
      { artifactId: plan.artifact.id, artifactHash: plan.artifactHash },
    );
    const outputPayload = { output: "Unrelated draft", exit_code: 0 };
    repository.createReview(planning.item.id, {
      runId: planning.claim.run.id,
      action: "agent.output",
      payload: outputPayload,
      payloadHash: repository.reviewPayloadHash(outputPayload),
    });
    const reviewsBefore = repository.listReviews(planning.item.id);
    const stagesBefore = repository.listRunStages(planning.claim.run.id);

    expect(() => repository.approvePlanReview(paused.review.id, paused.review.payloadHash))
      .toThrow("Plan review must be the sole pending review");
    expect(() => repository.requestPlanRevision(
      paused.review.id,
      paused.review.payloadHash,
      "Revise the plan.",
    )).toThrow("Plan review must be the sole pending review");
    expect(repository.getWorkItem(planning.item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(planning.item.id)).toEqual(reviewsBefore);
    expect(repository.listRunStages(planning.claim.run.id)).toEqual(stagesBefore);
  });

  it("resolves an owned agent-selected direct decision without a plan review", () => {
    const repository = createRepository();
    const item = repository.ingest({
      ...generalEnvelope,
      source_event_id: "agent-selected-direct-decision",
      mode: "agent_selected",
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");

    expect(() => repository.resolveAgentSelectedDirect(
      claim.run.id,
      "stale-token",
    )).toThrow(RunAttemptNotActiveError);

    repository.resolveAgentSelectedDirect(claim.run.id, claim.run.attemptToken);

    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "pending" },
      { stageKey: "review", status: "pending" },
    ]);
    expect(repository.listReviews(item.id)).toEqual([]);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  });

  it("does not resolve agent-selected direct after an explicit plan enters revision", () => {
    const repository = createRepository();
    const item = repository.ingest({
      ...generalEnvelope,
      source_event_id: "agent-selected-revision-remains-planned",
      mode: "agent_selected",
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const firstPlan = recordPlanArtifact(
      repository,
      claim.run.id,
      claim.run.attemptToken,
      1,
    );
    const paused = repository.pauseRunForPlanReview(
      claim.run.id,
      claim.run.attemptToken,
      { artifactId: firstPlan.artifact.id, artifactHash: firstPlan.artifactHash },
    );
    repository.requestPlanRevision(
      paused.review.id,
      paused.review.payloadHash,
      "Add rollback steps.",
    );
    const continued = repository.claimPlanContinuation()!;
    repository.transitionRunStage(continued.run.id, continued.run.attemptToken, "plan", "running");
    const stagesBefore = repository.listRunStages(claim.run.id);

    expect(() => repository.resolveAgentSelectedDirect(
      continued.run.id,
      continued.run.attemptToken,
    )).toThrow("Agent-selected revision requires a plan");

    expect(repository.listRunStages(claim.run.id)).toEqual(stagesBefore);
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
  });

  it.each(["agent.plan", "agent.output"] as const)(
    "cancels an exact pending %s review while retaining immutable artifacts",
    (action) => {
      const repository = createRepository();
      let item;
      let claim;
      let review;
      let artifact;
      if (action === "agent.plan") {
        ({ item, claim } = claimPlanningRun(repository, "cancel-plan-review"));
        const recorded = recordPlanArtifact(
          repository,
          claim.run.id,
          claim.run.attemptToken,
          1,
        );
        artifact = recorded.artifact;
        review = repository.pauseRunForPlanReview(
          claim.run.id,
          claim.run.attemptToken,
          { artifactId: recorded.artifact.id, artifactHash: recorded.artifactHash },
        ).review;
      } else {
        ({ item, claim } = claimExecutingGeneralRun(repository, "cancel-output-review"));
        const payload = { output: "draft" };
        repository.finishRun(claim.run.id, claim.run.attemptToken, {
          state: "needs_review",
          output: "draft",
          artifacts: [{
            kind: "agent.final_text",
            path: "/tmp/final.txt",
            metadata: { bytes: 5 },
          }],
          review: {
            action: "agent.output",
            payload,
            payloadHash: repository.reviewPayloadHash(payload),
          },
        });
        review = repository.listReviews(item.id)[0]!;
        artifact = repository.listArtifacts(item.id)[0]!;
      }

      expect(() => repository.cancelPendingReview(
        review.id,
        "sha256:wrong",
      )).toThrow("Review payload hash mismatch");
      repository.cancelPendingReview(review.id, review.payloadHash, "will");

      expect(repository.getReview(review.id)).toMatchObject({
        status: "rejected",
        decidedBy: "will",
        decisionNote: "Cancellation requested",
      });
      expect(repository.listActiveNotifications().filter(({ kind }) => kind === "approval_requested")).toEqual([]);
      expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
      expect(repository.listRuns(item.id)).toEqual([
        expect.objectContaining({
          id: claim.run.id,
          status: "cancelled",
          leaseExpiresAt: undefined,
          errorSummary: "Cancellation requested",
        }),
      ]);
      expect(repository.getArtifact(artifact.id)).toEqual(artifact);
      expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
        stageKey,
        status,
      }))).toEqual(action === "agent.plan" ? [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "passed" },
        { stageKey: "plan_review", status: "cancelled" },
        { stageKey: "execute", status: "skipped" },
        { stageKey: "review", status: "skipped" },
      ] : [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "skipped" },
        { stageKey: "plan_review", status: "skipped" },
        { stageKey: "execute", status: "passed" },
        { stageKey: "review", status: "cancelled" },
      ]);
    },
  );

  it("completes a staged YOLO run without creating an output review", () => {
    const repository = createRepository();
    const item = repository.ingest({
      ...generalEnvelope,
      source_event_id: "yolo-completion",
      mode: "plan",
      yolo: true,
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");

    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "completed",
      output: "fast result",
    });

    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(repository.listReviews(item.id)).toEqual([]);
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("settles the associated human stage inside approval and rejection transactions", () => {
    for (const decision of ["approved", "rejected"] as const) {
      const repository = createRepository();
      const item = repository.ingest({
        ...generalEnvelope,
        source_event_id: `review-stage-${decision}`,
      });
      repository.transition(item.id, "ready");
      const claim = repository.claimNext({ engine: "fake" })!;
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
      const payload = { output: "draft", exit_code: 0 };
      repository.finishRun(claim.run.id, claim.run.attemptToken, {
        state: "needs_review",
        review: {
          action: "agent.output",
          payload,
          payloadHash: repository.reviewPayloadHash(payload),
        },
      });
      expect(() => repository.transitionRunStage(
        claim.run.id,
        claim.run.attemptToken,
        "review",
        decision === "approved" ? "passed" : "failed",
      )).toThrow(RunAttemptNotActiveError);
      const review = repository.listReviews(item.id)[0]!;

      if (decision === "approved") repository.approveReview(review.id, review.payloadHash);
      else repository.rejectReview(review.id, review.payloadHash);

      expect(repository.listRunStages(claim.run.id).find((stage) => stage.stageKey === "review")?.status).toBe(
        decision === "approved" ? "passed" : "failed",
      );
    }
  });

  it("rejects direct completion of a staged general run without changing its lifecycle", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "direct-completion" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    const stages = repository.listRunStages(claim.run.id);

    expect(() => repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "completed",
      output: "bypassed review",
    })).toThrow("Staged general runs must complete through review approval");

    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRuns(item.id)[0]).toMatchObject({ status: "claimed", endedAt: undefined });
    expect(repository.listRunStages(claim.run.id)).toEqual(stages);
  });

  it("rejects staged needs-review finalization without its run-bound review", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "missing-run-review" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");

    expect(() => repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "missing review request",
    })).toThrow("Staged needs_review finalization requires a run-bound review");

    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRuns(item.id)[0]).toMatchObject({ status: "claimed", endedAt: undefined });
    expect(repository.listRunStages(claim.run.id).map((stage) => stage.status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "running",
      "pending",
    ]);
  });

  it("accepts an already-passed execute stage when atomically entering review", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "passed-execute-review" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "passed", {
      output: "already persisted",
    });
    const payload = { output: "already persisted", exit_code: 0 };

    expect(repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "already persisted",
      review: {
        action: "agent.output",
        payload,
        payloadHash: repository.reviewPayloadHash(payload),
      },
    }).state).toBe("needs_review");

    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status, output }) => ({
      stageKey,
      status,
      output,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", output: undefined },
      { stageKey: "plan", status: "skipped", output: undefined },
      { stageKey: "plan_review", status: "skipped", output: undefined },
      { stageKey: "execute", status: "passed", output: "already persisted" },
      { stageKey: "review", status: "waiting_for_human", output: undefined },
    ]);
  });

  it("preserves an already-failed execute stage and skips review during failed finalization", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "failed-execute-finalize" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "failed", {
      errorSummary: "original failure",
    });

    expect(repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "failed",
      errorSummary: "final failure",
    }).state).toBe("failed");

    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status, errorSummary }) => ({
      stageKey,
      status,
      errorSummary,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", errorSummary: undefined },
      { stageKey: "plan", status: "skipped", errorSummary: undefined },
      { stageKey: "plan_review", status: "skipped", errorSummary: undefined },
      { stageKey: "execute", status: "failed", errorSummary: "original failure" },
      { stageKey: "review", status: "skipped", errorSummary: undefined },
    ]);
  });

  it("rejects expired-lease interruption without changing run, work, or stage state", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "expired-interrupt" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-01-01T12:00:00.000Z");
    const claim = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "prepare",
      "running",
      {},
      new Date("2026-01-01T12:00:00.100Z"),
    );
    const runBefore = repository.listRuns(item.id)[0];
    const stagesBefore = repository.listRunStages(claim.run.id);

    expect(() => repository.interruptRun(claim.run.id, claim.run.attemptToken)).toThrow(
      RunAttemptNotActiveError,
    );

    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRuns(item.id)[0]).toEqual(runBefore);
    expect(repository.listRunStages(claim.run.id)).toEqual(stagesBefore);
  });

  it("rejects runless and older reviews while allowing the exact waiting run review", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "exact-review-link" });
    repository.transition(item.id, "ready");
    const first = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(first.run.id, first.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(first.run.id, first.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(first.run.id, first.run.attemptToken, "execute", "running");
    repository.finishRunAndRequeue(first.run.id, first.run.attemptToken, {
      state: "failed",
      errorSummary: "retry once",
    });
    const current = repository.claimNext({ engine: "fake" })!;
    repository.transitionRunStage(current.run.id, current.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(current.run.id, current.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(current.run.id, current.run.attemptToken, "execute", "running");
    const currentPayload = { output: "current", exit_code: 0 };
    repository.finishRun(current.run.id, current.run.attemptToken, {
      state: "needs_review",
      review: {
        action: "agent.output",
        payload: currentPayload,
        payloadHash: repository.reviewPayloadHash(currentPayload),
      },
    });
    const exact = repository.listReviews(item.id)[0]!;
    const olderPayload = { output: "older", exit_code: 0 };
    const older = repository.createReview(item.id, {
      runId: first.run.id,
      action: "agent.output",
      payload: olderPayload,
      payloadHash: repository.reviewPayloadHash(olderPayload),
    });
    const runlessPayload = { output: "runless", exit_code: 0 };
    const runless = repository.createReview(item.id, {
      action: "agent.output",
      payload: runlessPayload,
      payloadHash: repository.reviewPayloadHash(runlessPayload),
    });

    expect(() => repository.approveReview(older.id, older.payloadHash)).toThrow();
    expect(() => repository.approveReview(runless.id, runless.payloadHash)).toThrow(
      "Staged review decision must target the current waiting run",
    );
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listRunStages(current.run.id).find((stage) => stage.stageKey === "review")?.status)
      .toBe("waiting_for_human");

    expect(repository.approveReview(exact.id, exact.payloadHash).status).toBe("approved");
    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(repository.listRunStages(current.run.id).find((stage) => stage.stageKey === "review")?.status)
      .toBe("passed");
  });

  it("returns the existing item without duplicating its ingestion event", () => {
    const repo = createRepository();

    const first = repo.ingest(slackEnvelope);
    const duplicate = repo.ingest(slackEnvelope);

    expect(duplicate.id).toBe(first.id);
    expect(repo.events(first.id).map((event) => event.type)).toEqual(["work.ingested"]);
  });

  it("persists work items and enforces domain transitions", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);

    expect(repo.getWorkItem(item.id)).toEqual(item);
    expect(repo.listWorkItems()).toEqual([item]);
    expect(() => repo.transition(item.id, "completed")).toThrow(
      "Invalid transition: inbox -> completed",
    );

    const ready = repo.transition(item.id, "ready");
    expect(ready.state).toBe("ready");
    expect(repo.events(item.id).map((event) => event.type)).toEqual([
      "work.ingested",
      "work.transitioned",
    ]);
  });

  it("requires run-owned transitions to use claim and finish operations", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");

    expect(() => repo.transition(item.id, "running")).toThrow(
      "Run-owned transition must use claimNext() or finishRun()",
    );
    const claim = repo.claimNext({ engine: "codex" })!;
    expect(() => repo.transition(item.id, "completed")).toThrow(
      "Run-owned transition must use claimNext() or finishRun()",
    );
    expect(repo.getWorkItem(item.id)?.state).toBe("running");

    expect(
      repo.finishRun(claim.run.id, claim.run.attemptToken, {
        state: "completed",
        exitCode: 0,
      }).state,
    ).toBe("completed");
  });

  it("claims, heartbeats, and completes a run with its current attempt token", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");

    const claim = repo.claimNext({ engine: "codex", leaseMs: 30_000 });
    expect(claim?.workItem.state).toBe("running");
    expect(claim?.run.engine).toBe("codex");
    expect(() =>
      repo.finishRun(claim!.run.id, "stale-token", {
        state: "completed",
        output: "stale result",
        exitCode: 0,
      }),
    ).toThrow("Run attempt is no longer active");
    expect(repo.heartbeat(claim!.run.id, claim!.run.attemptToken, 30_000)).toBe(true);

    const completed = repo.finishRun(claim!.run.id, claim!.run.attemptToken, {
      state: "completed",
      output: "Launch update drafted",
      exitCode: 0,
    });
    expect(completed.state).toBe("completed");
    expect(repo.events(item.id).map((event) => event.type)).toEqual([
      "work.ingested",
      "work.transitioned",
      "run.claimed",
      "run.heartbeat",
      "run.finished",
    ]);
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: claim?.run.id,
        attemptNumber: 1,
        output: "Launch update drafted",
        status: "completed",
      }),
    ]);
  });

  it("records a fenced workflow event and ordered completion artifacts", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "fenced-workflow-records" });
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    const event = repo.recordRunEvent(
      claim.run.id,
      claim.run.attemptToken,
      "article.context_selected",
      { selected_paths: ["index.md"], total_bytes: 1200 },
    );
    repo.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "completed",
      artifacts: [
        { kind: "article.context", path: "/tmp/context.json" },
        { kind: "obsidian.markdown", path: "/tmp/source.md" },
      ],
    });

    expect(event).toMatchObject({
      workItemId: item.id,
      runId: claim.run.id,
      type: "article.context_selected",
      data: { selected_paths: ["index.md"], total_bytes: 1200 },
    });
    expect(repo.listArtifacts(item.id).map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "article.context", path: "/tmp/context.json" },
      { kind: "obsidian.markdown", path: "/tmp/source.md" },
    ]);
    expect(repo.events(item.id).map((record) => record.type)).toEqual([
      "work.ingested",
      "work.transitioned",
      "run.claimed",
      "article.context_selected",
      "run.finished",
      "artifact.created",
      "artifact.created",
    ]);
  });

  it("atomically binds a finished Research execution to exact hashed artifacts and review", () => {
    const { directory, repository } = createRepositoryFixture();
    const { item, claim, invocation, output } = claimExecutingResearchRun(
      repository,
      "research-result-checkpoint",
    );
    const runDirectory = join(directory, "runs", claim.run.id);
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    const reportContent = "# Repository research\n\nBound result. [source:s1]\n";
    const sourcesContent = `{
  "sources": [
    {
      "id": "s1",
      "url": "https://example.com/",
      "title": "Example"
    }
  ]
}\n`;
    const reportPath = join(runDirectory, "research-report.md");
    const sourcesPath = join(runDirectory, "research-sources.json");
    writeFileSync(reportPath, reportContent, { mode: 0o600 });
    chmodSync(reportPath, 0o400);
    writeFileSync(sourcesPath, sourcesContent, { mode: 0o600 });
    chmodSync(sourcesPath, 0o400);
    const reportHash = createHash("sha256").update(reportContent).digest("hex");
    const sourcesHash = createHash("sha256").update(sourcesContent).digest("hex");
    const input = {
      executionInvocationId: invocation.id,
      output,
      report: {
        path: reportPath,
        bytes: Buffer.byteLength(reportContent),
        sha256: reportHash,
      },
      sources: {
        path: sourcesPath,
        bytes: Buffer.byteLength(sourcesContent),
        sha256: sourcesHash,
      },
    };

    expect(() => repository.finishResearchRun(claim.run.id, claim.run.attemptToken, {
      ...input,
      report: { ...input.report, sha256: "0".repeat(64) },
    })).toThrow("Research artifact hash does not match");
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listArtifacts(item.id)).toEqual([]);
    expect(repository.listReviews(item.id)).toEqual([]);

    expect(repository.finishResearchRun(claim.run.id, claim.run.attemptToken, input).state)
      .toBe("needs_review");
    const artifacts = repository.listArtifacts(item.id);
    const report = artifacts.find(({ kind }) => kind === "research.report")!;
    const sources = artifacts.find(({ kind }) => kind === "research.sources")!;
    expect(artifacts).toHaveLength(2);
    expect(report.metadata).toMatchObject({
      bytes: Buffer.byteLength(reportContent),
      sha256: reportHash,
      execution_invocation_id: invocation.id,
    });
    expect(sources.metadata).toMatchObject({
      bytes: Buffer.byteLength(sourcesContent),
      sha256: sourcesHash,
      execution_invocation_id: invocation.id,
    });
    expect(repository.listReviews(item.id)).toEqual([
      expect.objectContaining({
        action: "agent.output",
        payload: {
          execution_invocation_id: invocation.id,
          report_artifact_id: report.id,
          report_artifact_sha256: reportHash,
          sources_artifact_id: sources.id,
          sources_artifact_sha256: sourcesHash,
        },
      }),
    ]);
    expect(repository.finishResearchRun(claim.run.id, claim.run.attemptToken, input).state)
      .toBe("needs_review");
    expect(repository.listArtifacts(item.id)).toHaveLength(2);
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("fences workflow events from stale attempt tokens", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "stale-workflow-event" });
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    expect(() => repo.recordRunEvent(
      claim.run.id,
      "stale-token",
      "article.context_selected",
      { selected_paths: ["index.md"] },
    )).toThrow(RunAttemptNotActiveError);
    expect(repo.events(item.id).map((record) => record.type)).not.toContain(
      "article.context_selected",
    );
  });

  it("records an intermediate artifact immediately and fences stale or expired attempts", () => {
    const { repository } = createSensitiveRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "fenced-run-artifact" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-05T12:00:00.000Z");
    const claim = repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt })!;
    const recordedAt = new Date("2026-08-05T12:00:00.500Z");

    const artifact = repository.recordRunArtifact(
      claim.run.id,
      claim.run.attemptToken,
      {
        kind: "article.context",
        path: "/tmp/installation-secret.json",
        metadata: { note: "installation-secret" },
      },
      recordedAt,
    );

    expect(artifact).toMatchObject({
      workItemId: item.id,
      runId: claim.run.id,
      kind: "article.context",
      path: "/tmp/[REDACTED].json",
      metadata: { note: "[REDACTED]" },
      createdAt: recordedAt.toISOString(),
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRuns(item.id)[0]).toMatchObject({ status: "claimed" });
    expect(repository.listArtifacts(item.id)).toEqual([artifact]);
    expect(() => repository.recordRunArtifact(
      claim.run.id,
      "stale-token",
      { kind: "article.manifest", path: "/tmp/manifest.json" },
      recordedAt,
    )).toThrow(RunAttemptNotActiveError);
    expect(() => repository.recordRunArtifact(
      claim.run.id,
      claim.run.attemptToken,
      { kind: "article.manifest", path: "/tmp/manifest.json" },
      new Date("2026-08-05T12:00:01.001Z"),
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listArtifacts(item.id)).toEqual([artifact]);
  });

  it("rolls back run completion when its review request is invalid", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    expect(() =>
      repo.finishRun(claim.run.id, claim.run.attemptToken, {
        state: "needs_review",
        output: "Launch update drafted",
        exitCode: 0,
        review: {
          action: "agent.output",
          payloadHash: "sha256:invalid-payload",
          payload: { output: undefined },
        },
      }),
    ).toThrow();

    expect(repo.getWorkItem(item.id)?.state).toBe("running");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: claim.run.id, status: "claimed", output: undefined }),
    ]);
    expect(repo.listReviews(item.id)).toEqual([]);
    expect(repo.events(item.id).map((event) => event.type)).toEqual([
      "work.ingested",
      "work.transitioned",
      "run.claimed",
    ]);
  });

  it("reads persisted artifacts for a work item", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest(slackEnvelope);
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "artifact-1",
      item.id,
      "markdown",
      "/tmp/launch-update.md",
      JSON.stringify({ label: "Launch update" }),
      "2026-08-04T12:00:00.000Z",
    );

    expect(repository.listArtifacts(item.id)).toEqual([{
      id: "artifact-1",
      workItemId: item.id,
      kind: "markdown",
      path: "/tmp/launch-update.md",
      metadata: { label: "Launch update" },
      createdAt: "2026-08-04T12:00:00.000Z",
    }]);
  });

  it("recovers an expired run and fences its stale attempt", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const staleClaim = repo.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt })!;

    expect(repo.recoverStaleRuns(new Date("2026-08-04T12:00:02.000Z"))).toBe(1);
    const newClaim = repo.claimNext({
      engine: "claude",
      leaseMs: 30_000,
      now: new Date("2026-08-04T12:00:03.000Z"),
    })!;
    expect(repo.recoverStaleRuns(new Date("2026-08-04T12:00:34.000Z"))).toBe(1);

    expect(newClaim.run.attemptToken).not.toBe(staleClaim.run.attemptToken);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(() =>
      repo.finishRun(staleClaim.run.id, staleClaim.run.attemptToken, {
        state: "completed",
        output: "late result",
        exitCode: 0,
      }),
    ).toThrow("Run attempt is no longer active");
  });

  it("does not let an expired owner renew or finish while recovery is starting", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "expired-owner-race" });
    repo.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repo.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt })!;
    const recoveryStartedAt = new Date("2026-08-04T12:00:02.000Z");

    const staleSnapshot = repo.listStaleRuns(recoveryStartedAt);
    expect(staleSnapshot.map((run) => run.id)).toEqual([stale.run.id]);
    expect(repo.heartbeat(stale.run.id, stale.run.attemptToken, 30_000, recoveryStartedAt)).toBe(false);
    expect(() => repo.finishRun(stale.run.id, stale.run.attemptToken, {
      state: "completed",
      output: "late completion",
    })).toThrow("Run attempt is no longer active");

    const recoveryClaim = repo.claimStaleRun(staleSnapshot[0]!, recoveryStartedAt)!;
    expect(repo.recoverStaleRun(
      stale.run.id,
      recoveryClaim.recoveryToken,
      "not_running",
      recoveryStartedAt,
    ).state).toBe("ready");
  });

  it("allows only one recovery claimant for a stale snapshot", () => {
    const { databasePath, repository } = createRepositoryFixture();
    const secondDatabase = openDatabase(databasePath);
    cleanups.push(() => secondDatabase.close());
    const secondRepository = new AgentRepository(secondDatabase);
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "single-recovery-claim" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt });
    const recoveryStartedAt = new Date("2026-08-04T12:00:02.000Z");
    const stale = repository.listStaleRuns(recoveryStartedAt)[0]!;

    const firstClaim = repository.claimStaleRun(stale, recoveryStartedAt, 1_000);
    const secondClaim = secondRepository.claimStaleRun(stale, recoveryStartedAt, 1_000);

    expect(firstClaim).toBeDefined();
    expect(firstClaim?.recoveryToken).not.toBe(stale.attemptToken);
    expect(firstClaim?.run.leaseExpiresAt).toBe("2026-08-04T12:00:03.000Z");
    expect(secondClaim).toBeUndefined();
    expect(repository.recoverStaleRun(
      stale.id,
      firstClaim!.recoveryToken,
      "not_running",
      recoveryStartedAt,
    ).state).toBe("ready");
  });

  it("makes a crashed recovery claim stale again after its bounded lease", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-recovery-restart-"));
    const databasePath = join(directory, "agentos.sqlite");
    let database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    let repository = new AgentRepository(database);
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "recovery-claim-restart" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt });
    const firstRecoveryAt = new Date("2026-08-04T12:00:02.000Z");
    const originalStale = repository.listStaleRuns(firstRecoveryAt)[0]!;
    const firstRecovery = repository.claimStaleRun(originalStale, firstRecoveryAt, 1_000)!;
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
    expect(repository.listStaleRuns(new Date("2026-08-04T12:00:02.999Z"))).toEqual([]);
    const takeoverAt = new Date("2026-08-04T12:00:03.001Z");
    const crashedRecovery = repository.listStaleRuns(takeoverAt)[0]!;
    const takeover = repository.claimStaleRun(crashedRecovery, takeoverAt, 1_000)!;

    expect(takeover.recoveryToken).not.toBe(firstRecovery.recoveryToken);
    expect(takeover.run).toMatchObject({
      status: "claimed",
      leaseExpiresAt: "2026-08-04T12:00:04.001Z",
    });
  });

  it("rejects a late recovery owner after its token is taken over", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "recovery-owner-takeover" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt });
    const firstRecoveryAt = new Date("2026-08-04T12:00:02.000Z");
    const firstRecovery = repository.claimStaleRun(
      repository.listStaleRuns(firstRecoveryAt)[0]!,
      firstRecoveryAt,
      1_000,
    )!;
    const takeoverAt = new Date("2026-08-04T12:00:03.001Z");
    const takeover = repository.claimStaleRun(
      repository.listStaleRuns(takeoverAt)[0]!,
      takeoverAt,
      1_000,
    )!;
    const finalizedAt = new Date("2026-08-04T12:00:03.002Z");

    expect(() => repository.recoverStaleRun(
      firstRecovery.run.id,
      firstRecovery.recoveryToken,
      "not_running",
      finalizedAt,
    )).toThrow("Run attempt is no longer active");
    expect(repository.recoverStaleRun(
      takeover.run.id,
      takeover.recoveryToken,
      "not_running",
      finalizedAt,
    ).state).toBe("ready");
  });

  it("resumes the same staged run after its completed prefix", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-completed-prefix" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "running", {}, claimedAt);
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "passed", {}, claimedAt);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;

    const result: StagedRecoveryResult = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    );

    expect(result.kind).toBe("resumed");
    if (result.kind !== "resumed") return;
    expect(result.claim.run).toMatchObject({
      id: stale.run.id,
      attemptNumber: 1,
      attemptToken: recovery.recoveryToken,
      status: "running",
    });
    expect(result.claim.workItem.state).toBe("running");
    expect(repository.listRunStages(stale.run.id).map(({ stageKey, status }) => ({ stageKey, status }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "pending" },
      { stageKey: "review", status: "pending" },
    ]);
    expect(repository.events(item.id).at(-1)).toMatchObject({
      type: "run.resumed",
      data: { attempt: 1, stage_key: "execute", process_recovery: "not_running" },
    });
  });

  it.each([
    {
      failure: "missing persisted response",
      corrupt(database: DatabaseSync, gateId: string) {
        database.prepare("UPDATE human_gates SET response_json = NULL WHERE id = ?").run(gateId);
      },
    },
    {
      failure: "unexpected stage binding",
      corrupt(database: DatabaseSync, gateId: string) {
        database.prepare("UPDATE human_gates SET stage_key = 'execute' WHERE id = ?").run(gateId);
      },
    },
  ])("rejects a stale Article continuation with $failure", ({ corrupt }) => {
    const { database, repository } = createRepositoryFixture();
    const { item, gate, stale, recoveredAt, recovery } = claimStaleArticleContinuation(
      repository,
      database,
      `article-recovery-${crypto.randomUUID()}`,
    );
    corrupt(database, gate.id);

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Recovered Article run has inconsistent input gate state");
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("resumes a stale unversioned Research continuation under its recovery token", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, stale, recoveredAt, recovery } = claimStaleResearchContinuation(
      repository,
      database,
      `research-recovery-${crypto.randomUUID()}`,
    );

    const result = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    );

    expect(result.kind).toBe("resumed");
    if (result.kind !== "resumed") return;
    expect(result.claim.workItem).toMatchObject({ id: item.id, state: "running" });
    expect(result.claim.run).toMatchObject({
      id: stale.run.id,
      attemptNumber: 1,
      attemptToken: recovery.recoveryToken,
      status: "running",
    });
    expect(repository.listRunStages(stale.run.id)).toEqual([]);
    expect(repository.events(item.id).at(-1)).toMatchObject({
      type: "run.resumed",
      data: { attempt: 1, process_recovery: "not_running" },
    });
  });

  it.each([
    {
      failure: "missing persisted response",
      corrupt(database: DatabaseSync, gateId: string) {
        database.prepare("UPDATE human_gates SET response_json = NULL WHERE id = ?").run(gateId);
      },
    },
    {
      failure: "unexpected stage binding",
      corrupt(database: DatabaseSync, gateId: string) {
        database.prepare("UPDATE human_gates SET stage_key = 'execute' WHERE id = ?").run(gateId);
      },
    },
  ])("rejects a stale unversioned Research continuation with $failure", ({ corrupt }) => {
    const { database, repository } = createRepositoryFixture();
    const { item, gate, stale, recoveredAt, recovery } = claimStaleResearchContinuation(
      repository,
      database,
      `research-invalid-recovery-${crypto.randomUUID()}`,
    );
    corrupt(database, gate.id);

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Recovered unversioned run has inconsistent input gate state");
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("rejects recovered human waiting outside the exact general continuation stage", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "resume-invalid-waiting-stage");
    const paused = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );
    if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
    repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimInputContinuation({ leaseMs: 1_000, now: claimedAt })!;
    database.prepare(`
      UPDATE run_stages
      SET status = CASE stage_key
        WHEN 'prepare' THEN 'waiting_for_human'
        WHEN 'execute' THEN 'pending'
        ELSE status
      END
      WHERE run_id = ?
    `).run(stale.run.id);
    database.prepare("UPDATE human_gates SET stage_key = 'prepare' WHERE id = ?")
      .run(paused.gate.id);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(
      repository.listStaleRuns(recoveredAt)[0]!,
      recoveredAt,
    )!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Recovered staged run has inconsistent stage state");
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("rejects recovered human waiting when the responded gate has no response", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "resume-missing-input-response");
    const paused = repository.pauseRunForInput(
      claim.run.id,
      claim.run.attemptToken,
      inputGateRequest,
    );
    if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
    repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimInputContinuation({ leaseMs: 1_000, now: claimedAt })!;
    database.prepare("UPDATE human_gates SET response_json = NULL WHERE id = ?")
      .run(paused.gate.id);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(
      repository.listStaleRuns(recoveredAt)[0]!,
      recoveredAt,
    )!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Recovered staged run has inconsistent input gate state");
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("retries an interrupted staged run when its stage budget remains", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-running-stage" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    const definitionJson = JSON.stringify(GENERAL_WORKFLOW_V1_1);
    database.prepare(`
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES ('general', '1.1.0', ?, ?, ?)
    `).run(
      definitionJson,
      `sha256:${createHash("sha256").update(definitionJson).digest("hex")}`,
      claimedAt.toISOString(),
    );
    database.prepare(`
      UPDATE runs
      SET workflow_version = '1.1.0', selected_mode = NULL, resolved_mode = NULL,
          policy_snapshot_json = NULL, policy_snapshot_hash = NULL,
          yolo = 0, reduced_deliberation = 0
      WHERE id = ?
    `).run(stale.run.id);
    database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(stale.run.id);
    const insertStage = database.prepare(`
      INSERT INTO run_stages (id, run_id, stage_key, kind, position, status)
      VALUES (?, ?, ?, ?, ?, 'pending')
    `);
    GENERAL_WORKFLOW_V1_1.stages.forEach((stage, position) => {
      insertStage.run(`legacy-stage-${position}`, stale.run.id, stage.key, stage.kind, position);
    });
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "running", {}, claimedAt);
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "execute", "running", {}, claimedAt);
    const identity = {
      pid: 4242,
      processGroupId: 4242,
      startedAt: "2026-08-04T12:00:00.100Z",
      ownershipToken: "55555555-5555-4555-8555-555555555555",
    };
    repository.recordProcessIdentity(stale.run.id, stale.run.attemptToken, identity, claimedAt);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(repository.listStaleRuns(recoveredAt)[0]!, recoveredAt)!;

    const result = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "terminated",
      recoveredAt,
      identity,
    );

    expect(result.kind).toBe("resumed");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      processId: undefined,
      processGroupId: undefined,
      processStartedAt: undefined,
      processOwnershipToken: undefined,
    });
    expect(repository.listRunStages(stale.run.id).map(({ status, attemptCount }) => ({ status, attemptCount }))).toEqual([
      { status: "passed", attemptCount: 1 },
      { status: "retrying", attemptCount: 1 },
      { status: "pending", attemptCount: 0 },
    ]);
  });

  it("exhausts an interrupted staged run at its exact stage budget", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "exhaust-running-stage" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "running", {}, claimedAt);
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repository.transitionRunStage(stale.run.id, stale.run.attemptToken, "execute", "running", {}, claimedAt);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;

    const result = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    );

    expect(result.kind).toBe("exhausted");
    if (result.kind !== "exhausted") return;
    expect(result.workItem.state).toBe("failed");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      id: stale.run.id,
      status: "failed",
      attemptToken: recovery.recoveryToken,
    });
    expect(repository.listRunStages(stale.run.id).map(({ stageKey, status }) => ({ stageKey, status }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "failed" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("keeps the pre-recovery attempt fenced after resuming the run", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-token-fence" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(stale.run, recoveredAt, 1_000_000_000_000)!;
    const result = repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    );
    expect(result.kind).toBe("resumed");

    expect(repository.heartbeat(stale.run.id, stale.run.attemptToken, 30_000, recoveredAt)).toBe(false);
    expect(() => repository.transitionRunStage(
      stale.run.id,
      stale.run.attemptToken,
      "prepare",
      "running",
      {},
      recoveredAt,
    )).toThrow(RunAttemptNotActiveError);
    expect(() => repository.finishRun(stale.run.id, stale.run.attemptToken, {
      state: "failed",
    })).toThrow(RunAttemptNotActiveError);
  });

  it("rejects staged resume when process recovery is not verified", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-unverified" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "unverified",
      recoveredAt,
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listRuns(item.id)[0]?.status).toBe("claimed");
  });

  it("rejects staged resume for mismatched process identity", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-identity-mismatch" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    const identity = {
      pid: 4242,
      processGroupId: 4242,
      startedAt: "2026-08-04T12:00:00.100Z",
      ownershipToken: "55555555-5555-4555-8555-555555555555",
    };
    repository.recordProcessIdentity(stale.run.id, stale.run.attemptToken, identity, claimedAt);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(repository.listStaleRuns(recoveredAt)[0]!, recoveredAt)!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "terminated",
      recoveredAt,
      { ...identity, ownershipToken: "66666666-6666-4666-8666-666666666666" },
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      processId: identity.pid,
      processOwnershipToken: identity.ownershipToken,
    });
  });

  it("rejects staged resume while cancellation owns the run", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-cancelling" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    expect(repository.requestCancellation(item.id)).toBe(true);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(repository.listStaleRuns(recoveredAt)[0]!, recoveredAt)!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow(RunAttemptNotActiveError);
    expect(repository.listRuns(item.id)[0]?.status).toBe("cancelling");
  });

  it("rejects staged resume for an unknown workflow version", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-unknown-version" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    database.prepare("UPDATE runs SET workflow_version = '9.9.9' WHERE id = ?").run(stale.run.id);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(repository.listStaleRuns(recoveredAt)[0]!, recoveredAt)!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Unknown workflow definition: general@9.9.9");
    expect(repository.listRuns(item.id)[0]?.status).toBe("claimed");
  });

  it("rejects staged resume when persisted stage identity differs from the workflow", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "resume-stage-mismatch" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    database.prepare(`
      UPDATE run_stages SET stage_key = 'unexpected'
      WHERE run_id = ? AND stage_key = 'execute'
    `).run(stale.run.id);
    const recoveredAt = new Date("2026-08-04T12:00:02.000Z");
    const recovery = repository.claimStaleRun(stale.run, recoveredAt)!;

    expect(() => repository.resumeRecoveredStagedRun(
      stale.run.id,
      recovery.recoveryToken,
      "not_running",
      recoveredAt,
    )).toThrow("Persisted stages do not match workflow definition: general@2.0.0");
    expect(repository.listRuns(item.id)[0]?.status).toBe("claimed");
  });

  it("does not claim a stale snapshot after a queued heartbeat renews on a second connection", async () => {
    const { database, databasePath, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "queued-heartbeat-recovery" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date(Date.now() - 100);
    const staleClaim = repository.claimNext({ engine: "codex", leaseMs: 50, now: claimedAt })!;
    const recoveryStartedAt = new Date();
    const stale = repository.listStaleRuns(recoveryStartedAt)[0]!;
    const databaseModule = new URL("../src/db/database.ts", import.meta.url).href;
    const repositoryModule = new URL("../src/db/repository.ts", import.meta.url).href;
    const heartbeatSource = `
      const { openDatabase } = await import(${JSON.stringify(databaseModule)});
      const { AgentRepository } = await import(${JSON.stringify(repositoryModule)});
      const database = openDatabase(${JSON.stringify(databasePath)});
      const repository = new AgentRepository(database);
      process.stdout.write("ready\\n");
      process.stdin.once("data", () => {
        process.stdout.write("queued\\n");
        const startedAt = Date.now();
        const renewed = repository.heartbeat(
          ${JSON.stringify(staleClaim.run.id)},
          ${JSON.stringify(staleClaim.run.attemptToken)},
          60_000,
          new Date(${JSON.stringify(new Date(claimedAt.getTime() + 25).toISOString())}),
        );
        process.stdout.write(JSON.stringify({ renewed, waitedMs: Date.now() - startedAt }) + "\\n");
        database.close();
      });
    `;
    const heartbeat = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", heartbeatSource],
      { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
    );
    cleanups.push(() => {
      if (heartbeat.exitCode === null) heartbeat.kill("SIGKILL");
    });
    const heartbeatExit = new Promise<void>((resolve, reject) => {
      heartbeat.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`heartbeat exited ${code}`)));
    });
    const output = createInterface({ input: heartbeat.stdout })[Symbol.asyncIterator]();
    expect((await output.next()).value).toBe("ready");

    database.exec("BEGIN IMMEDIATE");
    heartbeat.stdin.end("go\n");
    expect((await output.next()).value).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 100));
    database.exec("COMMIT");

    const heartbeatResult = JSON.parse(String((await output.next()).value));
    expect(heartbeatResult).toMatchObject({
      renewed: true,
      waitedMs: expect.any(Number),
    });
    expect(heartbeatResult.waitedMs).toBeGreaterThanOrEqual(75);
    await heartbeatExit;
    const recoveryClaim = repository.claimStaleRun(stale, recoveryStartedAt);
    let processSignalled = false;
    if (recoveryClaim !== undefined) processSignalled = true;

    expect(recoveryClaim).toBeUndefined();
    expect(processSignalled).toBe(false);
  });

  it("settles a pending general workflow when fenced recovery preserves cancellation", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...generalEnvelope, source_event_id: "cancelled-recovery-claim" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt });
    expect(repository.requestCancellation(item.id)).toBe(true);
    const recoveryStartedAt = new Date("2026-08-04T12:00:02.000Z");
    const stale = repository.listStaleRuns(recoveryStartedAt)[0]!;

    const recoveryClaim = repository.claimStaleRun(stale, recoveryStartedAt, 1_000)!;
    const recovered = repository.recoverStaleRun(
      stale.id,
      recoveryClaim.recoveryToken,
      "not_running",
      recoveryStartedAt,
    );

    expect(recovered.state).toBe("cancelled");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      status: "cancelled",
      attemptToken: recoveryClaim.recoveryToken,
    });
    expect(repository.listRunStages(stale.id).map(({ stageKey, status }) => ({ stageKey, status }))).toEqual([
      { stageKey: "prepare", status: "cancelled" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "skipped" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("preserves cancellation when an expired recovery claim is taken over", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "cancelled-recovery-takeover" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt });
    expect(repository.requestCancellation(item.id)).toBe(true);
    const firstRecoveryAt = new Date("2026-08-04T12:00:02.000Z");
    repository.claimStaleRun(
      repository.listStaleRuns(firstRecoveryAt)[0]!,
      firstRecoveryAt,
      1_000,
    );
    const takeoverAt = new Date("2026-08-04T12:00:03.001Z");
    const takeover = repository.claimStaleRun(
      repository.listStaleRuns(takeoverAt)[0]!,
      takeoverAt,
      1_000,
    )!;

    expect(takeover.run.status).toBe("cancelling");
    expect(repository.recoverStaleRun(
      takeover.run.id,
      takeover.recoveryToken,
      "not_running",
      new Date("2026-08-04T12:00:03.002Z"),
    ).state).toBe("cancelled");
    expect(repository.listRuns(item.id)[0]).toMatchObject({
      status: "cancelled",
      attemptToken: takeover.recoveryToken,
    });
  });

  it("rejects process identity recorded after expiry and revalidates a no-process recovery snapshot", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "late-process-owner" });
    repository.transition(item.id, "ready");
    const claimedAt = new Date("2026-08-04T12:00:00.000Z");
    const stale = repository.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt })!;
    const recoveryStartedAt = new Date("2026-08-04T12:00:02.000Z");
    const lateIdentity = {
      pid: 4242,
      processGroupId: 4242,
      startedAt: "2026-08-04T12:00:01.500Z",
      ownershipToken: "55555555-5555-4555-8555-555555555555",
    };

    const staleSnapshot = repository.listStaleRuns(recoveryStartedAt)[0]!;
    expect(staleSnapshot).toMatchObject({
      id: stale.run.id,
      processId: undefined,
    });
    expect(() => repository.recordProcessIdentity(
      stale.run.id,
      stale.run.attemptToken,
      lateIdentity,
      recoveryStartedAt,
    )).toThrow("Run attempt is no longer active");

    database.prepare(`
      UPDATE runs
      SET process_id = ?, process_group_id = ?, process_started_at = ?, process_ownership_token = ?
      WHERE id = ?
    `).run(
      lateIdentity.pid,
      lateIdentity.processGroupId,
      lateIdentity.startedAt,
      lateIdentity.ownershipToken,
      stale.run.id,
    );
    expect(repository.claimStaleRun(staleSnapshot, recoveryStartedAt)).toBeUndefined();
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
  });

  it("atomically finishes a transient attempt and requeues its work item", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    const requeued = repo.finishRunAndRequeue(claim.run.id, claim.run.attemptToken, {
      state: "failed",
      output: "temporary failure",
      errorSummary: "Authorization: Bearer direct-secret",
      exitCode: 1,
    });

    expect(requeued.state).toBe("ready");
    expect(repo.events(item.id).map((event) => event.type)).toEqual([
      "work.ingested",
      "work.transitioned",
      "run.claimed",
      "run.finished",
      "run.requeued",
    ]);
    expect(repo.events(item.id).find((event) => event.type === "run.finished")?.data).toMatchObject({
      error_summary: "Authorization: [REDACTED]",
    });
    expect(repo.claimNext({ engine: "claude" })?.run.attemptNumber).toBe(2);
  });

  it("persists cancellation intent and lets it win a simultaneous successful finish", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "cancel-race" });
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    expect(repo.requestCancellation(item.id)).toBe(true);
    const finished = repo.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "completion that raced cancellation",
      review: {
        action: "agent.output",
        payloadHash: "sha256:4237a51da84908b974b8ce717705320397595f697ce7e4cd9f5ffbf12b23db19",
        payload: { output: "completion that raced cancellation" },
      },
    });

    expect(finished.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]).toMatchObject({ status: "cancelled" });
    expect(repo.listReviews(item.id)).toEqual([]);
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.cancellation_requested");
  });

  it("renews the lease during bounded cancellation without clearing cancellation intent", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "cancel-heartbeat" });
    repo.transition(item.id, "ready");
    const claimedAt = new Date();
    const claim = repo.claimNext({ engine: "codex", leaseMs: 1_000, now: claimedAt })!;

    expect(repo.requestCancellation(item.id)).toBe(true);
    const heartbeatAt = new Date(claimedAt.getTime() + 500);
    expect(repo.heartbeat(claim.run.id, claim.run.attemptToken, 2_000, heartbeatAt)).toBe(true);
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      status: "cancelling",
      leaseExpiresAt: new Date(heartbeatAt.getTime() + 2_000).toISOString(),
    });

    expect(repo.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "cancelled",
      output: "",
    }).state).toBe("cancelled");
    expect(repo.events(item.id).map((event) => event.type)).toEqual(expect.arrayContaining([
      "run.cancellation_requested",
      "run.heartbeat",
      "run.finished",
    ]));
  });

  it("persists process-group ownership evidence for the active attempt", () => {
    const repo = createRepository();
    const item = repo.ingest({ ...slackEnvelope, source_event_id: "process-identity" });
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;

    const probeIdentity = {
      pid: 8123,
      processGroupId: 8123,
      startedAt: "2026-08-05T04:00:00.000Z",
      ownershipToken: "11111111-1111-4111-8111-111111111111",
    };
    repo.recordProcessIdentity(claim.run.id, claim.run.attemptToken, probeIdentity);
    repo.clearProcessIdentity(claim.run.id, claim.run.attemptToken, probeIdentity);
    repo.recordProcessIdentity(claim.run.id, claim.run.attemptToken, {
      pid: 8124,
      processGroupId: 8124,
      startedAt: "2026-08-05T04:00:01.000Z",
      ownershipToken: "22222222-2222-4222-8222-222222222222",
    });

    expect(repo.listRuns(item.id)[0]).toMatchObject({
      processId: 8124,
      processGroupId: 8124,
      processStartedAt: "2026-08-05T04:00:01.000Z",
      processOwnershipToken: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("creates and resolves payload-bound reviews", () => {
    const repo = createRepository();
    const item = repo.ingest(slackEnvelope);
    repo.transition(item.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;
    repo.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "Launch",
    });
    const review = repo.createReview(item.id, {
      runId: claim.run.id,
      action: "agent.output",
      payloadHash: "sha256:56df64fc6c603bfb87f60f3803e33a81916feda7942eb38812c4ced731e750f7",
      payload: { project: "SHARED", summary: "Launch" },
    });

    expect(repo.listReviews(item.id)).toEqual([review]);
    expect(review.binding).toMatchObject({
      workItemId: item.id,
      runId: claim.run.id,
      payloadHash: review.payloadHash,
    });
    expect(review.bindingHash).toMatch(/^sha256:/);
    expect(() => repo.resolveReview(
      review.id,
      "approved",
      review.payloadHash,
      "will",
      undefined,
      { ...review.binding!, runId: "another-run" },
    )).toThrow(/binding/i);
    const approved = repo.resolveReview(
      review.id,
      "approved",
      review.payloadHash,
      "will",
      undefined,
      review.binding!,
    );
    expect(approved.status).toBe("approved");
    expect(approved.decidedBy).toBe("will");
    expect(() => repo.resolveReview(review.id, "rejected", review.payloadHash, "will")).toThrow(
      "Review is no longer pending",
    );
  });

  it("binds input-gate responses to the originating run, stage, policy, and invocation profile", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "bound-input-gate");
    const invocation = repository.startAgentInvocation(
      claim.run.id,
      claim.run.attemptToken,
      invocationInput(item.id),
    );
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, inputGateRequest);
    if (paused.kind !== "waiting") throw new Error("Expected input gate");
    expect(paused.gate.binding).toMatchObject({
      workItemId: item.id,
      runId: claim.run.id,
      stageKey: "execute",
      requestHash: paused.gate.requestHash,
      workflowId: claim.run.workflowId,
      workflowVersion: claim.run.workflowVersion,
      policySnapshotHash: claim.run.policySnapshotHash,
      invocationProfileHash: invocation.profileHash,
    });
    expect(() => database.prepare("UPDATE human_gates SET binding_json = ? WHERE id = ?").run(
      JSON.stringify({ ...paused.gate.binding, runId: "another-run" }),
      paused.gate.id,
    )).toThrow(/immutable/i);
    expect(() => repository.respondToInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "answer",
      "user",
      { ...paused.gate.binding!, runId: "another-run" },
    )).toThrow(/binding/i);
    expect(repository.respondToInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "answer",
      "user",
      paused.gate.binding!,
    ).status).toBe("responded");
  });

  it("requires the exact binding when consuming a remotely bound input gate", () => {
    const repository = createRepository();
    const { item, claim } = claimExecutingGeneralRun(repository, "remote-bound-input-gate");
    repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: resolvedRemoteProfile("executor", ["execution"]),
    });
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, inputGateRequest);
    if (paused.kind !== "waiting") throw new Error("Expected input gate");

    expect(() => repository.respondToInputGate(
      paused.gate.id, paused.gate.requestHash, "answer", "user",
    )).toThrow(/remote.*binding|binding.*required/i);
    expect(() => repository.respondToInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "answer",
      "user",
      { ...paused.gate.binding!, invocationProfileHash: "0".repeat(64) },
    )).toThrow(/binding/i);
    expect(repository.respondToInputGate(
      paused.gate.id, paused.gate.requestHash, "answer", "user", paused.gate.binding!,
    ).status).toBe("responded");
    expect(repository.listActiveNotifications().filter(({ kind }) => kind === "input_requested")).toEqual([]);
  });

  it("requires the exact binding for remote plan approval and revision", () => {
    for (const decision of ["approve", "revise"] as const) {
      const repository = createRepository();
      const { item, claim } = claimPlanningRun(repository, `remote-plan-${decision}`);
      const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
        workItemId: item.id,
        stageKey: "plan",
        role: "planner",
        resolvedProfile: resolvedRemoteProfile("planner", ["planning"]),
      });
      repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
        status: "completed",
        result: { status: "completed", output: "# Plan", artifacts: [] },
      });
      const recorded = recordPlanArtifact(repository, claim.run.id, claim.run.attemptToken, 1);
      const review = repository.pauseRunForPlanReview(
        claim.run.id,
        claim.run.attemptToken,
        { artifactId: recorded.artifact.id, artifactHash: recorded.artifactHash },
      ).review;

      if (decision === "approve") {
        expect(() => repository.approvePlanReview(review.id, review.payloadHash, "user"))
          .toThrow(/remote.*binding|binding.*required/i);
        expect(() => repository.approvePlanReview(
          review.id,
          review.payloadHash,
          "user",
          { ...review.binding!, runId: "wrong-run" },
        )).toThrow(/binding/i);
        expect(repository.approvePlanReview(
          review.id, review.payloadHash, "user", review.binding!,
        ).status).toBe("approved");
      } else {
        expect(() => repository.requestPlanRevision(
          review.id, review.payloadHash, "Revise", "user",
        )).toThrow(/remote.*binding|binding.*required/i);
        expect(() => repository.requestPlanRevision(
          review.id,
          review.payloadHash,
          "Revise",
          "user",
          { ...review.binding!, runId: "wrong-run" },
        )).toThrow(/binding/i);
        expect(repository.requestPlanRevision(
          review.id, review.payloadHash, "Revise", "user", review.binding!,
        ).status).toBe("rejected");
      }
      expect(repository.listActiveNotifications().filter(({ kind }) => kind === "approval_requested")).toEqual([]);
    }
  });

  it("requires the exact binding for remote output and protected-action decisions", () => {
    for (const action of ["agent.output", "jira.create_issue"] as const) {
      const repository = createRepository();
      const { item, claim } = claimExecutingGeneralRun(repository, `remote-review-${action}`);
      const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
        workItemId: item.id,
        stageKey: "execute",
        role: "executor",
        resolvedProfile: resolvedRemoteProfile("executor", ["execution"]),
      });
      repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
        status: "completed",
        result: { status: "completed", output: "draft", artifacts: [] },
      });
      const payload = { output: "draft" };
      repository.finishRun(claim.run.id, claim.run.attemptToken, {
        state: "needs_review",
        output: "draft",
        review: {
          action,
          payload,
          payloadHash: repository.reviewPayloadHash(payload),
        },
      });
      const review = repository.listReviews(item.id)[0]!;

      expect(() => repository.approveReview(review.id, review.payloadHash, "user"))
        .toThrow(/remote.*binding|binding.*required/i);
      expect(() => repository.rejectReview(review.id, review.payloadHash, "user"))
        .toThrow(/remote.*binding|binding.*required/i);
      expect(repository.rejectReview(
        review.id, review.payloadHash, "user", undefined, review.binding!,
      ).status).toBe("rejected");
      expect(repository.listActiveNotifications().filter(({ kind }) => kind === "approval_requested")).toEqual([]);
    }
  });

  it("repairs a populated pre-Phase-7 protected-action review binding during upgrade", () => {
    const { database, repository } = createRepositoryFixture();
    const { item, claim } = claimExecutingGeneralRun(repository, "legacy-protected-review-binding");
    const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: resolvedRemoteProfile("executor", ["execution"]),
    });
    repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: "draft", artifacts: [] },
    });
    const payload = { repository: "AgentOS", branch: "main" };
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "draft",
      review: {
        action: "github.push",
        payload,
        payloadHash: repository.reviewPayloadHash(payload),
      },
    });
    const review = repository.listReviews(item.id)[0]!;
    const legacyBinding = JSON.stringify({ ...review.binding!, stageKey: "execute" });
    const legacyBindingHash = `sha256:${createHash("sha256").update(legacyBinding).digest("hex")}`;
    database.exec(`
      DROP INDEX notification_outbox_claim_token;
      ALTER TABLE notification_outbox DROP COLUMN claim_token;
      DROP TRIGGER remote_jobs_terminal_result_immutable;
      CREATE TRIGGER remote_jobs_terminal_result_immutable
      BEFORE UPDATE OF status, provider_job_id, observation_cursor,
        result_json, result_hash, terminal_at ON remote_jobs
      WHEN OLD.status IN ('completed','failed','cancelled') OR OLD.terminal_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'remote terminal state and provenance are immutable');
      END;
      DROP TRIGGER reviews_binding_immutable;
    `);
    database.prepare("UPDATE reviews SET binding_json = ?, binding_hash = ? WHERE id = ?")
      .run(legacyBinding, legacyBindingHash, review.id);
    database.prepare("DELETE FROM schema_migrations WHERE version = 15").run();

    migrate(database);

    const upgraded = repository.getReview(review.id)!;
    expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 15").get()).toEqual({ version: 15 });
    expect(upgraded.binding?.stageKey).toBeNull();
    expect(repository.rejectReview(
      upgraded.id,
      upgraded.payloadHash,
      "tester",
      undefined,
      upgraded.binding,
    )).toMatchObject({ status: "rejected" });
  });

  it("redacts intake, review, decision, and event data at the database boundary", () => {
    const { database, repository } = createSensitiveRepositoryFixture();
    const item = repository.ingest({
      ...slackEnvelope,
      source_event_id: "sensitive-boundaries",
      payload: {
        channel: "installation-secret",
        text: "installation-secret",
      },
      metadata: { cookie: "metadata-cookie" },
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "draft",
      review: {
        action: "agent.output",
        payloadHash: "sha256:93cc72719faa7f68092c72edbe1a2469e766b183cc5f882983132d020266dec3",
        payload: {
          token: "review-token",
          nested: { authorization: "installation-secret" },
        },
      },
    });
    const review = repository.listReviews(item.id)[0]!;
    repository.approveReview(review.id, review.payloadHash, "installation-secret");

    expect(repository.getWorkItem(item.id)?.payload).toEqual({
      channel: "[REDACTED]",
      text: "[REDACTED]",
    });
    expect(repository.getWorkItem(item.id)?.metadata).toEqual({ cookie: "[REDACTED]" });
    expect(repository.getReview(review.id)?.payload).toEqual({
      token: "[REDACTED]",
      nested: { authorization: "[REDACTED]" },
    });
    const persisted = JSON.stringify({
      work: database.prepare("SELECT payload_json, metadata_json FROM work_items").all(),
      reviews: database.prepare("SELECT payload_json, decided_by FROM reviews").all(),
      events: database.prepare("SELECT data_json FROM events").all(),
    });
    expect(persisted).not.toContain("intake-token");
    expect(persisted).not.toContain("metadata-cookie");
    expect(persisted).not.toContain("review-token");
    expect(persisted).not.toContain("installation-secret");
  });

  it("rejects exact secrets in identity and control fields before database writes", () => {
    const { database, repository } = createSensitiveRepositoryFixture();

    expect(() => repository.ingest({
      ...slackEnvelope,
      source_event_id: "installation-secret",
    })).toThrow("source_event_id contains sensitive data");
    expect(() => repository.ingest({
      ...slackEnvelope,
      source_event_id: "sensitive-engine",
      requested_engine: "installation-secret",
    })).toThrow("requested_engine contains sensitive data");

    const item = repository.ingest({ ...slackEnvelope, source_event_id: "safe-control-fields" });
    repository.transition(item.id, "ready");
    expect(() => repository.claimNext({ engine: "installation-secret" })).toThrow(
      "engine contains sensitive data",
    );
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, { state: "needs_review" });
    expect(() => repository.createReview(item.id, {
      action: "installation-secret",
      payload: {},
      payloadHash: repository.reviewPayloadHash({}),
    })).toThrow("review action contains sensitive data");

    const persisted = JSON.stringify({
      work: database.prepare("SELECT * FROM work_items").all(),
      runs: database.prepare("SELECT * FROM runs").all(),
      reviews: database.prepare("SELECT * FROM reviews").all(),
      events: database.prepare("SELECT * FROM events").all(),
    });
    expect(persisted).not.toContain("installation-secret");
  });

  it("atomically verifies a review payload hash and advances the work lifecycle", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "review-lifecycle" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "Launch update drafted",
      review: {
        action: "agent.output",
        payloadHash: "sha256:6d9981321f0a7aa13ac84f2bf8fc5652d7ee7c37f06f6c6aa0cfa446fd166d1f",
        payload: { output: "Launch update drafted", exit_code: 0 },
      },
    });
    const review = repository.listReviews(item.id)[0]!;

    expect(() => repository.transition(item.id, "completed")).toThrow(
      "Pending review must be resolved through a review decision",
    );
    expect(() => repository.approveReview(review.id, "sha256:wrong", "will")).toThrow(
      "Review payload hash mismatch",
    );
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.getReview(review.id)?.status).toBe("pending");

    database.prepare("UPDATE reviews SET payload_json = ? WHERE id = ?").run(
      JSON.stringify({ output: "tampered", exit_code: 0 }),
      review.id,
    );
    expect(() => repository.approveReview(review.id, review.payloadHash, "will")).toThrow(
      "Review payload hash mismatch",
    );
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.getReview(review.id)?.status).toBe("pending");

    database.prepare("UPDATE reviews SET payload_json = ? WHERE id = ?").run(
      JSON.stringify({ output: "Launch update drafted", exit_code: 0 }),
      review.id,
    );
    const approved = repository.approveReview(review.id, review.payloadHash, "will");
    expect(approved.status).toBe("approved");
    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(repository.events(item.id).slice(-2).map((event) => event.type)).toEqual([
      "review.approved",
      "work.transitioned",
    ]);
  });

  it("refuses to approve an external action without a trusted dispatcher", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "missing-dispatcher" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, { state: "needs_review" });
    const payload = { project: "SHARED", summary: "Do not dispatch" };
    const review = repository.createReview(item.id, {
      runId: claim.run.id,
      action: "jira.create_issue",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });

    expect(() => repository.approveReview(review.id, review.payloadHash, "will")).toThrow(
      "No trusted dispatcher for review action: jira.create_issue",
    );
    expect(repository.getReview(review.id)?.status).toBe("pending");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
  });

  it("atomically rejects a review and blocks the work item", () => {
    const repository = createRepository();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "review-rejection" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      review: {
        action: "agent.output",
        payloadHash: "sha256:6d9981321f0a7aa13ac84f2bf8fc5652d7ee7c37f06f6c6aa0cfa446fd166d1f",
        payload: { output: "Launch update drafted", exit_code: 0 },
      },
    });
    const review = repository.listReviews(item.id)[0]!;

    const rejected = repository.rejectReview(review.id, review.payloadHash, "will", "revise");

    expect(rejected.status).toBe("rejected");
    expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
  });

  it("rejects a review whose run belongs to another work item", () => {
    const repo = createRepository();
    const first = repo.ingest(slackEnvelope);
    repo.transition(first.id, "ready");
    const claim = repo.claimNext({ engine: "codex" })!;
    const second = repo.ingest({
      ...slackEnvelope,
      source_event_id: "1712345.000200",
      title: "Review the launch update",
    });

    expect(() =>
      repo.createReview(second.id, {
        runId: claim.run.id,
        action: "jira.create_issue",
        payloadHash: "sha256:6c0fff92004be7923c6e50d587c779bc58c0bbee856ca0179a5e9a1045f73c90",
        payload: { project: "SHARED", summary: "Review launch" },
      }),
    ).toThrow("Run does not belong to work item");
    expect(repo.listReviews(second.id)).toEqual([]);
  });

  it("persists idempotent coding workspaces and makes terminal provenance immutable", () => {
    const { database, repository } = createRepositoryFixture();
    const item = repository.ingest({ ...slackEnvelope, source_event_id: "coding-workspace-record" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "cursor_local" })!;
    const now = new Date().toISOString();
    repository.registerRepository({
      id: "agentos-test",
      canonicalPath: "/tmp/agentos-test",
      repositoryIdentity: `sha256:${"1".repeat(64)}`,
      allowedBaseBranches: ["main"],
      targetBranch: "main",
      testCommands: [["npm", "test"]],
      createdAt: now,
      updatedAt: now,
    });
    const record = {
      runId: claim.run.id,
      workItemId: item.id,
      repositoryId: "agentos-test",
      repositoryIdentity: `sha256:${"1".repeat(64)}`,
      baseRef: "main",
      baseCommit: "2".repeat(40),
      targetBranch: "main",
      branchName: `agentos/${claim.run.id}`,
      worktreePath: "/tmp/agentos-test-worktree",
      status: "prepared" as const,
      createdAt: now,
      updatedAt: now,
    };

    expect(repository.createCodingWorkspace(record)).toEqual(record);
    expect(repository.createCodingWorkspace(record)).toEqual(record);
    const abandoned = repository.settleCodingWorkspace(claim.run.id, { status: "abandoned" });
    expect(abandoned.status).toBe("abandoned");
    expect(() => database.prepare(
      "UPDATE coding_workspaces SET result_commit = ? WHERE run_id = ?",
    ).run("3".repeat(40), claim.run.id)).toThrow("terminal coding workspace provenance is immutable");
  });
});
