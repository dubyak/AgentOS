import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseIntakeEnvelope, workItemSchema } from "../src/core/schema.js";
import { openDatabase } from "../src/db/database.js";

const validSlack = {
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Draft the launch update",
  workflow: "slack_task",
  payload: { channel: "C123", text: "Draft the launch update" },
};

describe("parseIntakeEnvelope", () => {
  it("parses a valid Slack envelope", () => {
    expect(parseIntakeEnvelope(validSlack).source_event_id).toBe("1712345.000100");
  });

  it("rejects an empty source event identifier", () => {
    expect(() => parseIntakeEnvelope({ ...validSlack, source_event_id: "" })).toThrow();
  });

  it.each([
    "workflow_default",
    "direct",
    "plan",
    "deliberate",
    "agent_selected",
    "plan_only",
  ] as const)("accepts the %s workflow mode", (mode) => {
    expect(parseIntakeEnvelope({ ...validSlack, mode, yolo: false })).toMatchObject({ mode, yolo: false });
  });

  it("rejects unknown modes and plan-only YOLO intake", () => {
    expect(() => parseIntakeEnvelope({ ...validSlack, mode: "unknown" })).toThrow();
    expect(() => parseIntakeEnvelope({ ...validSlack, mode: "plan_only", yolo: true })).toThrow(
      "plan_only mode cannot be used with YOLO",
    );
  });
});

describe("workItemSchema", () => {
  it("accepts a work item waiting for human input", () => {
    expect(workItemSchema.parse({
      ...validSlack,
      id: "work-1",
      state: "needs_input",
      created_at: "2026-08-09T12:00:00.000Z",
      updated_at: "2026-08-09T12:00:00.000Z",
    }).state).toBe("needs_input");
  });
});

describe("agent invocation schema", () => {
  it("stores immutable provenance and constrained lifecycle fields", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-invocation-schema-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    try {
      expect(database.prepare("PRAGMA table_info(agent_invocations)").all().map((row) => row.name)).toEqual([
        "id",
        "work_item_id",
        "run_id",
        "stage_key",
        "role",
        "sequence",
        "profile_id",
        "profile_version",
        "profile_hash",
        "adapter",
        "provider_family",
        "model_id",
        "execution_location",
        "status",
        "started_at",
        "ended_at",
        "result_status",
        "error_summary",
        "result_json",
        "profile_json",
      ]);
      const sql = String(database.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'agent_invocations'",
      ).get()?.sql);
      expect(sql).toContain("UNIQUE(run_id, stage_key, sequence)");
      expect(sql).toContain("'completed','needs_input','failed','cancelled','timed_out','unsupported'");
      expect(database.prepare("PRAGMA foreign_key_list(agent_invocations)").all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ table: "runs", from: "run_id", to: "id", on_delete: "CASCADE" }),
          expect.objectContaining({ table: "work_items", from: "work_item_id", to: "id", on_delete: "CASCADE" }),
        ]),
      );
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("remote persistence schema", () => {
  it("creates durable remote, observation, notification, and immutable binding storage", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-remote-schema-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    try {
      expect(database.prepare("PRAGMA table_info(remote_jobs)").all().map((row) => row.name)).toEqual(
        expect.arrayContaining(["invocation_id", "provider_job_id", "request_json", "request_hash", "observation_cursor", "result_hash", "retry_count", "next_attempt_at", "lease_expires_at", "heartbeat_at"]),
      );
      expect(database.prepare("PRAGMA foreign_key_list(remote_job_observations)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "remote_jobs", from: "remote_job_id", to: "id", on_delete: "CASCADE" }),
      ]));
      expect(database.prepare("PRAGMA table_info(notification_outbox)").all().map((row) => row.name)).toEqual(
        expect.arrayContaining(["dedupe_key", "payload_json", "payload_hash", "attempt_count", "next_attempt_at", "settled_at"]),
      );
      expect(database.prepare("PRAGMA foreign_key_list(notification_outbox)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "work_items", from: "work_item_id", on_delete: "SET NULL" }),
        expect.objectContaining({ table: "runs", from: "run_id", on_delete: "SET NULL" }),
        expect.objectContaining({ table: "remote_jobs", from: "remote_job_id", on_delete: "SET NULL" }),
      ]));
      expect(database.prepare("PRAGMA table_info(human_gates)").all().map((row) => row.name)).toEqual(
        expect.arrayContaining(["binding_json", "binding_hash"]),
      );
      expect(database.prepare("PRAGMA table_info(reviews)").all().map((row) => row.name)).toEqual(
        expect.arrayContaining(["binding_json", "binding_hash"]),
      );
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("repository catalog schema", () => {
  it("creates local-only repository storage with valid JSON guards and immutable identity", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-repository-catalog-schema-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    try {
      const columns = database.prepare("PRAGMA table_info(repository_catalog)").all().map((row) => row.name);
      expect(columns).toEqual([
        "id",
        "canonical_path",
        "repository_identity",
        "allowed_base_branches_json",
        "target_branch",
        "test_commands_json",
        "created_at",
        "updated_at",
      ]);
      const sql = String(database.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'repository_catalog'",
      ).get()?.sql);
      expect(sql).toContain("UNIQUE");
      expect(sql).toContain("json_valid(allowed_base_branches_json)");
      expect(sql).toContain("json_valid(test_commands_json)");
      expect(sql).not.toContain("remote");
      expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 16").get()).toEqual({ version: 16 });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("coding workspace schema", () => {
  it("creates durable workspace storage with catalog, work, run, and path constraints", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-coding-workspace-schema-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    try {
      expect(database.prepare("PRAGMA table_info(coding_workspaces)").all().map((row) => row.name)).toEqual([
        "run_id",
        "work_item_id",
        "repository_id",
        "repository_identity",
        "base_ref",
        "base_commit",
        "target_branch",
        "branch_name",
        "worktree_path",
        "status",
        "result_commit",
        "diff_sha256",
        "test_evidence_sha256",
        "created_at",
        "updated_at",
      ]);
      expect(database.prepare("PRAGMA foreign_key_list(coding_workspaces)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "work_items", from: "work_item_id", on_delete: "CASCADE" }),
        expect.objectContaining({ table: "runs", from: "run_id", on_delete: "CASCADE" }),
        expect.objectContaining({ table: "repository_catalog", from: "repository_id" }),
      ]));
      expect(String(database.prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'coding_workspaces'",
      ).get()?.sql)).toContain("worktree_path TEXT NOT NULL UNIQUE");
      expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 17").get()).toEqual({ version: 17 });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("protected Git mutation claim schema", () => {
  it("stores a durable claim and explicit mutation-start recovery boundary", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-git-apply-claim-schema-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    try {
      expect(database.prepare("PRAGMA table_info(reviews)").all().map((row) => row.name)).toEqual(
        expect.arrayContaining(["mutation_claim_token", "mutation_claimed_at", "mutation_started_at"]),
      );
      expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 18").get())
        .toEqual({ version: 18 });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
