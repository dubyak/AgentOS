import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type ClaimedRun } from "../src/db/repository.js";
import type { AgentResult } from "../src/runner/adapter.js";
import {
  executePlanningStages,
  recoverPlanningCheckpoint,
  type PlanningStageHandlers,
} from "../src/runner/planning-executor.js";
import type { WorkflowMode } from "../src/workflows/definition.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function completed(output: string): AgentResult {
  return { status: "completed", output, artifacts: [], exitCode: 0 };
}

function createClaim(mode: WorkflowMode, yolo = false) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-planning-executor-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database);
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Ship configurable planning",
    workflow: "general",
    mode,
    yolo,
    payload: { prompt: "Implement the frozen plan safely." },
    requested_engine: "fake",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" });
  if (!claim) throw new Error("Expected a planning claim");
  const runDirectory = join(directory, "runs", claim.run.id);
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(join(runDirectory, "home"), { mode: 0o700 });
  return { repository, claim, item, directory, runDirectory };
}

function handlers(
  runDirectory: string,
  overrides: Partial<PlanningStageHandlers> = {},
): PlanningStageHandlers {
  return {
    runDirectory,
    prepare: () => {},
    plan: async () => completed('{"decision":"plan","plan":"# Plan\\n\\n1. Execute safely."}'),
    execute: async () => completed("finished"),
    ...overrides,
  };
}

async function parkPlan(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
  plan = "# Plan\n\n1. Execute safely.",
) {
  const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
    plan: async () => completed(JSON.stringify({ decision: "plan", plan })),
  }));
  expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
  return repository.listReviews(claim.workItem.id).at(-1)!;
}

