import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import {
  AgentRepository,
  type AgentInvocationRecord,
  type ClaimedRun,
} from "../src/db/repository.js";
import type { ResolvedAgentProfile } from "../src/runner/profile-registry.js";
import { executeGeneralStages } from "../src/runner/stage-executor.js";
import { GENERAL_WORKFLOW_V1_1 } from "../src/workflows/definition.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createClaim(
  sensitiveValues: readonly string[] = [],
  workflow: "general" | "coding" = "general",
  mode: "direct" | "plan" | "deliberate" = "direct",
  yolo = false,
): {
  repository: AgentRepository;
  claim: ClaimedRun;
  database: ReturnType<typeof openDatabase>;
  directory: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "agentos-stage-executor-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database, { sensitiveValues });
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Draft an update",
    workflow,
    mode,
    yolo,
    payload: workflow === "coding"
      ? {
          instructions: "Draft an update",
          repository_id: "agentos-service",
          base_ref: "main",
          repository: "agentos/service",
          relevant_specs: ["docs/workflows.md"],
        }
      : { prompt: "Draft an update" },
    requested_engine: "fake",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" });
  if (!claim) throw new Error("Expected a claimed run");
  return { repository, claim, database, directory };
}

function pauseAndClaimContinuation(repository: AgentRepository, claim: ClaimedRun) {
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
    questions: [{ id: "project", prompt: "Which harness?" }],
    reason: "The target changes the comparison.",
    suggestedAssumptions: [],
  });
  if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
  repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
  const continued = repository.claimInputContinuation();
  if (!continued) throw new Error("Expected a continuation claim");
  return { continued, gate: paused.gate };
}

function useLegacyGeneralStages(
  database: ReturnType<typeof openDatabase>,
  runId: string,
): void {
  const definitionJson = JSON.stringify(GENERAL_WORKFLOW_V1_1);
  const definitionHash = `sha256:${createHash("sha256").update(definitionJson).digest("hex")}`;
  database.prepare(`
    INSERT INTO workflow_versions (
      workflow_id, version, definition_json, definition_hash, created_at
    ) VALUES ('general', '1.1.0', ?, ?, ?)
    ON CONFLICT(workflow_id, version) DO UPDATE SET
      definition_json = excluded.definition_json,
      definition_hash = excluded.definition_hash
  `).run(definitionJson, definitionHash, new Date().toISOString());
  database.prepare(`
    UPDATE runs
    SET workflow_version = '1.1.0', selected_mode = NULL, resolved_mode = NULL,
        policy_snapshot_json = NULL, policy_snapshot_hash = NULL,
        yolo = 0, reduced_deliberation = 0
    WHERE id = ?
  `).run(runId);
  database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(runId);
  const insertStage = database.prepare(`
    INSERT INTO run_stages (id, run_id, stage_key, kind, position, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `);
  GENERAL_WORKFLOW_V1_1.stages.forEach((stage, position) => {
    insertStage.run(crypto.randomUUID(), runId, stage.key, stage.kind, position);
  });
}

