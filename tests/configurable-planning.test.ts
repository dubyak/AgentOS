import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { decideSideEffect } from "../src/core/side-effect-policy.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type { AgentRequest, AgentResult } from "../src/runner/adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { Worker } from "../src/runner/worker.js";
import type { WorkflowMode } from "../src/workflows/definition.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

interface Store {
  readonly repository: AgentRepository;
  close(): void;
}

class RecordingFakeAdapter extends FakeAdapter {
  readonly prompts: string[] = [];

  override async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    this.prompts.push(request.prompt);
    return super.start(request, signal);
  }
}

function runtime(): string {
  const directory = mkdtempSync(join(tmpdir(), "agentos-configurable-planning-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function openStore(directory: string): Store {
  const database = openDatabase(join(directory, "agentos.sqlite"));
  let closed = false;
  cleanups.push(() => {
    if (!closed) database.close();
  });
  return {
    repository: new AgentRepository(database),
    close: () => {
      if (!closed) database.close();
      closed = true;
    },
  };
}

function reopen(store: Store, directory: string): Store {
  store.close();
  return openStore(directory);
}

function completed(output: string): AgentResult {
  return { status: "completed", output, artifacts: [], exitCode: 0 };
}

function planned(plan: string): AgentResult {
  return completed(JSON.stringify({ decision: "plan", plan }));
}

function selectedDirect(): AgentResult {
  return completed(JSON.stringify({ decision: "direct" }));
}

function enqueue(
  repository: AgentRepository,
  input: {
    workflow?: "general" | "coding";
    mode: WorkflowMode;
    yolo?: boolean;
    title?: string;
    prompt?: string;
  },
): string {
  const item = repository.ingest({
    source: "acceptance",
    source_event_id: crypto.randomUUID(),
    title: input.title ?? "Ship configurable planning",
    workflow: input.workflow ?? "general",
    mode: input.mode,
    yolo: input.yolo ?? false,
    payload: input.workflow === "coding"
      ? {
          instructions: input.prompt ?? "Ship the change safely.",
          repository_id: "agentos-service",
          base_ref: "main",
          repository: "agentos/service",
          relevant_specs: ["docs/workflows.md"],
        }
      : { prompt: input.prompt ?? "Ship the change safely." },
    requested_engine: "fake",
  });
  repository.transition(item.id, "ready");
  return item.id;
}

async function tick(
  repository: AgentRepository,
  directory: string,
  results: readonly AgentResult[],
): Promise<RecordingFakeAdapter> {
  const adapter = new RecordingFakeAdapter(results);
  const worker = new Worker(repository, {
    adapters: [adapter],
    runtimeDirectory: directory,
  });
  expect(await worker.tick()).toBe(true);
  return adapter;
}

function stageStatuses(repository: AgentRepository, runId: string) {
  return repository.listRunStages(runId).map(({ stageKey, status }) => ({ stageKey, status }));
}

describe("configurable planning restart acceptance", () => {
  it("revises, approves, executes, and accepts one General plan run across reopen", async () => {
    const directory = runtime();
    let store = openStore(directory);
    const itemId = enqueue(store.repository, {
      mode: "plan",
      title: "Release the planner",
      prompt: "Release the planner with a safe migration.",
    });
    const firstPlan = "# Plan round 1\n\n1. Migrate.\n2. Verify.";
    const secondPlan = "# Plan round 2\n\n1. Migrate.\n2. Verify.\n3. Roll back if needed.";

    const firstAdapter = await tick(store.repository, directory, [planned(firstPlan)]);
    expect(firstAdapter.prompts).toHaveLength(1);
    const firstRun = store.repository.listRuns(itemId)[0]!;
    const firstToken = firstRun.attemptToken;
    const firstReview = store.repository.listReviews(itemId)[0]!;
    const firstArtifact = store.repository.listArtifacts(itemId)[0]!;
    expect(firstRun).toMatchObject({
      attemptNumber: 1,
      selectedMode: "plan",
      resolvedMode: "plan",
      status: "running",
      leaseExpiresAt: undefined,
      processId: undefined,
      processGroupId: undefined,
    });
    expect(firstReview).toMatchObject({ action: "agent.plan", status: "pending" });
    expect(readFileSync(firstArtifact.path, "utf8")).toBe(firstPlan);
    expect(statSync(firstArtifact.path).mode & 0o777).toBe(0o400);

    store = reopen(store, directory);
    expect(store.repository.getWorkItem(itemId)?.state).toBe("needs_review");
    store.repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Add rollback steps",
      "acceptance-reviewer",
    );

    store = reopen(store, directory);
    const secondAdapter = await tick(store.repository, directory, [planned(secondPlan)]);
    expect(secondAdapter.prompts).toHaveLength(1);
    expect(secondAdapter.prompts[0]).toContain(`### Revision round 1\nPlan:\n${firstPlan}`);
    expect(secondAdapter.prompts[0]).toContain("Revision notes:\nAdd rollback steps");
    const secondRun = store.repository.listRuns(itemId)[0]!;
    const secondToken = secondRun.attemptToken;
    const planArtifacts = store.repository.listArtifacts(itemId);
    const planReviews = store.repository.listReviews(itemId);
    expect(secondToken).not.toBe(firstToken);
    expect(secondRun.attemptNumber).toBe(1);
    expect(planArtifacts).toHaveLength(2);
    expect(planReviews).toHaveLength(2);
    expect(planArtifacts[0]).toEqual(firstArtifact);
    expect(readFileSync(planArtifacts[0]!.path, "utf8")).toBe(firstPlan);
    expect(readFileSync(planArtifacts[1]!.path, "utf8")).toBe(secondPlan);
    expect(planReviews[0]).toMatchObject({
      id: firstReview.id,
      status: "rejected",
      decisionNote: "Add rollback steps",
    });
    expect(planReviews[1]).toMatchObject({ action: "agent.plan", status: "pending" });

    store = reopen(store, directory);
    const secondReview = store.repository.listReviews(itemId)[1]!;
    store.repository.approvePlanReview(
      secondReview.id,
      secondReview.payloadHash,
      "acceptance-reviewer",
    );

    store = reopen(store, directory);
    const executionAdapter = await tick(store.repository, directory, [completed("Release complete")]);
    expect(executionAdapter.prompts).toEqual([`# AgentOS execution invocation
## Work item
Title: Release the planner
Workflow: general
Classification: unspecified
Selected project: none
## Original instructions
Release the planner with a safe migration.
## Execution role
Required capabilities: execution
## Approved plan
${secondPlan}
## Current objective
Execute the approved plan and return the requested deliverable.
## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"<final output>","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`]);
    const executedRun = store.repository.listRuns(itemId)[0]!;
    const thirdToken = executedRun.attemptToken;
    const outputReview = store.repository.listReviews(itemId)[2]!;
    expect(thirdToken).not.toBe(secondToken);
    expect(store.repository.listRuns(itemId)).toHaveLength(1);
    expect(executedRun).toMatchObject({
      attemptNumber: 1,
      status: "completed",
      output: "Release complete",
      leaseExpiresAt: undefined,
    });
    expect(outputReview).toMatchObject({ action: "agent.output", status: "pending" });
    expect(store.repository.listArtifacts(itemId).map(({ kind }) => kind)).toEqual([
      "agent.plan",
      "agent.plan",
      "agent.final_text",
    ]);

    store = reopen(store, directory);
    store.repository.approveReview(
      outputReview.id,
      outputReview.payloadHash,
      "acceptance-reviewer",
    );

    store = reopen(store, directory);
    const finalRun = store.repository.listRuns(itemId)[0]!;
    const finalHistory = store.repository.listPlanHistory(itemId, finalRun.id);
    expect(store.repository.getWorkItem(itemId)?.state).toBe("completed");
    expect(store.repository.listRuns(itemId)).toEqual([expect.objectContaining({
      id: firstRun.id,
      attemptNumber: 1,
      attemptToken: thirdToken,
      status: "completed",
      leaseExpiresAt: undefined,
      processId: undefined,
      processGroupId: undefined,
    })]);
    expect(finalHistory.map(({ round, review, revisionNotes, artifact }) => ({
      round,
      artifactId: artifact.id,
      reviewStatus: review.status,
      revisionNotes,
    }))).toEqual([
      {
        round: 1,
        artifactId: planArtifacts[0]!.id,
        reviewStatus: "rejected",
        revisionNotes: "Add rollback steps",
      },
      {
        round: 2,
        artifactId: planArtifacts[1]!.id,
        reviewStatus: "approved",
        revisionNotes: undefined,
      },
    ]);
    expect(store.repository.listReviews(itemId)).toEqual([
      expect.objectContaining({ action: "agent.plan", status: "rejected" }),
      expect.objectContaining({ action: "agent.plan", status: "approved" }),
      expect.objectContaining({ action: "agent.output", status: "approved" }),
    ]);
    expect(stageStatuses(store.repository, finalRun.id)).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "passed" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "passed" },
    ]);
    store.close();
  });

  it("continues a requested revision when rejected physical plan bytes changed", async () => {
    const directory = runtime();
    const store = openStore(directory);
    const itemId = enqueue(store.repository, {
      mode: "plan",
      title: "Replace an unavailable plan",
      prompt: "Produce a safe replacement plan.",
    });

    await tick(store.repository, directory, [planned("# Original plan\n\n1. Unsafe step.")]);
    const firstPlan = store.repository.listArtifacts(itemId)
      .find(({ kind }) => kind === "agent.plan")!;
    const firstReview = store.repository.listReviews(itemId)[0]!;
    chmodSync(firstPlan.path, 0o600);
    writeFileSync(firstPlan.path, "# Replaced bytes\n\nUntrusted content.", "utf8");
    chmodSync(firstPlan.path, 0o400);
    store.repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Replace the unavailable plan with rollback steps.",
      "acceptance-reviewer",
    );

    const adapter = await tick(store.repository, directory, [
      planned("# Replacement plan\n\n1. Safe step.\n2. Roll back."),
    ]);

    expect(adapter.prompts).toHaveLength(1);
    expect(adapter.prompts[0]).toContain(
      "[Rejected plan content unavailable: physical artifact failed verification.]",
    );
    expect(adapter.prompts[0]).toContain("Replace the unavailable plan with rollback steps.");
    expect(adapter.prompts[0]).not.toContain("Untrusted content.");
    expect(store.repository.getWorkItem(itemId)?.state).toBe("needs_review");
    expect(store.repository.listRuns(itemId)[0]).toMatchObject({
      status: "running",
      leaseExpiresAt: undefined,
      errorSummary: undefined,
    });
    expect(store.repository.listReviews(itemId).map(({ status }) => status)).toEqual([
      "rejected",
      "pending",
    ]);
    store.close();
  });

  it("resolves Coding workflow_default to Plan and resumes execution after reopen", async () => {
    const directory = runtime();
    let store = openStore(directory);
    const itemId = enqueue(store.repository, {
      workflow: "coding",
      mode: "workflow_default",
      title: "Fix the release test",
      prompt: "Fix the release test without changing its contract.",
    });
    const approvedPlan = "# Coding plan\n\n1. Reproduce.\n2. Fix.\n3. Verify.";

    await tick(store.repository, directory, [planned(approvedPlan)]);
    const plannedRun = store.repository.listRuns(itemId)[0]!;
    expect(plannedRun).toMatchObject({
      workflowId: "coding",
      workflowVersion: "4.0.0",
      selectedMode: "workflow_default",
      resolvedMode: "plan",
      status: "running",
      attemptNumber: 1,
      leaseExpiresAt: undefined,
    });
    const planReview = store.repository.listReviews(itemId)[0]!;

    store = reopen(store, directory);
    expect(store.repository.getReview(planReview.id)).toMatchObject({
      action: "agent.plan",
      status: "pending",
    });
    store.repository.approvePlanReview(planReview.id, planReview.payloadHash);

    store = reopen(store, directory);
    const executionAdapter = await tick(store.repository, directory, [completed(JSON.stringify({
      summary: "Coding fix complete",
      changes: [],
      verification: ["npm test"],
    }))]);
    expect(executionAdapter.prompts[0]).toContain("## Execution role\nRequired capabilities: coding");
    expect(executionAdapter.prompts[0]).toContain(`## Approved plan\n${approvedPlan}`);
    const outputReview = store.repository.listReviews(itemId)[1]!;
    expect(outputReview).toMatchObject({ action: "agent.output", status: "pending" });
    store.repository.approveReview(outputReview.id, outputReview.payloadHash);

    store = reopen(store, directory);
    expect(store.repository.getWorkItem(itemId)?.state).toBe("completed");
    expect(store.repository.listRuns(itemId)).toEqual([expect.objectContaining({
      id: plannedRun.id,
      attemptNumber: 1,
      selectedMode: "workflow_default",
      resolvedMode: "plan",
      status: "completed",
      leaseExpiresAt: undefined,
    })]);
    store.close();
  });

  it.each([
    {
      label: "Direct",
      mode: "direct" as const,
      yolo: false,
      results: [completed("Direct output")],
      state: "needs_review",
      selectedMode: "direct",
      resolvedMode: "direct",
      reducedDeliberation: false,
      actions: ["agent.output"],
      stages: ["passed", "skipped", "skipped", "passed", "waiting_for_human"],
      promptCount: 1,
    },
    {
      label: "Plan-only",
      mode: "plan_only" as const,
      yolo: false,
      results: [planned("# Plan-only")],
      state: "completed",
      selectedMode: "plan_only",
      resolvedMode: "plan_only",
      reducedDeliberation: false,
      actions: ["agent.plan"],
      stages: ["passed", "passed", "passed", "skipped", "skipped"],
      promptCount: 1,
      approvePlan: true,
    },
    {
      label: "Agent-selected direct",
      mode: "agent_selected" as const,
      yolo: false,
      results: [selectedDirect(), completed("Selected direct output")],
      state: "needs_review",
      selectedMode: "agent_selected",
      resolvedMode: "agent_selected",
      reducedDeliberation: false,
      actions: ["agent.output"],
      stages: ["passed", "passed", "skipped", "passed", "waiting_for_human"],
      promptCount: 2,
    },
    {
      label: "Agent-selected plan",
      mode: "agent_selected" as const,
      yolo: false,
      results: [planned("# Selected plan")],
      state: "needs_review",
      selectedMode: "agent_selected",
      resolvedMode: "agent_selected",
      reducedDeliberation: false,
      actions: ["agent.plan"],
      stages: ["passed", "passed", "waiting_for_human", "pending", "pending"],
      promptCount: 1,
    },
    {
      label: "YOLO protected-action boundary",
      mode: "plan" as const,
      yolo: true,
      results: [completed("YOLO output")],
      state: "needs_review",
      selectedMode: "plan",
      resolvedMode: "direct",
      reducedDeliberation: false,
      actions: ["github.push"],
      stages: ["passed", "skipped", "skipped", "passed", "skipped"],
      promptCount: 1,
      protectedReview: true,
    },
  ])("covers $label", async (testCase) => {
    const directory = runtime();
    let store = openStore(directory);
    const itemId = enqueue(store.repository, { mode: testCase.mode, yolo: testCase.yolo });
    if (testCase.protectedReview) {
      const action = { kind: "github.push", project: "AgentOS", workflow: "general" as const };
      const payload = { repository: "AgentOS", branch: "main", commit: "abc123" };
      expect(decideSideEffect(action)).toEqual({ approval: "review" });
      expect(() => store.repository.createReview(itemId, {
        action: action.kind,
        payload,
        payloadHash: `sha256:${"0".repeat(64)}`,
      })).toThrow("Review payload hash mismatch");
      store.repository.createReview(itemId, {
        action: action.kind,
        payload,
        payloadHash: store.repository.reviewPayloadHash(payload),
      });
    }

    const adapter = await tick(store.repository, directory, testCase.results);
    if (testCase.approvePlan) {
      const review = store.repository.listReviews(itemId)[0]!;
      store.repository.approvePlanReview(review.id, review.payloadHash);
    }

    store = reopen(store, directory);
    const run = store.repository.listRuns(itemId)[0]!;
    expect(store.repository.getWorkItem(itemId)?.state).toBe(testCase.state);
    expect(run).toMatchObject({
      attemptNumber: 1,
      selectedMode: testCase.selectedMode,
      resolvedMode: testCase.resolvedMode,
      reducedDeliberation: testCase.reducedDeliberation,
      yolo: testCase.yolo,
      leaseExpiresAt: undefined,
    });
    expect(adapter.prompts).toHaveLength(testCase.promptCount);
    expect(store.repository.listReviews(itemId).map(({ action }) => action)).toEqual(testCase.actions);
    expect(stageStatuses(store.repository, run.id).map(({ status }) => status)).toEqual(testCase.stages);
    if (testCase.protectedReview) {
      const protectedReview = store.repository.listReviews(itemId)[0]!;
      expect(protectedReview).toMatchObject({
        action: "github.push",
        status: "pending",
      });
      expect(store.repository.listReviews(itemId).some(({ action }) => action === "agent.output"))
        .toBe(false);
      expect(() => store.repository.rejectReview(
        protectedReview.id,
        `sha256:${"0".repeat(64)}`,
      )).toThrow("Review payload hash mismatch");
      expect(store.repository.rejectReview(
        protectedReview.id,
        protectedReview.payloadHash,
        "acceptance-reviewer",
        "Protected action declined",
      )).toMatchObject({
        status: "rejected",
        decidedBy: "acceptance-reviewer",
        decisionNote: "Protected action declined",
      });
      expect(store.repository.getWorkItem(itemId)?.state).toBe("blocked");
      expect(store.repository.listRuns(itemId)[0]).toMatchObject({
        status: "completed",
        leaseExpiresAt: undefined,
      });
      expect(stageStatuses(store.repository, run.id).at(-1)).toEqual({
        stageKey: "review",
        status: "skipped",
      });
    }
    store.close();
  });

  it("blocks strict deliberate execution before a single-provider adapter starts", async () => {
    const directory = runtime();
    let store = openStore(directory);
    const itemId = enqueue(store.repository, { workflow: "coding", mode: "deliberate" });

    const adapter = await tick(store.repository, directory, [planned("# Must not run")]);

    store = reopen(store, directory);
    const run = store.repository.listRuns(itemId)[0]!;
    expect(store.repository.getWorkItem(itemId)?.state).toBe("blocked");
    expect(run).toMatchObject({
      workflowId: "coding",
      workflowVersion: "4.0.0",
      selectedMode: "deliberate",
      resolvedMode: "deliberate",
      reducedDeliberation: false,
    });
    expect(adapter.prompts).toEqual([]);
    expect(stageStatuses(store.repository, run.id)).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "failed" },
      { stageKey: "synthesis", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "skipped" },
      { stageKey: "review", status: "skipped" },
    ]);
    store.close();
  });
});