describe("executePlanningStages", () => {
  it("uses selector, planner, and executor role provenance from frozen capabilities", async () => {
    for (const mode of ["agent_selected", "plan"] as const) {
      const { repository, claim, runDirectory } = createClaim(mode);
      const roles: string[] = [];
      const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
        startInvocation: async (spec) => {
          roles.push(`${spec.role}:${spec.requiredCapabilities.join(",")}`);
          return { profile: {} as never, invocation: {} as never };
        },
        plan: async () => completed(mode === "agent_selected"
          ? '{"decision":"direct"}'
          : '{"decision":"plan","plan":"# Plan"}'),
      }));

      expect(roles[0]).toBe(mode === "agent_selected" ? "selector:planning" : "planner:planning");
      if (mode === "agent_selected") {
        expect(outcome.kind).toBe("result");
        expect(roles[1]).toBe("executor:execution");
      }
    }
  });

  it("preserves direct execution without invoking a planner", async () => {
    const { repository, claim, runDirectory } = createClaim("direct");
    const calls: string[] = [];

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      prepare: () => { calls.push("prepare"); },
      plan: async () => {
        throw new Error("direct mode must not plan");
      },
      execute: async (prompt) => {
        calls.push("execute");
        expect(prompt).toContain("Complete the requested work");
        return completed("direct result");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "completed", output: "direct result" },
    });
    expect(calls).toEqual(["prepare", "execute"]);
  });

  it("parks a read-only hash-bound plan and resumes its exact approved bytes", async () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    const approvedPlan = "# Plan\n\n1. Test.\n2. Ship.";
    const review = await parkPlan(repository, claim, runDirectory, approvedPlan);
    const artifact = repository.listArtifacts(item.id)[0]!;
    const metadata = artifact.metadata as Record<string, unknown>;

    expect(artifact.path).toBe(join(runDirectory, "plans", "round-1", "plan.md"));
    expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
    expect(readFileSync(artifact.path, "utf8")).toBe(approvedPlan);
    expect(metadata).toMatchObject({
      bytes: Buffer.byteLength(approvedPlan),
      sha256: createHash("sha256").update(approvedPlan).digest("hex"),
      round: 1,
      mode: "plan",
      selected_mode: "plan",
      reduced_deliberation: false,
    });
    expect(repository.listReviews(item.id)).toEqual([review]);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");

    repository.approvePlanReview(review.id, review.payloadHash, "reviewer");
    const continued = repository.claimPlanContinuation()!;
    let executionPrompt = "";
    const outcome = await executePlanningStages(repository, continued, handlers(runDirectory, {
      prepare: () => { throw new Error("passed prepare must not repeat"); },
      plan: async () => { throw new Error("passed planner must not repeat"); },
      execute: async (prompt) => {
        executionPrompt = prompt;
        return completed("planned result");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "completed", output: "planned result" },
    });
    expect(executionPrompt).toContain(`## Approved plan\n${approvedPlan}`);
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "execute"))
      .toMatchObject({ status: "running", attemptCount: 1 });
  });

  it("includes immutable round-one plan and revision notes in round two", async () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    const firstReview = await parkPlan(repository, claim, runDirectory, "# First plan");
    const firstArtifact = repository.listArtifacts(item.id)[0]!;
    const eventsBeforeRevision = repository.events(item.id);
    repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Add rollback steps.",
      "reviewer",
    );
    const continued = repository.claimPlanContinuation()!;
    let revisionPrompt = "";

    await executePlanningStages(repository, continued, handlers(runDirectory, {
      prepare: () => { throw new Error("passed prepare must not repeat"); },
      plan: async (prompt) => {
        revisionPrompt = prompt;
        return completed('{"decision":"plan","plan":"# Revised plan\\n\\nAdd rollback."}');
      },
    }));

    expect(revisionPrompt).toContain("### Revision round 1\nPlan:\n# First plan");
    expect(revisionPrompt).toContain("Revision notes:\nAdd rollback steps.");
    expect(repository.getArtifact(firstArtifact.id)).toEqual(firstArtifact);
    expect(repository.events(item.id).slice(0, eventsBeforeRevision.length)).toEqual(eventsBeforeRevision);
    expect(repository.listArtifacts(item.id).map(({ path }) => path)).toEqual([
      join(runDirectory, "plans", "round-1", "plan.md"),
      join(runDirectory, "plans", "round-2", "plan.md"),
    ]);
  });

  it("supports agent-selected direct and planned decisions", async () => {
    for (const decision of ["direct", "plan"] as const) {
      const { repository, claim, item, runDirectory } = createClaim("agent_selected");
      let executorCalls = 0;
      const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
        plan: async () => completed(decision === "direct"
          ? '{"decision":"direct"}'
          : '{"decision":"plan","plan":"# Selected plan"}'),
        execute: async () => {
          executorCalls += 1;
          return completed("selected direct result");
        },
      }));

      if (decision === "direct") {
        expect(outcome).toMatchObject({ kind: "result", result: { status: "completed" } });
        expect(executorCalls).toBe(1);
        expect(repository.listReviews(item.id)).toEqual([]);
      } else {
        expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
        expect(executorCalls).toBe(0);
        expect(repository.listReviews(item.id)).toHaveLength(1);
      }
    }
  });

  it("requires another plan when an agent-selected plan enters revision", async () => {
    const { repository, claim, item, runDirectory } = createClaim("agent_selected");
    const firstReview = await parkPlan(repository, claim, runDirectory, "# Selected plan");
    repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Add rollback steps.",
    );
    const continued = repository.claimPlanContinuation()!;
    let executorCalls = 0;

    const outcome = await executePlanningStages(repository, continued, handlers(runDirectory, {
      plan: async (prompt) => {
        expect(prompt).toContain("## Mode\nplan");
        return completed('{"decision":"direct"}');
      },
      execute: async () => {
        executorCalls += 1;
        return completed("must not execute");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "failed", error: expect.stringContaining("direct is not allowed") },
    });
    expect(executorCalls).toBe(0);
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: "failed" });
  });

  it("ends plan-only at approval and records one reduced deliberate fallback", async () => {
    const planOnly = createClaim("plan_only");
    let planOnlyExecutorCalls = 0;
    const planOnlyOutcome = await executePlanningStages(
      planOnly.repository,
      planOnly.claim,
      handlers(planOnly.runDirectory, {
        execute: async () => {
          planOnlyExecutorCalls += 1;
          return completed("must not execute");
        },
      }),
    );
    expect(planOnlyOutcome).toEqual({ kind: "waiting_for_plan_review" });
    const planOnlyReview = planOnly.repository.listReviews(planOnly.item.id)[0]!;
    planOnly.repository.approvePlanReview(planOnlyReview.id, planOnlyReview.payloadHash);
    expect(planOnly.repository.getWorkItem(planOnly.item.id)?.state).toBe("completed");
    expect(planOnlyExecutorCalls).toBe(0);

    const deliberate = createClaim("deliberate");
    let plannerCalls = 0;
    await executePlanningStages(
      deliberate.repository,
      deliberate.claim,
      handlers(deliberate.runDirectory, {
        plan: async (prompt) => {
          plannerCalls += 1;
          expect(prompt).toContain("## Mode\nplan");
          return completed('{"decision":"plan","plan":"# Reduced plan"}');
        },
      }),
    );
    expect(plannerCalls).toBe(1);
    expect(deliberate.claim.run.reducedDeliberation).toBe(true);
    expect(deliberate.repository.listArtifacts(deliberate.item.id)[0]?.metadata).toMatchObject({
      selected_mode: "deliberate",
      mode: "plan",
      reduced_deliberation: true,
    });
  });

  it("recovers only the exact physical plan checkpoint", () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const path = join(runDirectory, "plans", "round-1", "plan.md");
    mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
    const plan = "# Durable plan";
    writeFileSync(path, plan, { mode: 0o600 });
    chmodSync(path, 0o400);
    const hash = createHash("sha256").update(plan).digest("hex");
    repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "agent.plan",
      path,
      metadata: {
        bytes: Buffer.byteLength(plan),
        sha256: hash,
        round: 1,
        mode: "plan",
        selected_mode: "plan",
        reduced_deliberation: false,
        media_type: "text/markdown",
      },
    });

    expect(recoverPlanningCheckpoint(repository, claim, runDirectory)).toBe(true);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("adopts a read-only plan file when a crash precedes its artifact insert", () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const path = join(runDirectory, "plans", "round-1", "plan.md");
    mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
    const plan = "# Plan written before crash";
    writeFileSync(path, plan, { mode: 0o600 });
    chmodSync(path, 0o400);

    expect(repository.listArtifacts(item.id)).toEqual([]);
    expect(recoverPlanningCheckpoint(repository, claim, runDirectory)).toBe(true);

    const artifact = repository.listArtifacts(item.id)[0]!;
    expect(artifact).toMatchObject({
      kind: "agent.plan",
      path,
      metadata: {
        bytes: Buffer.byteLength(plan),
        sha256: createHash("sha256").update(plan).digest("hex"),
        round: 1,
        mode: "plan",
      },
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("rejects recovered plan checkpoints with altered path, mode, bytes, hash, or permissions", () => {
    for (const alteration of ["path", "mode", "bytes", "hash", "permissions"] as const) {
      const { repository, claim, item, runDirectory } = createClaim("plan");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
      const path = join(runDirectory, "plans", "round-1", "plan.md");
      mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
      const plan = "# Bound plan";
      writeFileSync(path, plan, { mode: 0o600 });
      if (alteration !== "permissions") chmodSync(path, 0o400);
      const hash = createHash("sha256").update(plan).digest("hex");
      repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
        kind: "agent.plan",
        path: alteration === "path" ? join(runDirectory, "plan.md") : path,
        metadata: {
          bytes: alteration === "bytes" ? Buffer.byteLength(plan) + 1 : Buffer.byteLength(plan),
          sha256: alteration === "hash" ? "0".repeat(64) : hash,
          round: 1,
          mode: alteration === "mode" ? "agent_selected" : "plan",
          selected_mode: "plan",
          reduced_deliberation: false,
          media_type: "text/markdown",
        },
      });

      expect(() => recoverPlanningCheckpoint(repository, claim, runDirectory)).toThrow();
      expect(repository.getWorkItem(item.id)?.state).toBe("running");
      expect(repository.listReviews(item.id)).toEqual([]);
    }
  });
});