describe("executeGeneralStages", () => {
  it("starts the executor invocation after the execute stage becomes active", async () => {
    const { repository, claim } = createClaim();
    const profile = { profile: { id: "executor" }, profileHash: "hash" } as ResolvedAgentProfile;
    const invocation = { id: "invocation" } as AgentInvocationRecord;
    const calls: string[] = [];

    await executeGeneralStages(repository, claim, {
      prepare: () => {},
      startInvocation: async (spec) => {
        expect(repository.listRunStages(claim.run.id)
          .find(({ stageKey }) => stageKey === "execute")?.status).toBe("running");
        expect(spec).toEqual({
          stageKey: "execute",
          role: "executor",
          requiredCapabilities: ["execution"],
        });
        calls.push("start");
        return { profile, invocation };
      },
      execute: async (receivedProfile, receivedInvocation) => {
        calls.push("launch");
        expect(receivedProfile).toBe(profile);
        expect(receivedInvocation).toBe(invocation);
        return { status: "completed", artifacts: [], output: "draft", exitCode: 0 };
      },
    });

    expect(calls).toEqual(["start", "launch"]);
  });

  it("forwards an explicitly resolved profile to the invocation callback", async () => {
    const { repository, claim } = createClaim();
    const resolvedProfile = { profile: { id: "pinned-executor" }, profileHash: "pinned-hash" } as ResolvedAgentProfile;

    await executeGeneralStages(repository, claim, {
      prepare: () => {},
      startInvocation: async (spec) => {
        expect(spec.resolvedProfile).toBe(resolvedProfile);
        return { profile: resolvedProfile, invocation: { id: "pinned-invocation" } as AgentInvocationRecord };
      },
      execute: async () => ({ status: "completed", artifacts: [], output: "draft", exitCode: 0 }),
    }, undefined, {
      role: "executor",
      requiredCapabilities: ["execution"],
      resolvedProfile,
    });
  });

  it("runs prepare before starting execute", async () => {
    const { repository, claim } = createClaim();
    const calls: string[] = [];

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => { calls.push("prepare"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "draft", exitCode: 0 };
      },
    });

    expect(calls).toEqual(["prepare", "execute"]);
    expect(result).toMatchObject({ status: "completed", artifacts: [], output: "draft" });
    expect(repository.listRunStages(claim.run.id).map(({ status }) => status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "running",
      "pending",
    ]);
  });

  it("runs the current direct compatibility path for Coding", async () => {
    const { repository, claim } = createClaim([], "coding");

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => {},
      execute: async () => ({
        status: "completed",
        artifacts: [],
        output: "coded",
        exitCode: 0,
      }),
    });

    expect(result).toMatchObject({ status: "completed", output: "coded" });
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "synthesis", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "running" },
      { stageKey: "review", status: "pending" },
    ]);
  });

  it("preserves deliberate selection as direct execution under YOLO", async () => {
    const { repository, claim } = createClaim([], "general", "deliberate", true);

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => {},
      execute: async () => ({ status: "completed", artifacts: [], output: "fast", exitCode: 0 }),
    });

    expect(result).toMatchObject({ status: "completed", output: "fast" });
    expect(repository.listRunStages(claim.run.id).map(({ stageKey, status }) => ({ stageKey, status })))
      .toEqual([
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "skipped" },
        { stageKey: "plan_review", status: "skipped" },
        { stageKey: "execute", status: "running" },
        { stageKey: "review", status: "skipped" },
      ]);
  });

  it("starts execution after an approved plan without repeating passed stages", async () => {
    const { repository, claim, directory } = createClaim([], "general", "plan");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const plan = "# Approved plan";
    const hash = createHash("sha256").update(plan).digest("hex");
    const path = join(directory, "approved-plan.md");
    writeFileSync(path, plan, { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o400);
    const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "agent.plan",
      path,
      metadata: { sha256: hash, bytes: Buffer.byteLength(plan) },
    });
    const paused = repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
      artifactId: artifact.id,
      artifactHash: hash,
    });
    repository.approvePlanReview(paused.review.id, paused.review.payloadHash);
    const continued = repository.claimPlanContinuation()!;
    const calls: string[] = [];

    const result = await executeGeneralStages(repository, continued, {
      prepare: () => { calls.push("prepare"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "planned", exitCode: 0 };
      },
    });

    expect(result).toMatchObject({ status: "completed", output: "planned" });
    expect(calls).toEqual(["execute"]);
  });

  it("runs YOLO execution with its output review stage already skipped", async () => {
    const { repository, claim } = createClaim([], "general", "plan", true);

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => {},
      execute: async () => ({
        status: "completed",
        artifacts: [],
        output: "fast",
        exitCode: 0,
      }),
    });

    expect(result).toMatchObject({ status: "completed", output: "fast" });
    expect(repository.listRunStages(claim.run.id).map(({ status }) => status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "running",
      "skipped",
    ]);
  });

  it("does not repeat a prepare stage that already passed", async () => {
    const { repository, claim } = createClaim();
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    const calls: string[] = [];

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => { throw new Error("prepare must not repeat"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "resumed", exitCode: 0 };
      },
    });

    expect(calls).toEqual(["execute"]);
    expect(result).toMatchObject({ status: "completed", artifacts: [], output: "resumed" });
    expect(repository.listRunStages(claim.run.id).map(({ status }) => status)).toEqual([
      "passed",
      "skipped",
      "skipped",
      "running",
      "pending",
    ]);
  });

  it("starts the second attempt of a retrying execute stage", async () => {
    const { repository, claim, database } = createClaim();
    useLegacyGeneralStages(database, claim.run.id);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "failed");
    database.prepare("UPDATE run_stages SET status = 'retrying' WHERE run_id = ? AND stage_key = 'execute'")
      .run(claim.run.id);
    const calls: string[] = [];

    await executeGeneralStages(repository, claim, {
      prepare: () => { throw new Error("prepare must not repeat"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "retried", exitCode: 0 };
      },
    });

    expect(calls).toEqual(["execute"]);
    expect(repository.listRunStages(claim.run.id).map(({ status, attemptCount }) => ({
      status,
      attemptCount,
    }))).toEqual([
      { status: "passed", attemptCount: 1 },
      { status: "running", attemptCount: 2 },
      { status: "pending", attemptCount: 0 },
    ]);
  });

  it("resumes the responded waiting execute stage without consuming a retry", async () => {
    const { repository, claim } = createClaim();
    const { continued, gate } = pauseAndClaimContinuation(repository, claim);
    const calls: string[] = [];

    const result = await executeGeneralStages(repository, continued, {
      prepare: () => { calls.push("prepare"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "continued", exitCode: 0 };
      },
    }, gate.id);

    expect(calls).toEqual(["execute"]);
    expect(result).toMatchObject({ status: "completed", output: "continued" });
    expect(repository.listRunStages(claim.run.id).map(({ status, attemptCount }) => ({
      status,
      attemptCount,
    }))).toEqual([
      { status: "passed", attemptCount: 1 },
      { status: "skipped", attemptCount: 0 },
      { status: "skipped", attemptCount: 0 },
      { status: "running", attemptCount: 1 },
      { status: "pending", attemptCount: 0 },
    ]);
  });

  it("rejects every other waiting-stage ordering before invoking a handler", async () => {
    for (const statuses of [
      ["pending", "waiting_for_human", "pending"],
      ["passed", "waiting_for_human", "waiting_for_human"],
      ["passed", "passed", "waiting_for_human"],
    ] as const) {
      const { repository, claim, database } = createClaim();
      statuses.forEach((status, position) => {
        const stageKey = ["prepare", "execute", "review"][position]!;
        database.prepare("UPDATE run_stages SET status = ? WHERE run_id = ? AND stage_key = ?")
          .run(status, claim.run.id, stageKey);
      });
      const calls: string[] = [];

      await expect(executeGeneralStages(repository, claim, {
        prepare: () => { calls.push("prepare"); },
        execute: async () => {
          calls.push("execute");
          return { status: "completed", artifacts: [], output: "must not run" };
        },
      }, "gate-id")).rejects.toThrow("General workflow stages are out of order");

      expect(calls).toEqual([]);
    }
  });

  it("fails prepare without invoking execute and redacts the error", async () => {
    const { repository, claim } = createClaim(["prepare-secret"]);
    const calls: string[] = [];

    const result = await executeGeneralStages(repository, claim, {
      prepare: () => {
        calls.push("prepare");
        throw new Error("prepare-secret");
      },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "must not run" };
      },
    });

    expect(calls).toEqual(["prepare"]);
    expect(result).toMatchObject({ status: "failed", output: "", error: "[REDACTED]" });
    expect(repository.listRunStages(claim.run.id).map(({ status, errorSummary }) => ({
      status,
      errorSummary,
    }))).toEqual([
      { status: "failed", errorSummary: "[REDACTED]" },
      { status: "skipped", errorSummary: undefined },
      { status: "skipped", errorSummary: undefined },
      { status: "pending", errorSummary: undefined },
      { status: "pending", errorSummary: undefined },
    ]);
  });

  it("rejects malformed stage ordering before invoking a handler", async () => {
    const { repository, claim, database } = createClaim();
    database.prepare("UPDATE run_stages SET status = 'retrying' WHERE run_id = ? AND stage_key = 'execute'")
      .run(claim.run.id);
    const calls: string[] = [];

    await expect(executeGeneralStages(repository, claim, {
      prepare: () => { calls.push("prepare"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "must not run" };
      },
    })).rejects.toThrow("General workflow stages are out of order");

    expect(calls).toEqual([]);
  });

  it("rejects an exhausted execute stage before invoking a handler", async () => {
    const { repository, claim, database } = createClaim();
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    database.prepare(`
      UPDATE run_stages SET status = 'retrying', attempt_count = 2
      WHERE run_id = ? AND stage_key = 'execute'
    `).run(claim.run.id);
    const calls: string[] = [];

    await expect(executeGeneralStages(repository, claim, {
      prepare: () => { calls.push("prepare"); },
      execute: async () => {
        calls.push("execute");
        return { status: "completed", artifacts: [], output: "must not run" };
      },
    })).rejects.toThrow("Stage attempt limit reached: execute");

    expect(calls).toEqual([]);
  });
});
