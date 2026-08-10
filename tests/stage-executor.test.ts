import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type ClaimedRun } from "../src/db/repository.js";
import { executeGeneralStages } from "../src/runner/stage-executor.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createClaim(sensitiveValues: readonly string[] = []): {
  repository: AgentRepository;
  claim: ClaimedRun;
  database: ReturnType<typeof openDatabase>;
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
    workflow: "general",
    payload: { prompt: "Draft an update" },
    requested_engine: "fake",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" });
  if (!claim) throw new Error("Expected a claimed run");
  return { repository, claim, database };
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

describe("executeGeneralStages", () => {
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
      "running",
      "pending",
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
      "running",
      "pending",
    ]);
  });

  it("starts the second attempt of a retrying execute stage", async () => {
    const { repository, claim, database } = createClaim();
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
        database.prepare("UPDATE run_stages SET status = ? WHERE run_id = ? AND position = ?")
          .run(status, claim.run.id, position);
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
