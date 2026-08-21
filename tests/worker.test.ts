import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentAdapter, AgentRequest, AgentResult } from "../src/runner/adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { defaultProfileRegistry, ProfileRegistry } from "../src/runner/profile-registry.js";
import { startProcess, terminateOwnedProcessGroup } from "../src/runner/process.js";
import { Worker, type WorkerOptions } from "../src/runner/worker.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository, RunAttemptNotActiveError } from "../src/db/repository.js";
import type { CodingWorkspaceRecord } from "../src/git/contracts.js";
import { CodingWorktree, type CodingEvidence } from "../src/git/coding-worktree.js";
import { decideSideEffect } from "../src/core/side-effect-policy.js";
import { GENERAL_WORKFLOW_V1, GENERAL_WORKFLOW_V1_1 } from "../src/workflows/definition.js";
import { loadWorkflowPackContext } from "../src/workflows/pack-context.js";
import { CODING_WORKFLOW_PACK, SLACK_TASK_WORKFLOW_PACK } from "../src/workflows/pack.js";

const cleanups: Array<() => void> = [];
const readyFakeAdapter = {
  id: "fake" as const,
  async availability() { return { status: "ready" as const }; },
};

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createRepository(): AgentRepository {
  return createStore().repo;
}

function createStore(sensitiveValues: readonly string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-worker-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    repo: new AgentRepository(database, { sensitiveValues }),
    database,
    directory,
  };
}

function createExistingRunDirectories(runtimeDirectory: string, runId: string): void {
  const runDirectory = join(runtimeDirectory, "runs", runId);
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(join(runDirectory, "home"), { mode: 0o700 });
}

function codingCursorHarness(options: {
  result?: AgentResult;
  results?: readonly AgentResult[];
  prepareError?: string;
  finalizeError?: string;
  sensitiveValues?: readonly string[];
  yolo?: boolean;
  mode?: "direct" | "plan";
  beforeFinalize?: (call: number) => Promise<void>;
  heartbeatMs?: number;
  leaseMs?: number;
} = {}) {
  const { database, directory } = createStore(options.sensitiveValues);
  const profiles = new ProfileRegistry([{
    id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
    providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
    capabilities: ["planning", "coding"], classifications: ["internal"], fixtureOnly: false,
  }]);
  const repo = new AgentRepository(database, {
    profileRegistry: profiles,
    sensitiveValues: options.sensitiveValues,
  });
  repo.registerRepository({
    id: "agentos-test",
    canonicalPath: join(directory, "repository"),
    repositoryIdentity: `sha256:${"a".repeat(64)}`,
    allowedBaseBranches: ["main"],
    targetBranch: "main",
    testCommands: [],
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
  });
  const item = repo.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Implement in Cursor",
    workflow: "coding",
    mode: options.mode ?? "direct",
    yolo: options.yolo,
    payload: {
      instructions: "Implement the approved change.",
      repository_id: "agentos-test",
      base_ref: "main",
      repository: "agentos/test",
      relevant_specs: [],
    },
    requested_engine: "cursor",
    classification: "internal",
  });
  repo.transition(item.id, "ready");
  const requests: AgentRequest[] = [];
  let resultIndex = 0;
  const adapter: AgentAdapter = {
    id: "cursor_agent_cli",
    name: "cursor",
    availability: async () => ({ status: "ready" }),
    start: async (request) => {
      requests.push(request);
      return options.results?.[Math.min(resultIndex++, options.results.length - 1)] ?? options.result ?? {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Implemented the change.",
          changes: [{ path: "tracked.txt", purpose: "Updates the fixture." }],
          verification: ["tests passed"],
        }),
        exitCode: 0,
      };
    },
  };
  let workspace: CodingWorkspaceRecord | undefined;
  const prepareInputs: Array<Parameters<CodingWorktree["prepare"]>[0]> = [];
  let finalizeCalls = 0;
  let retireCalls = 0;
  const codingWorktree = {
    async prepare(input: Parameters<CodingWorktree["prepare"]>[0]) {
      prepareInputs.push(input);
      if (options.prepareError !== undefined) throw new Error(options.prepareError);
      workspace ??= {
        runId: input.runId,
        workItemId: input.workItemId,
        repositoryId: "agentos-test",
        repositoryIdentity: `sha256:${"a".repeat(64)}`,
        baseRef: "main",
        baseCommit: "b".repeat(40),
        targetBranch: "main",
        branchName: `agentos/${input.runId}`,
        worktreePath: join(directory, "runs", input.runId, "worktree"),
        status: "prepared",
        createdAt: "2026-08-21T00:00:00.000Z",
        updatedAt: "2026-08-21T00:00:00.000Z",
      };
      if (repo.getCodingWorkspaceByRun(input.runId) === undefined) {
        workspace = repo.createCodingWorkspace(workspace);
      }
      return workspace;
    },
    async finalize(): Promise<CodingEvidence> {
      finalizeCalls += 1;
      await options.beforeFinalize?.(finalizeCalls);
      if (options.finalizeError !== undefined) throw new Error(options.finalizeError);
      if (workspace!.status === "prepared") {
        workspace = repo.settleCodingWorkspace(workspace!.runId, {
          status: "review_pending",
          resultCommit: "c".repeat(40),
          diffSha256: `sha256:${"d".repeat(64)}`,
          testEvidenceSha256: `sha256:${"e".repeat(64)}`,
        });
      }
      return {
        resultCommit: "c".repeat(40),
        diffSha256: `sha256:${"d".repeat(64)}`,
        testEvidenceSha256: `sha256:${"e".repeat(64)}`,
        diffPath: join(directory, "runs", workspace!.runId, "git.diff"),
        testEvidencePath: join(directory, "runs", workspace!.runId, "git.tests"),
        diffBytes: 123,
        testEvidenceBytes: 45,
      };
    },
    async retireApplied() {
      retireCalls += 1;
    },
  } as unknown as CodingWorktree;
  const worker = (overrides: WorkerOptions = {}) => new Worker(repo, {
    profileRegistry: profiles,
    profiles: profiles.profiles,
    adapterRegistry: new AdapterRegistry([adapter]),
    codingWorktree,
    runtimeDirectory: directory,
    heartbeatMs: options.heartbeatMs ?? 60_000,
    leaseMs: options.leaseMs,
    recoverProcess: async () => "not_running",
    ...overrides,
  });
  return {
    database,
    directory,
    repo,
    item,
    requests,
    worker,
    get workspace() { return workspace; },
    prepareInputs,
    get prepareCalls() { return prepareInputs.length; },
    get finalizeCalls() { return finalizeCalls; },
    get retireCalls() { return retireCalls; },
    codingWorktree,
    profiles,
    adapter,
  };
}

function enqueue(repo: AgentRepository, metadata?: Record<string, unknown>) {
  const item = repo.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Draft an update",
    workflow: "general",
    mode: "direct",
    yolo: false,
    payload: { prompt: "Draft an update" },
    requested_engine: "fake",
    metadata,
  });
  return repo.transition(item.id, "ready");
}

function enqueueMode(
  repo: AgentRepository,
  mode: "plan" | "plan_only" | "agent_selected" | "deliberate",
  yolo = false,
) {
  const item = repo.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Draft an update",
    workflow: "general",
    mode,
    yolo,
    payload: { prompt: "Draft an update" },
    requested_engine: "fake",
  });
  return repo.transition(item.id, "ready");
}

function useLegacyGeneralWorkflow(
  database: ReturnType<typeof openDatabase>,
  runId: string,
  version: "1.0.0" | "1.1.0" = "1.1.0",
): void {
  const definition = version === "1.0.0" ? GENERAL_WORKFLOW_V1 : GENERAL_WORKFLOW_V1_1;
  const definitionJson = JSON.stringify(definition);
  const definitionHash = `sha256:${createHash("sha256").update(definitionJson).digest("hex")}`;
  database.prepare(`
    INSERT INTO workflow_versions (
      workflow_id, version, definition_json, definition_hash, created_at
    ) VALUES ('general', ?, ?, ?, ?)
    ON CONFLICT(workflow_id, version) DO UPDATE SET
      definition_json = excluded.definition_json,
      definition_hash = excluded.definition_hash
  `).run(version, definitionJson, definitionHash, new Date().toISOString());
  database.prepare(`
    UPDATE runs
    SET workflow_version = ?, selected_mode = NULL, resolved_mode = NULL,
        policy_snapshot_json = NULL, policy_snapshot_hash = NULL,
        yolo = 0, reduced_deliberation = 0
    WHERE id = ?
  `).run(version, runId);
  database.prepare(`
    DELETE FROM run_stages
    WHERE run_id = ? AND stage_key IN ('plan', 'plan_review')
  `).run(runId);
  database.prepare(`
    UPDATE run_stages
    SET position = CASE stage_key WHEN 'prepare' THEN 0 WHEN 'execute' THEN 1 ELSE 2 END
    WHERE run_id = ?
  `).run(runId);
}

class StubAdapter implements AgentAdapter {
  readonly id = readyFakeAdapter.id;
  readonly name = "fake";
  readonly availability = readyFakeAdapter.availability;
  calls = 0;

  constructor(private readonly results: AgentResult[]) {}

  async start(): Promise<AgentResult> {
    return this.results[Math.min(this.calls++, this.results.length - 1)]!;
  }
}

class RecordingFakeAdapter extends FakeAdapter {
  readonly prompts: string[] = [];

  constructor(
    results: readonly AgentResult[],
    private readonly firstProcessIdentity?: Parameters<AgentAdapter["start"]>[0] extends infer Request
      ? Request extends { onProcessStarted(identity: infer Identity): void } ? Identity : never
      : never,
  ) {
    super(results);
  }

  override async start(
    request: Parameters<AgentAdapter["start"]>[0],
    signal: Parameters<AgentAdapter["start"]>[1],
  ): Promise<AgentResult> {
    this.prompts.push(request.prompt);
    if (this.prompts.length === 1 && this.firstProcessIdentity !== undefined) {
      request.onProcessStarted(this.firstProcessIdentity);
    }
    return super.start(request, signal);
  }
}

function completedPlanningResult(plan: string): AgentResult {
  return {
    status: "completed",
    artifacts: [],
    output: JSON.stringify({ decision: "plan", plan }),
    exitCode: 0,
  };
}

function resolvedFakeProfile(requiredCapabilities: readonly string[]) {
  return defaultProfileRegistry.resolve({
    role: "executor",
    requiredCapabilities,
    classification: "internal",
    requestedEngine: "fake",
  }, { fake: { status: "ready" } });
}

describe("Worker", () => {
  it("runs only Cursor Coding V4 execution in its durable worktree and creates a bound git.apply review", async () => {
    const harness = codingCursorHarness();

    expect(await harness.worker().tick()).toBe(true);

    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toMatchObject({
      cwd: harness.workspace!.worktreePath,
      allowWorkspaceWrites: true,
    });
    expect(harness.finalizeCalls).toBe(1);
    expect(harness.prepareInputs).toEqual([
      expect.objectContaining({
        workItemId: harness.item.id,
        repository: expect.objectContaining({ id: "agentos-test" }),
        baseRef: "main",
        runDirectory: expect.stringContaining(join("runs", "")),
      }),
    ]);
    expect(harness.repo.listReviews(harness.item.id)).toEqual([
      expect.objectContaining({
        action: "git.apply",
        status: "pending",
        payload: expect.objectContaining({
          repository_id: "agentos-test",
          repository_identity: `sha256:${"a".repeat(64)}`,
          base_ref: "main",
          base_commit: "b".repeat(40),
          result_commit: "c".repeat(40),
          target_branch: "main",
          worktree_path: harness.workspace!.worktreePath,
          diff_sha256: `sha256:${"d".repeat(64)}`,
          test_evidence_sha256: `sha256:${"e".repeat(64)}`,
          invocation_id: expect.any(String),
          pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
          workflow_pack_result: expect.objectContaining({
            invocation_id: expect.any(String),
            output_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        }),
      }),
    ]);
    const payload = harness.repo.listReviews(harness.item.id)[0]!.payload as unknown as {
      invocation_id: string;
      pack_contract_sha256: string;
      workflow_pack_result: { invocation_id: string; pack_contract_sha256: string };
    };
    expect(payload.invocation_id).toBe(payload.workflow_pack_result.invocation_id);
    expect(payload.pack_contract_sha256).toBe(payload.workflow_pack_result.pack_contract_sha256);
    const artifacts = harness.repo.listArtifacts(harness.item.id);
    expect(artifacts.find(({ kind }) => kind === "coding.result")?.metadata).toMatchObject({
      execution_invocation_id: payload.invocation_id,
    });
    expect(artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "git.diff",
        metadata: { bytes: 123, sha256: `sha256:${"d".repeat(64)}` },
      }),
      expect.objectContaining({
        kind: "git.tests",
        metadata: { bytes: 45, sha256: `sha256:${"e".repeat(64)}` },
      }),
    ]));
  });

  it("keeps git.apply protected for a Cursor Coding YOLO run", async () => {
    const harness = codingCursorHarness({ yolo: true });

    await harness.worker().tick();

    expect(harness.repo.getWorkItem(harness.item.id)?.state).toBe("needs_review");
    expect(harness.repo.listReviews(harness.item.id)).toEqual([
      expect.objectContaining({ action: "git.apply", status: "pending" }),
    ]);
  });

  it("keeps provider output and credentials out of the git.apply payload", async () => {
    const secret = "cursor-worker-secret-value";
    const harness = codingCursorHarness({
      sensitiveValues: [secret],
      result: {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: `Implemented without persisting ${secret}.`,
          changes: [{ path: "tracked.txt", purpose: `Removed ${secret}.` }],
          verification: ["tests passed"],
        }),
      },
    });

    await harness.worker().tick();

    const review = harness.repo.listReviews(harness.item.id)[0]!;
    expect(JSON.stringify(review)).not.toContain(secret);
    expect(review.payload).not.toHaveProperty("output");
    expect(review.payload).not.toHaveProperty("environment");
  });

  it("keeps Cursor Coding planning in a disposable read-only invocation workspace", async () => {
    const harness = codingCursorHarness({
      mode: "plan",
      results: [completedPlanningResult("# Approved coding plan"), {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Implemented the change.",
          changes: [{ path: "tracked.txt", purpose: "Updates the fixture." }],
          verification: ["tests passed"],
        }),
      }],
    });

    await harness.worker().tick();

    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]!.cwd).toContain(`${join("invocations", "")}`);
    expect(harness.requests[0]!.allowWorkspaceWrites).toBeUndefined();
    expect(harness.prepareCalls).toBe(0);
    const planReview = harness.repo.listReviews(harness.item.id)[0]!;
    harness.repo.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");

    await harness.worker().tick();

    expect(harness.requests[1]).toMatchObject({
      cwd: harness.workspace!.worktreePath,
      allowWorkspaceWrites: true,
    });
  });

  it.each([
    "Repository test command failed",
    "Coding worktree HEAD changed",
    "Changed path escapes the coding worktree",
    "Repository MCP configuration is not allowed for coding work",
  ])("creates no apply review when coding finalization rejects: %s", async (finalizeError) => {
    const harness = codingCursorHarness({ finalizeError });

    await harness.worker().tick();

    expect(harness.finalizeCalls).toBe(1);
    expect(harness.repo.getWorkItem(harness.item.id)?.state).toBe("failed");
    expect(harness.repo.listReviews(harness.item.id)).toEqual([]);
  });

  it("does not launch or review when coding workspace preparation rejects repository MCP", async () => {
    const harness = codingCursorHarness({
      prepareError: "Repository MCP configuration is not allowed for coding work",
    });

    await harness.worker().tick();

    expect(harness.requests).toEqual([]);
    expect(harness.finalizeCalls).toBe(0);
    expect(harness.repo.getWorkItem(harness.item.id)?.state).toBe("failed");
    expect(harness.repo.listReviews(harness.item.id)).toEqual([]);
  });

  it.each([
    { status: "failed", output: "", error: "provider failed", transient: false } as AgentResult,
    { status: "cancelled", output: "" } as AgentResult,
    { status: "completed", output: "not a coding result", artifacts: [] } as AgentResult,
  ])("does not finalize or review an unsuccessful Cursor Coding result", async (result) => {
    const harness = codingCursorHarness({ result });

    await harness.worker().tick();

    expect(harness.finalizeCalls).toBe(0);
    expect(harness.repo.listReviews(harness.item.id)).toEqual([]);
  });

  it("reuses a finalized coding workspace after restart without rerunning Cursor", async () => {
    const harness = codingCursorHarness();
    const originalFinishRun = harness.repo.finishRun.bind(harness.repo);
    let interrupted = false;
    harness.repo.finishRun = (...arguments_) => {
      if (!interrupted) {
        interrupted = true;
        harness.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[0]);
        throw new RunAttemptNotActiveError();
      }
      return originalFinishRun(...arguments_);
    };

    await harness.worker().tick();
    harness.repo.finishRun = originalFinishRun;
    await harness.worker().tick();

    expect(harness.requests).toHaveLength(1);
    expect(harness.prepareCalls).toBe(2);
    expect(harness.finalizeCalls).toBe(2);
    expect(harness.repo.listRuns(harness.item.id)[0]?.errorSummary).toBeUndefined();
    expect(harness.repo.getWorkItem(harness.item.id)?.state).toBe("needs_review");
    expect(harness.repo.listReviews(harness.item.id)).toEqual([
      expect.objectContaining({ action: "git.apply", status: "pending" }),
    ]);
  });

  it("keeps a review-pending coding worktree when cancellation is requested", async () => {
    const harness = codingCursorHarness();
    await harness.worker().tick();
    const run = harness.repo.listRuns(harness.item.id)[0]!;

    expect(await harness.worker().cancel(harness.item.id)).toBe(false);
    expect(harness.repo.getCodingWorkspaceByRun(run.id)?.status).toBe("review_pending");
    expect(harness.repo.listReviews(harness.item.id)).toEqual([
      expect.objectContaining({ action: "git.apply", status: "pending" }),
    ]);
  });

  it("settles an interrupted Git apply only when the reviewed result is already the target HEAD", async () => {
    const harness = codingCursorHarness();
    await harness.worker().tick();
    const review = harness.repo.listReviews(harness.item.id)[0]!;
    const claim = harness.repo.claimGitApplyReview(review.id, review.payloadHash, review.binding).claim;
    const base = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, false);
    harness.repo.markGitApplyMutationStarted(review.id, review.payloadHash, claim.token, base.databaseSnapshot);
    const started = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, true);
    const gitApplyRecovery = {
      async repair() {
        return {
          review: review as typeof review & { runId: string },
          payload: review.payload as never,
          registered: harness.repo.getRegisteredRepository("agentos-test")!,
          databaseSnapshot: started.databaseSnapshot,
        };
      },
      async complete() {},
    };

    expect(await harness.worker({ gitApplyRecovery }).tick()).toBe(true);

    expect(harness.repo.getReview(review.id)?.status).toBe("approved");
    expect(harness.repo.getCodingWorkspaceByRun(review.runId!)?.status).toBe("applied");
    expect(harness.repo.getWorkItem(harness.item.id)?.state).toBe("completed");
    expect(harness.repo.listGitApplyMutationClaims()).toEqual([]);
    expect(harness.retireCalls).toBe(1);
    expect(harness.requests).toHaveLength(1);
  });

  it("retains an uncertain started Git apply claim without repeating the merge", async () => {
    const harness = codingCursorHarness();
    await harness.worker().tick();
    const review = harness.repo.listReviews(harness.item.id)[0]!;
    const claim = harness.repo.claimGitApplyReview(review.id, review.payloadHash, review.binding).claim;
    const base = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, false);
    harness.repo.markGitApplyMutationStarted(review.id, review.payloadHash, claim.token, base.databaseSnapshot);
    let repairs = 0;
    const gitApplyRecovery = {
      async repair(): Promise<never> {
        repairs += 1;
        throw new Error("Git apply mutation outcome is uncertain");
      },
      async complete() {},
    };

    await harness.worker({ gitApplyRecovery }).tick();

    expect(repairs).toBe(1);
    expect(harness.repo.getReview(review.id)?.status).toBe("pending");
    expect(harness.repo.getCodingWorkspaceByRun(review.runId!)?.status).toBe("review_pending");
    expect(harness.repo.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: review.id, token: claim.token }),
    ]);
  });

  it("retries only applied-worktree retirement after restart", async () => {
    const harness = codingCursorHarness();
    await harness.worker().tick();
    const review = harness.repo.listReviews(harness.item.id)[0]!;
    const claim = harness.repo.claimGitApplyReview(review.id, review.payloadHash, review.binding).claim;
    const base = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, false);
    harness.repo.markGitApplyMutationStarted(review.id, review.payloadHash, claim.token, base.databaseSnapshot);
    const started = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, true);
    harness.repo.settleGitApplyReview(
      review.id,
      review.payloadHash,
      claim.token,
      started.databaseSnapshot,
      "test",
      review.binding,
    );

    expect(await harness.worker().tick()).toBe(true);

    expect(harness.retireCalls).toBe(1);
    expect(harness.requests).toHaveLength(1);
    expect(harness.repo.getCodingWorkspaceByRun(review.runId!)?.status).toBe("applied");
  });

  it("releases only a stale unstarted Git apply claim whose review is still pending", async () => {
    const harness = codingCursorHarness();
    await harness.worker().tick();
    const review = harness.repo.listReviews(harness.item.id)[0]!;
    harness.repo.claimGitApplyReview(review.id, review.payloadHash, review.binding);
    harness.database.prepare("UPDATE reviews SET mutation_claimed_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", review.id);
    const gitApplyBindingValidator = {
      async validate() {
        const currentClaim = harness.repo.listGitApplyMutationClaims()[0]!;
        return {
          review: review as typeof review & { runId: string },
          payload: review.payload as never,
          registered: harness.repo.getRegisteredRepository("agentos-test")!,
          databaseSnapshot: harness.repo.requireGitApplyRecoveryClaim(
            review.id,
            review.payloadHash,
            currentClaim.token,
            false,
          ).databaseSnapshot,
        };
      },
    };

    await harness.worker({ timeoutMs: 1, gitApplyBindingValidator }).tick();

    expect(harness.repo.listGitApplyMutationClaims()).toEqual([]);
    expect(harness.repo.getReview(review.id)?.status).toBe("pending");
    expect(harness.repo.getCodingWorkspaceByRun(review.runId!)?.status).toBe("review_pending");
  });

  it.each([false, true])("retains a mismatched Git apply fence with a redacted diagnostic (started=%s)", async (started) => {
    const secret = "recovery-secret-value";
    const harness = codingCursorHarness({ sensitiveValues: [secret] });
    await harness.worker().tick();
    const review = harness.repo.listReviews(harness.item.id)[0]!;
    const claim = harness.repo.claimGitApplyReview(review.id, review.payloadHash, review.binding).claim;
    if (started) {
      const base = harness.repo.requireGitApplyRecoveryClaim(review.id, review.payloadHash, claim.token, false);
      harness.repo.markGitApplyMutationStarted(review.id, review.payloadHash, claim.token, base.databaseSnapshot);
    } else {
      harness.database.prepare("UPDATE reviews SET mutation_claimed_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", review.id);
    }

    await harness.worker({
      timeoutMs: 1,
      gitApplyBindingValidator: { async validate() { throw new Error(`changed ${secret}`); } },
    }).tick();

    expect(harness.repo.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: review.id, token: claim.token }),
    ]);
    const failure = harness.repo.listWorkerFailures().at(-1)!;
    expect(failure.scope).toBe(started ? "git.apply.mutation_recovery" : "git.apply.claim_recovery");
    expect(failure.errorSummary).not.toContain(secret);
  });

  it("blocks a persisted prepared workspace that fails restart verification before Cursor launches", async () => {
    const harness = codingCursorHarness({ prepareError: "Coding worktree HEAD changed" });
    const claim = harness.repo.claimNext({ leaseMs: 1 })!;
    createExistingRunDirectories(harness.directory, claim.run.id);
    harness.repo.createCodingWorkspace({
      runId: claim.run.id,
      workItemId: harness.item.id,
      repositoryId: "agentos-test",
      repositoryIdentity: `sha256:${"a".repeat(64)}`,
      baseRef: "main",
      baseCommit: "b".repeat(40),
      targetBranch: "main",
      branchName: `agentos/${claim.run.id}`,
      worktreePath: join(harness.directory, "runs", claim.run.id, "worktree"),
      status: "prepared",
      createdAt: "2026-08-21T00:00:00.000Z",
      updatedAt: "2026-08-21T00:00:00.000Z",
    });
    harness.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", claim.run.id);

    await harness.worker().tick();

    expect(harness.requests).toEqual([]);
    expect(harness.repo.getCodingWorkspaceByRun(claim.run.id)?.status).toBe("blocked");
  });

  it("keeps the run lease while a slow coding finalizer settles the protected review", async () => {
    let releaseFinalizer!: () => void;
    const finalizerGate = new Promise<void>((resolve) => {
      releaseFinalizer = resolve;
    });
    const harness = codingCursorHarness({
      heartbeatMs: 5,
      leaseMs: 100,
      beforeFinalize: (call) => call === 1 ? finalizerGate : Promise.resolve(),
    });
    const firstTick = harness.worker().tick();
    const deadline = Date.now() + 1_000;
    while (harness.finalizeCalls === 0) {
      if (Date.now() > deadline) throw new Error("Coding finalizer did not start");
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    const leaseExpiresAt = harness.repo.listRuns(harness.item.id)[0]!.leaseExpiresAt!;
    await new Promise<void>((resolve) => setTimeout(
      resolve,
      Math.max(1, Date.parse(leaseExpiresAt) - Date.now() + 10),
    ));

    const secondTickResult = await harness.worker().tick();
    expect(harness.requests).toHaveLength(1);
    expect(harness.finalizeCalls).toBe(1);
    expect(harness.repo.listReviews(harness.item.id)).toEqual([]);
    expect(secondTickResult).toBe(false);

    releaseFinalizer();
    expect(await firstTick).toBe(true);
    expect(harness.requests).toHaveLength(1);
    expect(harness.finalizeCalls).toBe(1);
    expect(harness.repo.listReviews(harness.item.id)).toEqual([
      expect.objectContaining({ action: "git.apply", status: "pending" }),
    ]);
  });

  it("runs a non-coding Cursor invocation in its immutable disposable workspace", async () => {
    const { database, directory } = createStore();
    const profiles = new ProfileRegistry([{
      id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
      providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
      capabilities: ["slack_draft"], classifications: ["internal"], fixtureOnly: false,
    }]);
    const repo = new AgentRepository(database, { profileRegistry: profiles });
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Draft in Cursor",
      workflow: "slack_task",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: "Can we share timing?" }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
      },
      requested_engine: "cursor",
      classification: "internal",
    });
    repo.transition(item.id, "ready");
    let captured: AgentRequest | undefined;
    let entriesBeforeLaunch: string[] = [];
    let manifestAtLaunch: Record<string, unknown> | undefined;
    let packageArtifactExistedAtLaunch = false;
    const adapter: AgentAdapter = {
      id: "cursor_agent_cli",
      name: "cursor",
      availability: async () => ({ status: "ready" }),
      start: async (request) => {
        captured = request;
        entriesBeforeLaunch = readdirSync(request.cwd).toSorted();
        manifestAtLaunch = JSON.parse(readFileSync(join(request.cwd, "agentos-context.json"), "utf8"));
        packageArtifactExistedAtLaunch = repo.listArtifacts(item.id)
          .some(({ kind }) => kind === "agent.invocation_package");
        writeFileSync(join(request.cwd, "result.md"), "Cursor workspace output.\n");
        return {
          status: "completed",
          output: JSON.stringify({
            draft: "The rollout remains on track.",
            channel: "#launch-updates",
            thread_ts: "1723420800.000100",
            curation: { decision: "hold", reason: "Awaiting reviewer approval." },
          }),
          artifacts: [],
        };
      },
    };

    await new Worker(repo, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry([adapter]),
      runtimeDirectory: directory,
    }).tick();

    const run = repo.listRuns(item.id)[0]!;
    const invocation = repo.listAgentInvocations(item.id)[0]!;
    expect(captured).toMatchObject({
      cwd: join(directory, "runs", run.id, "invocations", invocation.id, "workspace"),
    });
    expect(captured!.allowWorkspaceWrites).toBeUndefined();
    expect(entriesBeforeLaunch).toEqual(["agentos-context.json"]);
    expect(packageArtifactExistedAtLaunch).toBe(true);
    expect(manifestAtLaunch).toMatchObject({
      invocation_id: invocation.id,
      workflow_id: "slack_task",
      workflow_version: run.workflowVersion,
      prompt: captured!.prompt,
      pack_contract_sha256: SLACK_TASK_WORKFLOW_PACK.contractHash,
      result_contract_sha256: SLACK_TASK_WORKFLOW_PACK.resultContractFingerprint,
      skill_hashes: [{
        id: "slack_task",
        version: "1.0.0",
        sha256: createHash("sha256").update(SLACK_TASK_WORKFLOW_PACK.rolePrompts.executor).digest("hex"),
        asset_hashes: [],
      }],
      preference_hashes: [],
      approval_constraints: ["slack.post"],
    });
    expect(statSync(join(captured!.cwd, "agentos-context.json")).mode & 0o777).toBe(0o400);
    const packageArtifact = repo.listArtifacts(item.id)
      .find(({ kind }) => kind === "agent.invocation_package")!;
    expect(packageArtifact.metadata).toMatchObject({
      invocation_id: invocation.id,
      bytes: expect.any(Number),
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      prompt_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      skill_hashes: [{
        id: "slack_task",
        version: "1.0.0",
        sha256: createHash("sha256").update(SLACK_TASK_WORKFLOW_PACK.rolePrompts.executor).digest("hex"),
        asset_hashes: [],
      }],
      preference_hashes: [],
    });
    const outputArtifact = repo.listArtifacts(item.id)
      .find(({ kind }) => kind === "agent.workspace_file")!;
    expect(outputArtifact.path).not.toBe(join(captured!.cwd, "result.md"));
    expect(readFileSync(outputArtifact.path, "utf8")).toBe("Cursor workspace output.\n");
    expect(statSync(outputArtifact.path).mode & 0o777).toBe(0o400);
  });

  it.each(["deleted", "replaced", "permissions", "content"] as const)(
    "fails closed when Cursor leaves the immutable manifest %s",
    async (tamper) => {
      const { database, directory } = createStore();
      const profiles = new ProfileRegistry([{
        id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
        providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
        capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
      }]);
      const repo = new AgentRepository(database, { profileRegistry: profiles });
      const item = repo.ingest({
        source: "test",
        source_event_id: crypto.randomUUID(),
        title: "Draft in Cursor",
        workflow: "general",
        mode: "direct",
        payload: { prompt: "Draft in Cursor" },
        requested_engine: "cursor",
        classification: "internal",
      });
      repo.transition(item.id, "ready");
      const adapter: AgentAdapter = {
        id: "cursor_agent_cli",
        name: "cursor",
        availability: async () => ({ status: "ready" }),
        start: async (request) => {
          const manifestPath = join(request.cwd, "agentos-context.json");
          const original = readFileSync(manifestPath);
          writeFileSync(join(request.cwd, "result.md"), "must not be accepted\n");
          if (tamper === "deleted") {
            unlinkSync(manifestPath);
          } else if (tamper === "replaced") {
            unlinkSync(manifestPath);
            writeFileSync(manifestPath, original, { mode: 0o400 });
          } else if (tamper === "permissions") {
            chmodSync(manifestPath, 0o600);
          } else {
            chmodSync(manifestPath, 0o600);
            writeFileSync(manifestPath, "changed manifest");
            chmodSync(manifestPath, 0o400);
          }
          return { status: "completed", output: "cursor output", artifacts: [] };
        },
      };

      await new Worker(repo, {
        profileRegistry: profiles,
        profiles: profiles.profiles,
        adapterRegistry: new AdapterRegistry([adapter]),
        runtimeDirectory: directory,
      }).tick();

      expect(repo.getWorkItem(item.id)?.state).toBe("failed");
      expect(repo.listAgentInvocations(item.id)).toEqual([
        expect.objectContaining({
          status: "finished",
          resultStatus: "failed",
          result: expect.objectContaining({ status: "failed", transient: false }),
        }),
      ]);
      expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).not.toContain("agent.workspace_file");
    },
  );

  it("routes planner and executor through different capability-matched profiles", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-profile-routing-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const profiles = new ProfileRegistry([
      {
        id: "planner_local", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "planner-provider", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "executor_local", version: "1.0.0", adapter: "claude_code_cli",
        providerFamily: "executor-provider", authMode: "subscription", executionLocation: "local",
        capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
      },
    ]);
    const launches: string[] = [];
    const adapters: AgentAdapter[] = [
      {
        id: "codex_cli", name: "codex", availability: async () => ({ status: "ready" }),
        start: async () => {
          expect(repo.listAgentInvocations(item.id).at(-1)).toMatchObject({
            role: "planner", status: "running",
          });
          launches.push("planner");
          return completedPlanningResult("# Routed plan");
        },
      },
      {
        id: "claude_code_cli", name: "claude", availability: async () => ({ status: "ready" }),
        start: async () => {
          expect(repo.listAgentInvocations(item.id).at(-1)).toMatchObject({
            role: "executor", status: "running",
          });
          launches.push("executor");
          return { status: "completed", output: "routed", artifacts: [] };
        },
      },
    ];
    const repo = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const item = repo.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Route roles",
      workflow: "general", mode: "plan", yolo: false, classification: "internal",
      payload: { prompt: "Route roles" },
    });
    repo.transition(item.id, "ready");
    const worker = new Worker(repo, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry(adapters),
      runtimeDirectory: directory,
    });

    await worker.tick();
    const review = repo.listReviews(item.id)[0]!;
    repo.approvePlanReview(review.id, review.payloadHash);
    await worker.tick();

    expect(launches).toEqual(["planner", "executor"]);
    expect(repo.listAgentInvocations(item.id).map(({ role, profileId, resultStatus }) => ({
      role, profileId, resultStatus,
    }))).toEqual([
      { role: "planner", profileId: "planner_local", resultStatus: "completed" },
      { role: "executor", profileId: "executor_local", resultStatus: "completed" },
    ]);
  });

  it("blocks an unavailable explicit profile before launch and records the selection failure", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-profile-unavailable-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const profiles = new ProfileRegistry([{
      id: "codex_local", version: "1.0.0", adapter: "codex_cli",
      providerFamily: "openai", authMode: "subscription", executionLocation: "local",
      capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
    }]);
    let launches = 0;
    const adapter: AgentAdapter = {
      id: "codex_cli", name: "codex",
      availability: async () => ({ status: "unavailable", reason: "not signed in" }),
      start: async () => {
        launches += 1;
        return { status: "completed", output: "must not launch", artifacts: [] };
      },
    };
    const repo = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const item = repo.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Strict preference",
      workflow: "general", classification: "internal", mode: "direct",
      requested_engine: "codex", payload: {},
    });
    repo.transition(item.id, "ready");

    await new Worker(repo, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry([adapter]),
      runtimeDirectory: directory,
    }).tick();

    expect(launches).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("blocked");
    expect(repo.listAgentInvocations(item.id)).toEqual([]);
    expect(repo.events(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "agent.profile_selection_failed",
        data: {
          stage_key: "execute",
          role: "executor",
          code: "requested_engine_unavailable",
          requested_engine: "codex",
        },
      }),
    ]));
  });

  it("settles a malformed adapter result as a failed invocation", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        return {} as AgentResult;
      },
    };

    await new Worker(repo, { adapters: [adapter] }).tick();

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        status: "finished",
        resultStatus: "failed",
        errorSummary: "Agent adapter returned a malformed result",
      }),
    ]);
  });

  it("settles malformed optional result fields without leaving an open invocation", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        return {
          status: "completed",
          output: "invalid",
          artifacts: [],
          diagnostics: "not-an-array",
        } as unknown as AgentResult;
      },
    };

    await new Worker(repo, { adapters: [adapter] }).tick();

    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({ status: "finished", resultStatus: "failed" }),
    ]);
    expect(repo.listAgentInvocations(item.id).some(({ status }) => status === "running")).toBe(false);
  });

  it("settles an invalid needs-input result as failed without persisting a poison checkpoint", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        return {
          status: "needs_input",
          questions: [
            { id: "scope", prompt: "Which scope?" },
            { id: "scope", prompt: "Which repository?" },
          ],
          reason: "Scope is required.",
          suggestedAssumptions: [],
        };
      },
    };

    await expect(new Worker(repo, { adapters: [adapter] }).tick()).resolves.toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listHumanGates(item.id)).toEqual([]);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        status: "finished",
        resultStatus: "failed",
        result: expect.objectContaining({
          status: "failed",
          error: "Agent adapter returned a malformed result",
        }),
      }),
    ]);
  });

  it("downgrades a post-redaction question collision to a settled failed checkpoint", async () => {
    const { repo } = createStore(["opaque-one", "opaque-two"]);
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        return {
          status: "needs_input",
          questions: [
            { id: "opaque-one", prompt: "First question?" },
            { id: "opaque-two", prompt: "Second question?" },
          ],
          reason: "Both answers are required.",
          suggestedAssumptions: [],
        };
      },
    };

    await expect(new Worker(repo, { adapters: [adapter] }).tick()).resolves.toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listHumanGates(item.id)).toEqual([]);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        status: "finished",
        resultStatus: "failed",
        result: expect.objectContaining({
          status: "failed",
          error: "Agent result was invalid after redaction",
          transient: false,
        }),
      }),
    ]);
  });

  it.each([
    { thrown: "   ", expected: "Agent invocation failed" },
    { thrown: "x".repeat(4_001), expected: "x".repeat(4_000) },
    { thrown: `${" ".repeat(4_000)}x`, expected: "x" },
  ])("settles a non-canonical thrown adapter error as a bounded failed checkpoint", async ({
    thrown,
    expected,
  }) => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        throw new Error(thrown);
      },
    };

    await expect(new Worker(repo, { adapters: [adapter] }).tick()).resolves.toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        status: "finished",
        resultStatus: "failed",
        result: expect.objectContaining({ status: "failed", error: expected }),
      }),
    ]);
  });

  it("settles a thrown sensitive error as a redacted canonical checkpoint", async () => {
    const { repo } = createStore(["opaque-thrown-secret"]);
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        throw new Error("opaque-thrown-secret");
      },
    };

    await new Worker(repo, { adapters: [adapter] }).tick();

    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        status: "finished",
        resultStatus: "failed",
        result: expect.objectContaining({ status: "failed", error: "[REDACTED]" }),
      }),
    ]);
  });

  it("records an unversioned provider attempt through a synthetic execution stage", async () => {
    const { repo, database } = createStore();
    const item = repo.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Research",
      workflow: "research", payload: { prompt: "Research" }, requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const claimNext = repo.claimNext.bind(repo);
    repo.claimNext = (options) => {
      const claim = claimNext(options);
      if (claim === undefined) return undefined;
      database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(claim.run.id);
      database.prepare(`
        UPDATE runs
        SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
            policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
        WHERE id = ?
      `).run(claim.run.id);
      return {
        workItem: repo.getWorkItem(claim.workItem.id)!,
        run: repo.listRuns(claim.workItem.id)[0]!,
      };
    };

    await new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", output: "researched", artifacts: [] }])],
    }).tick();

    const run = repo.listRuns(item.id)[0]!;
    expect(repo.listRunStages(run.id)).toEqual([
      expect.objectContaining({ stageKey: "execute", kind: "agent", status: "passed" }),
    ]);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({ stageKey: "execute", role: "executor", resultStatus: "completed" }),
    ]);
  });

  it("does not launch after cancellation wins between invocation start and adapter launch", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    let launches = 0;
    let worker: Worker;
    const originalStart = repo.startAgentInvocation.bind(repo);
    repo.startAgentInvocation = (...args) => {
      const invocation = originalStart(...args);
      void worker.stop();
      return invocation;
    };
    cleanups.push(() => { repo.startAgentInvocation = originalStart; });
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        launches += 1;
        return { status: "completed", output: "must not launch", artifacts: [] };
      },
    };

    worker = new Worker(repo, { adapters: [adapter] });
    await worker.tick();

    expect(launches).toBe(0);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({ status: "finished", resultStatus: "cancelled" }),
    ]);
  });

  it("recovers a completed planner checkpoint without relaunching", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueueMode(repo, "plan");
    const claimedAt = new Date("2026-08-11T12:00:00.000Z");
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running", {}, claimedAt);
    const invocation = repo.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "plan",
      role: "planner",
      resolvedProfile: resolvedFakeProfile(["planning"]),
    }, claimedAt);
    const checkpoint = completedPlanningResult("# Checkpointed plan");
    repo.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: checkpoint,
    }, claimedAt);
    createExistingRunDirectories(directory, claim.run.id);
    const adapter = new StubAdapter([completedPlanningResult("# Duplicate plan")]);

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.calls).toBe(0);
    expect(repo.listReviews(item.id)[0]).toMatchObject({ action: "agent.plan" });
    expect(readFileSync(repo.listArtifacts(item.id)[0]!.path, "utf8")).toBe("# Checkpointed plan");
  });

  it("recovers a completed executor checkpoint without relaunching", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date("2026-08-11T12:00:00.000Z");
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running", {}, claimedAt);
    const invocation = repo.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: resolvedFakeProfile(["execution"]),
    }, claimedAt);
    repo.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: "checkpointed output", artifacts: [] },
    }, claimedAt);
    database.prepare("UPDATE agent_invocations SET profile_json = NULL WHERE id = ?").run(invocation.id);
    createExistingRunDirectories(directory, claim.run.id);
    const adapter = new StubAdapter([{ status: "completed", output: "duplicate", artifacts: [] }]);

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.calls).toBe(0);
    expect(repo.listReviews(item.id)[0]).toMatchObject({
      action: "agent.output",
      payload: { output: "checkpointed output", exit_code: null },
    });
  });

  it("recovers a completed checkpoint after its historical profile is removed", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date("2026-08-11T12:00:00.000Z");
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running", {}, claimedAt);
    const invocation = repo.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: resolvedFakeProfile(["execution"]),
    }, claimedAt);
    repo.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: "historical checkpoint", artifacts: [] },
    }, claimedAt);
    createExistingRunDirectories(directory, claim.run.id);
    const adapter = new StubAdapter([{ status: "completed", output: "must not relaunch", artifacts: [] }]);
    const replacementProfiles = new ProfileRegistry([{
      id: "replacement_fake",
      version: "2.0.0",
      adapter: "fake",
      providerFamily: "test",
      authMode: "none",
      executionLocation: "local",
      capabilities: ["execution"],
      classifications: ["internal"],
      fixtureOnly: true,
    }]);

    await new Worker(repo, {
      adapters: [adapter],
      profileRegistry: replacementProfiles,
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listReviews(item.id)[0]).toMatchObject({
      action: "agent.output",
      payload: { output: "historical checkpoint", exit_code: null },
    });
  });

  it("recovers a second needs-input checkpoint after one answered clarification without relaunching", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    await new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "first", prompt: "First clarification?" }],
        reason: "First answer required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    }).tick();
    const firstGate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(firstGate.id, firstGate.requestHash, "first answer");
    const checkpointAt = new Date("2026-08-11T12:00:00.000Z");
    const continuation = repo.claimInputContinuation({ leaseMs: 1, now: checkpointAt })!;
    repo.continueRunStageAfterInput(
      continuation.run.id,
      continuation.run.attemptToken,
      "execute",
      firstGate.id,
      checkpointAt,
    );
    const secondResult: AgentResult = {
      status: "needs_input",
      questions: [{ id: "second", prompt: "Second clarification?" }],
      reason: "Second answer required.",
      suggestedAssumptions: ["Use the default"],
    };
    const invocation = repo.startAgentInvocation(
      continuation.run.id,
      continuation.run.attemptToken,
      {
        workItemId: item.id,
        stageKey: "execute",
        role: "executor",
        resolvedProfile: resolvedFakeProfile(["execution"]),
      },
      checkpointAt,
    );
    repo.finishAgentInvocation(
      invocation.id,
      continuation.run.id,
      continuation.run.attemptToken,
      { status: "needs_input", result: secondResult },
      checkpointAt,
    );
    const adapter = new StubAdapter([{ status: "completed", output: "must not relaunch", artifacts: [] }]);

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repo.listHumanGates(item.id).map(({ round, status, request }) => ({
      round, status, reason: request.reason,
    }))).toEqual([
      { round: 1, status: "responded", reason: "First answer required." },
      { round: 2, status: "pending", reason: "Second answer required." },
    ]);
    expect(repo.listAgentInvocations(item.id)).toHaveLength(2);
  });

  it("claims a ready item and persists a redacted reviewable result", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "completed", artifacts: [],
        output: "token ghp_secret",
        exitCode: 0,
        diagnostics: ["malformed ghp_diagnostic"],
      }])],
    });

    expect(await worker.tick()).toBe(true);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.finished");
    expect(repo.events(item.id).some((event) => JSON.stringify(event.data).includes("ghp_secret"))).toBe(false);
    const finished = repo.events(item.id).find((event) => event.type === "run.finished");
    expect(finished?.data).toMatchObject({ error_summary: "[REDACTED]" });
    expect(repo.listReviews(item.id)).toEqual([
      expect.objectContaining({
        runId: repo.listRuns(item.id)[0]?.id,
        action: "agent.output",
        payloadHash: "sha256:12a3da2496195b7aebcfffa2f2975a55aea7e863bcbe7ebbb33d858da2088d5a",
        payload: { output: "[REDACTED]", exit_code: 0 },
        status: "pending",
      }),
    ]);
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "waiting_for_human" },
    ]);
    expect(repo.events(item.id).map((event) => event.type)).toEqual([
      "work.ingested",
      "work.transitioned",
      "run.claimed",
      "stage.transitioned",
      "stage.transitioned",
      "stage.transitioned",
      "stage.transitioned",
      "stage.transitioned",
      "run.finished",
      "review.requested",
      "artifact.created",
    ]);
  });

  it("parks a plan, resumes the same run after approval, and creates output review", async () => {
    const { repo, directory } = createStore();
    const item = enqueueMode(repo, "plan");
    const adapter = new RecordingFakeAdapter([
      completedPlanningResult("# Approved worker plan"),
      { status: "completed", artifacts: [], output: "planned output", exitCode: 0 },
    ]);
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker.tick();
    const run = repo.listRuns(item.id)[0]!;
    const planReview = repo.listReviews(item.id)[0]!;
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(planReview.action).toBe("agent.plan");
    expect(repo.listArtifacts(item.id)).toHaveLength(1);
    expect(adapter.prompts).toHaveLength(1);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        stageKey: "plan", role: "planner", sequence: 1,
        status: "finished", resultStatus: "completed",
      }),
    ]);
    const waitingRestart = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
    expect(await waitingRestart.tick()).toBe(false);
    expect(adapter.prompts).toHaveLength(1);

    repo.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");
    const fresh = enqueue(repo);
    const approvedRestart = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
    await approvedRestart.tick();

    expect(repo.listRuns(item.id)).toHaveLength(1);
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      id: run.id,
      attemptNumber: run.attemptNumber,
      status: "completed",
      leaseExpiresAt: undefined,
    });
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.getWorkItem(fresh.id)?.state).toBe("ready");
    expect(repo.listReviews(item.id).map(({ action }) => action)).toEqual([
      "agent.plan",
      "agent.output",
    ]);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual([
      "agent.plan",
      "agent.final_text",
    ]);
    expect(adapter.prompts).toHaveLength(2);
    expect(adapter.prompts[1]).toContain("## Approved plan\n# Approved worker plan");
    expect(repo.listAgentInvocations(item.id).map(({ stageKey, role, sequence, resultStatus }) => ({
      stageKey, role, sequence, resultStatus,
    }))).toEqual([
      { stageKey: "plan", role: "planner", sequence: 1, resultStatus: "completed" },
      { stageKey: "execute", role: "executor", sequence: 1, resultStatus: "completed" },
    ]);
  });

  it("uses YOLO for direct execution without bypassing a protected-action review", async () => {
    const { repo, directory } = createStore();
    const item = enqueueMode(repo, "plan", true);
    const protectedAction = { kind: "github.push", project: "AgentOS", workflow: "general" as const };
    const protectedPayload = { repository: "AgentOS", branch: "main", commit: "abc123" };
    expect(decideSideEffect(protectedAction)).toEqual({ approval: "review" });
    const protectedReview = repo.createReview(item.id, {
      action: protectedAction.kind,
      payload: protectedPayload,
      payloadHash: repo.reviewPayloadHash(protectedPayload),
    });
    const adapter = new RecordingFakeAdapter([
      { status: "completed", artifacts: [], output: "fast output", exitCode: 0 },
    ]);
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker.tick();

    expect(adapter.prompts).toHaveLength(1);
    expect(adapter.prompts[0]).not.toContain("planning invocation");
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listReviews(item.id)).toEqual([protectedReview]);
    expect(repo.getReview(protectedReview.id)?.status).toBe("pending");
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual(["agent.final_text"]);
  });

  it("recovers a plan file after a crash before artifact insertion", async () => {
    const { repo, directory } = createStore();
    const item = enqueueMode(repo, "plan");
    const claimedAt = new Date(Date.now() - 2_000);
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running", {}, claimedAt);
    createExistingRunDirectories(directory, claim.run.id);
    const path = join(directory, "runs", claim.run.id, "plans", "round-1", "plan.md");
    mkdirSync(join(directory, "runs", claim.run.id, "plans", "round-1"), {
      recursive: true,
      mode: 0o700,
    });
    const plan = "# Restart-safe plan";
    writeFileSync(path, plan, { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o400);
    const hash = createHash("sha256").update(plan).digest("hex");
    expect(repo.listArtifacts(item.id)).toEqual([]);
    const adapter = new StubAdapter([
      completedPlanningResult("# Must not replace checkpoint"),
    ]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    expect(await worker.tick()).toBe(true);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      id: claim.run.id,
      attemptNumber: claim.run.attemptNumber,
      status: "running",
      leaseExpiresAt: undefined,
    });
    expect(repo.listReviews(item.id)[0]).toMatchObject({
      action: "agent.plan",
      payload: { artifact_sha256: hash },
    });
    expect(repo.listArtifacts(item.id)).toEqual([
      expect.objectContaining({ kind: "agent.plan", path }),
    ]);
  });

  it("does not repeat passed planning stages after a restart during execution", async () => {
    const { repo, directory } = createStore();
    const item = enqueueMode(repo, "plan");
    const planningWorker = new Worker(repo, {
      adapters: [new RecordingFakeAdapter([completedPlanningResult("# Durable plan")])],
      runtimeDirectory: directory,
    });
    await planningWorker.tick();
    const review = repo.listReviews(item.id)[0]!;
    repo.approvePlanReview(review.id, review.payloadHash);
    const claimedAt = new Date(Date.now() - 2_000);
    const continued = repo.claimPlanContinuation({ leaseMs: 1_000, now: claimedAt })!;
    repo.transitionRunStage(
      continued.run.id,
      continued.run.attemptToken,
      "execute",
      "running",
      {},
      claimedAt,
    );
    const adapter = new StubAdapter([
      { status: "completed", artifacts: [], output: "must not repeat", exitCode: 0 },
    ]);
    const restarted = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    expect(await restarted.tick()).toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: continued.run.id,
        attemptNumber: continued.run.attemptNumber,
        status: "failed",
        errorSummary: "Stage attempt limit reached: execute",
      }),
    ]);
    expect(repo.listRunStages(continued.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "plan_review", status: "passed" },
      { stageKey: "execute", status: "failed" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it.each(["agent.plan", "agent.output"] as const)(
    "cancels a waiting %s gate without deleting completed artifacts",
    async (action) => {
      const { repo, directory } = createStore();
      const item = action === "agent.plan" ? enqueueMode(repo, "plan") : enqueue(repo);
      const adapter = new RecordingFakeAdapter([
        action === "agent.plan"
          ? completedPlanningResult("# Cancelled plan")
          : { status: "completed", artifacts: [], output: "cancelled output", exitCode: 0 },
      ]);
      const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
      await worker.tick();
      const artifacts = repo.listArtifacts(item.id);

      expect(repo.listReviews(item.id)[0]?.action).toBe(action);
      expect(await worker.cancel(item.id)).toBe(true);

      expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
      expect(repo.listRuns(item.id)[0]?.status).toBe("cancelled");
      expect(repo.listArtifacts(item.id)).toEqual(artifacts);
    },
  );

  it("validates deliberate YOLO Coding output through the V4 pack contract", async () => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Implement deliberate YOLO change",
      workflow: "coding",
      mode: "deliberate",
      yolo: true,
      payload: {
        instructions: "Implement the approved change.",
        repository_id: "agentos-service",
        base_ref: "main",
        repository: "agentos/service",
        relevant_specs: ["docs/api.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({ summary: "Malformed", changes: [], verification: [], unexpected: true }),
    }]);

    await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick();

    expect(repo.listRuns(item.id)[0]).toMatchObject({ workflowVersion: "4.0.0", resolvedMode: "direct" });
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
  });

  it("uses the Coding V4 pack for a non-YOLO deliberate selection", async () => {
    const { database, directory } = createStore();
    const profiles = new ProfileRegistry([
      {
        id: "coding_planner_a", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "planner-a", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "coding_planner_b", version: "1.0.0", adapter: "claude_code_cli",
        providerFamily: "planner-b", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "coding_synthesizer", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "synthesis", authMode: "subscription", executionLocation: "local",
        capabilities: ["synthesis"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "coding_executor", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "coding", authMode: "subscription", executionLocation: "local",
        capabilities: ["coding"], classifications: ["internal"], fixtureOnly: false,
      },
    ]);
    const repo = new AgentRepository(database, { profileRegistry: profiles });
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Implement deliberate Coding change",
      workflow: "coding",
      mode: "deliberate",
      payload: {
        instructions: "Implement the approved change.",
        repository_id: "agentos-service",
        base_ref: "main",
        repository: "agentos/service",
        relevant_specs: ["docs/api.md"],
      },
    });
    repo.transition(item.id, "ready");
    const codexResults: AgentResult[] = [
      completedPlanningResult("# Candidate A"),
      completedPlanningResult("# Approved Coding plan"),
      {
        status: "completed", artifacts: [], output: JSON.stringify({
          summary: "Implemented.", changes: [], verification: ["npm test"],
        }),
      },
    ];
    const worker = () => new Worker(repo, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry([
        {
          id: "codex_cli", name: "codex", availability: async () => ({ status: "ready" }),
          start: async () => codexResults.shift()!,
        },
        {
          id: "claude_code_cli", name: "claude", availability: async () => ({ status: "ready" }),
          start: async () => completedPlanningResult("# Candidate B"),
        },
      ]),
      runtimeDirectory: directory,
    });

    await worker().tick();
    const run = repo.listRuns(item.id)[0]!;
    expect(run).toMatchObject({ workflowVersion: "4.0.0", selectedMode: "deliberate", resolvedMode: "deliberate" });
    expect(repo.listAgentInvocations(item.id).map(({ role, providerFamily }) => ({ role, providerFamily }))).toEqual([
      { role: "planner", providerFamily: "planner-a" },
      { role: "planner", providerFamily: "planner-b" },
      { role: "synthesizer", providerFamily: "synthesis" },
    ]);
    const planReview = repo.listReviews(item.id)[0]!;
    repo.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");
    await worker().tick();

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listArtifacts(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "coding.result" }),
    ]));
  });

  it("keeps completed Presentation planner, synthesis, and output-review checkpoints recoverable", async () => {
    const presentationSecret = "presentation-source-secret";
    const { database, directory } = createStore([presentationSecret]);
    const profiles = new ProfileRegistry([
      {
        id: "presentation_planner_a", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "planner-a", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "presentation_planner_b", version: "1.0.0", adapter: "claude_code_cli",
        providerFamily: "planner-b", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "presentation_synthesizer", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "synthesis", authMode: "subscription", executionLocation: "local",
        capabilities: ["synthesis"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "presentation_executor", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "presentation", authMode: "subscription", executionLocation: "local",
        capabilities: ["presentation"], classifications: ["internal"], fixtureOnly: false,
      },
    ]);
    const profileRepository = new AgentRepository(database, {
      profileRegistry: profiles,
      sensitiveValues: [presentationSecret],
    });
    const item = profileRepository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Create launch strategy presentation",
      workflow: "presentation",
      payload: {
        instructions: "Prepare a deck specification only.",
        work_item: "Present the launch strategy.",
        source_material: [`unique-presentation-source-snapshot ${presentationSecret}`],
        brand_guidance: "Use the approved executive narrative.",
      },
    });
    profileRepository.transition(item.id, "ready");
    const codexResults: AgentResult[] = [
      completedPlanningResult("# Candidate A"),
      completedPlanningResult("# Approved presentation narrative"),
      {
        status: "completed", artifacts: [], output: JSON.stringify({
          title: "Launch Strategy",
          slides: [{
            title: "Status",
            body: [`Launch remains on schedule. ${presentationSecret}`],
            speaker_notes: "State the decision needed.",
          }],
          review_checklist: ["Verify source claims."],
        }),
      },
    ];
    const codexPrompts: string[] = [];
    const worker = () => new Worker(profileRepository, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry([
        {
          id: "codex_cli", name: "codex", availability: async () => ({ status: "ready" }),
          start: async ({ prompt }) => {
            codexPrompts.push(prompt);
            return codexResults.shift()!;
          },
        },
        {
          id: "claude_code_cli", name: "claude", availability: async () => ({ status: "ready" }),
          start: async () => completedPlanningResult("# Candidate B"),
        },
      ]),
      runtimeDirectory: directory,
      heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    });

    const originalFinishInvocation = profileRepository.finishAgentInvocation.bind(profileRepository);
    let crashStage: "plan" | "synthesis" | undefined = "plan";
    profileRepository.finishAgentInvocation = (...arguments_) => {
      const settled = originalFinishInvocation(...arguments_);
      const invocation = profileRepository.listAgentInvocations(item.id).find(({ id }) => id === arguments_[0]);
      if (crashStage === invocation?.stageKey && settled.result?.status === "completed") {
        crashStage = crashStage === "plan" ? "synthesis" : undefined;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[1]);
        throw new RunAttemptNotActiveError();
      }
      return settled;
    };

    await worker().tick();
    const run = profileRepository.listRuns(item.id)[0]!;
    expect(run).toMatchObject({ workflowVersion: "1.0.0", resolvedMode: "deliberate" });
    expect(profileRepository.listAgentInvocations(item.id).map(({ role, providerFamily }) => ({ role, providerFamily }))).toEqual([
      { role: "planner", providerFamily: "planner-a" },
    ]);
    expect(codexPrompts).toHaveLength(1);
    expect(profileRepository.listArtifacts(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "workflow.pack_context" }),
    ]));

    await worker().tick();
    expect(profileRepository.listAgentInvocations(item.id).map(({ role, providerFamily }) => ({ role, providerFamily }))).toEqual([
      { role: "planner", providerFamily: "planner-a" },
      { role: "planner", providerFamily: "planner-b" },
      { role: "synthesizer", providerFamily: "synthesis" },
    ]);
    expect(codexPrompts).toHaveLength(2);

    await worker().tick();
    profileRepository.finishAgentInvocation = originalFinishInvocation;
    expect(profileRepository.listAgentInvocations(item.id)).toHaveLength(3);
    const runDirectory = join(directory, "runs", run.id);
    const context = loadWorkflowPackContext(item, runDirectory, profileRepository);
    expect(context.selectedSources).toEqual([
      expect.objectContaining({ source: "work_item" }),
      expect.objectContaining({
        source: "source_material",
        sha256: createHash("sha256").update(JSON.stringify([
          "unique-presentation-source-snapshot [REDACTED]",
        ])).digest("hex"),
      }),
      expect.objectContaining({ source: "brand_guidance" }),
    ]);
    expect(context.prompt).toContain("unique-presentation-source-snapshot [REDACTED]");
    expect(context.prompt).not.toContain(presentationSecret);
    const contextArtifact = profileRepository.listArtifacts(item.id)
      .find(({ kind }) => kind === "workflow.pack_context")!;
    expect(contextArtifact).toMatchObject({
      runId: run.id,
      metadata: {
        sha256: context.manifestSha256,
        sources: context.selectedSources,
      },
    });
    const planReview = profileRepository.listReviews(item.id)[0]!;
    profileRepository.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");
    await worker().tick();

    const execution = profileRepository.listAgentInvocations(item.id).find(({ stageKey }) => stageKey === "execute")!;
    const deckArtifact = profileRepository.listArtifacts(item.id).find(({ kind }) => kind === "presentation.deck_spec")!;
    const outputReview = profileRepository.listReviews(item.id).find(({ action }) => action === "agent.output")!;
    const redactedOutput = JSON.stringify({
      title: "Launch Strategy",
      slides: [{
        title: "Status",
        body: ["Launch remains on schedule. [REDACTED]"],
        speaker_notes: "State the decision needed.",
      }],
      review_checklist: ["Verify source claims."],
    });
    expect(deckArtifact).toMatchObject({
      runId: run.id,
      metadata: {
        run_id: run.id,
        execution_invocation_id: execution.id,
        output_sha256: createHash("sha256").update(redactedOutput).digest("hex"),
      },
    });
    expect(readFileSync(deckArtifact.path, "utf8")).not.toContain(presentationSecret);
    expect(outputReview.payload).toMatchObject({
      output: redactedOutput,
      workflow_pack_result: {
        invocation_id: execution.id,
        output_sha256: createHash("sha256").update(redactedOutput).digest("hex"),
      },
    });
    profileRepository.resolveReview(outputReview.id, "approved", outputReview.payloadHash, "reviewer");
    expect(profileRepository.getWorkItem(item.id)?.state).toBe("completed");
  });

  it("recovers an approved Strategy plan into one immutable memo and output review", async () => {
    const strategySecret = "strategy-evidence-secret";
    const { database, directory } = createStore([strategySecret]);
    const profiles = new ProfileRegistry([
      {
        id: "strategy_planner_a", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "planner-a", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "strategy_planner_b", version: "1.0.0", adapter: "claude_code_cli",
        providerFamily: "planner-b", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "strategy_synthesizer", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "synthesis", authMode: "subscription", executionLocation: "local",
        capabilities: ["synthesis"], classifications: ["internal"], fixtureOnly: false,
      },
      {
        id: "strategy_executor", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "strategy", authMode: "subscription", executionLocation: "local",
        capabilities: ["strategy"], classifications: ["internal"], fixtureOnly: false,
      },
    ]);
    const profileRepository = new AgentRepository(database, {
      profileRegistry: profiles,
      sensitiveValues: [strategySecret],
    });
    const item = profileRepository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recommend a launch strategy",
      workflow: "strategy",
      payload: {
        instructions: "Prepare a reviewable recommendation only.",
        work_item: "Recommend a launch strategy for leadership review.",
        objectives: ["Meet the September target."],
        constraints: ["Do not commit externally."],
        evidence: [`Migration readiness is the delivery risk. ${strategySecret}`],
      },
    });
    profileRepository.transition(item.id, "ready");
    const codexResults: AgentResult[] = [
      completedPlanningResult("# Candidate A"),
      completedPlanningResult("# Approved Strategy plan\nUse a staged September launch."),
      {
        status: "completed", artifacts: [], output: JSON.stringify({
          recommendation: "Launch in September with staged migration.",
          options: [{ name: "Staged September launch", tradeoffs: ["Requires weekly risk review."] }],
          assumptions: ["Readiness can be validated before the review."],
          next_steps: ["Review the recommendation with leadership."],
        }),
      },
    ];
    const prompts: string[] = [];
    const worker = () => new Worker(profileRepository, {
      profileRegistry: profiles,
      profiles: profiles.profiles,
      adapterRegistry: new AdapterRegistry([
        {
          id: "codex_cli", name: "codex", availability: async () => ({ status: "ready" }),
          start: async ({ prompt }) => {
            prompts.push(prompt);
            return codexResults.shift()!;
          },
        },
        {
          id: "claude_code_cli", name: "claude", availability: async () => ({ status: "ready" }),
          start: async () => completedPlanningResult("# Candidate B"),
        },
      ]),
      runtimeDirectory: directory,
    });

    await worker().tick();
    const run = profileRepository.listRuns(item.id)[0]!;
    const planReview = profileRepository.listReviews(item.id)[0]!;
    expect(profileRepository.listAgentInvocations(item.id).map(({ role, providerFamily }) => ({ role, providerFamily }))).toEqual([
      { role: "planner", providerFamily: "planner-a" },
      { role: "planner", providerFamily: "planner-b" },
      { role: "synthesizer", providerFamily: "synthesis" },
    ]);
    profileRepository.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");

    await worker().tick();
    await worker().tick();

    expect(run).toMatchObject({ workflowVersion: "1.0.0", resolvedMode: "deliberate" });
    expect(prompts.at(-1)).toContain("# Approved Strategy plan\nUse a staged September launch.");
    expect(prompts.at(-1)).not.toContain(strategySecret);
    const execution = profileRepository.listAgentInvocations(item.id).find(({ stageKey }) => stageKey === "execute")!;
    const memo = profileRepository.listArtifacts(item.id).filter(({ kind }) => kind === "strategy.memo");
    const outputReviews = profileRepository.listReviews(item.id).filter(({ action }) => action === "agent.output");
    const redactedOutput = JSON.stringify({
      recommendation: "Launch in September with staged migration.",
      options: [{ name: "Staged September launch", tradeoffs: ["Requires weekly risk review."] }],
      assumptions: ["Readiness can be validated before the review."],
      next_steps: ["Review the recommendation with leadership."],
    });

    expect(memo).toHaveLength(1);
    expect(memo[0]).toMatchObject({
      runId: run.id,
      metadata: {
        run_id: run.id,
        execution_invocation_id: execution.id,
        output_sha256: createHash("sha256").update(redactedOutput).digest("hex"),
      },
    });
    expect(readFileSync(memo[0]!.path, "utf8")).not.toContain(strategySecret);
    expect(outputReviews).toHaveLength(1);
    expect(outputReviews[0]!.payload).toMatchObject({
      output: redactedOutput,
      workflow_pack_result: {
        invocation_id: execution.id,
        output_sha256: createHash("sha256").update(redactedOutput).digest("hex"),
      },
    });
  });

  it("executes Coding through the current direct compatibility path", async () => {
    const repo = createRepository();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Fix the test",
      workflow: "coding",
      mode: "direct",
      yolo: false,
      payload: {
        instructions: "Fix the test",
        repository_id: "agentos-tests",
        base_ref: "main",
        repository: "agentos/tests",
        relevant_specs: ["docs/tests.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Fixed the test.",
          changes: [{ path: "tests/example.test.ts", purpose: "Fixes the test." }],
          verification: ["npm test"],
        }),
        exitCode: 0,
      }])],
    });

    expect(await worker.tick()).toBe(true);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "synthesis", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "waiting_for_human" },
    ]);
  });

  it("executes an agent-selected direct Coding decision with frozen skipped synthesis", async () => {
    const repo = createRepository();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Select the Coding path",
      workflow: "coding",
      mode: "agent_selected",
      yolo: false,
      payload: {
        instructions: "Implement the selected change.",
        repository_id: "agentos-tests",
        base_ref: "main",
        repository: "agentos/tests",
        relevant_specs: ["docs/tests.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({ decision: "direct" }),
    }, {
      status: "completed",
      artifacts: [],
      output: JSON.stringify({
        summary: "Implemented the selected change.",
        changes: [{ path: "tests/example.test.ts", purpose: "Covers the selected path." }],
        verification: ["npm test"],
      }),
    }]);

    await new Worker(repo, { adapters: [adapter] }).tick();

    expect(adapter.prompts).toHaveLength(2);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "passed" },
      { stageKey: "synthesis", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "waiting_for_human" },
    ]);
  });

  it("continues Coding direct execution after requested input", async () => {
    const repo = createRepository();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Fix the test",
      workflow: "coding",
      mode: "direct",
      yolo: false,
      payload: {
        instructions: "Fix the test",
        repository_id: "agentos-tests",
        base_ref: "main",
        repository: "agentos/tests",
        relevant_specs: ["docs/tests.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which test?" }],
        reason: "The target is ambiguous.",
        suggestedAssumptions: [],
      }, {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Fixed the test.",
          changes: [{ path: "tests/example.test.ts", purpose: "Fixes the test." }],
          verification: ["npm test"],
        }),
        exitCode: 0,
      }])],
    });

    expect(await worker.tick()).toBe(true);
    const gate = repo.listHumanGates(item.id)[0]!;
    expect(gate).toMatchObject({ stageKey: "execute", status: "pending" });
    repo.respondToInputGate(gate.id, gate.requestHash, "the unit test");
    expect(await worker.tick()).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "synthesis", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "waiting_for_human" },
    ]);
  });

  it("binds the Coding pack result and output review to the completed execution invocation", async () => {
    const { repo, database, directory } = createStore(["pack-secret"]);
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Implement approved change",
      workflow: "coding",
      mode: "plan",
      payload: {
        instructions: "Implement the approved change.",
        repository_id: "agentos-service",
        base_ref: "main",
        repository: "agentos/service Authorization: Bearer pack-secret",
        relevant_specs: ["docs/api.md Authorization: Bearer pack-secret"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      completedPlanningResult("# Approved change"),
      {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Implemented the change with Bearer pack-secret.",
          changes: [{
            path: "src/pack-secret.ts",
            purpose: "Authorization: Bearer pack-secret",
          }],
          verification: ["Bearer pack-secret verification"],
        }),
        exitCode: 0,
      },
    ]);
    const worker = () => new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker().tick();
    const planReview = repo.listReviews(item.id)[0]!;
    expect(adapter.prompts[0]).toContain("Approved repository boundary");
    expect(adapter.prompts[0]).not.toContain("pack-secret");
    expect(readFileSync(repo.listArtifacts(item.id)[0]!.path, "utf8")).not.toContain("pack-secret");
    repo.approvePlanReview(planReview.id, planReview.payloadHash, "reviewer");

    const originalFinishRun = repo.finishRun.bind(repo);
    let crashed = false;
    repo.finishRun = (...arguments_) => {
      if (!crashed) {
        crashed = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[0]);
        throw new RunAttemptNotActiveError();
      }
      return originalFinishRun(...arguments_);
    };
    await worker().tick();
    repo.finishRun = originalFinishRun;

    expect(crashed).toBe(true);
    expect(adapter.prompts).toHaveLength(2);
    await worker().tick();

    const resultArtifact = repo.listArtifacts(item.id).find(({ kind }) => kind === "coding.result")!;
    const outputReview = repo.listReviews(item.id).find(({ action }) => action === "agent.output")!;
    expect(adapter.prompts).toHaveLength(2);
    expect(repo.listRuns(item.id)[0]?.errorSummary).toBeUndefined();
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(resultArtifact.metadata).toMatchObject({
      execution_invocation_id: expect.any(String),
      pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
      result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
      result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
    });
    expect(outputReview.payload).toMatchObject({
      workflow_pack_result: {
        invocation_id: resultArtifact.metadata && expect.any(String),
        pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
        result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
        result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
      },
    });
    expect(JSON.stringify({
      artifact: readFileSync(resultArtifact.path, "utf8"),
      review: outputReview.payload,
      run: repo.listRuns(item.id)[0]?.output,
    })).not.toContain("pack-secret");
    const reviewOutput = (outputReview.payload as { output: string }).output;
    const resultCheckpoint = JSON.parse(readFileSync(resultArtifact.path, "utf8"));
    expect(reviewOutput).toBe(JSON.stringify(resultCheckpoint.output));
    expect(resultCheckpoint).toMatchObject({
      pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
      result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
      result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
    });
    expect(resultArtifact.metadata).toMatchObject({
      output_sha256: createHash("sha256").update(reviewOutput).digest("hex"),
    });
  });

  it.each([
    [{
      summary: "Implemented the change.",
      changes: [{ path: "src/change.ts", purpose: "Implements the change." }],
      verification: ["npm test"],
    }, "completed"],
    [{ summary: "Malformed", changes: [], verification: [], unexpected: true }, "failed"],
  ] as const)(
    "validates direct YOLO Coding output through the pack contract",
    async (output, expectedState) => {
      const { repo, directory } = createStore();
      const item = repo.ingest({
        source: "test",
        source_event_id: crypto.randomUUID(),
        title: "Implement direct change",
        workflow: "coding",
        mode: "direct",
        yolo: true,
        payload: {
          instructions: "Implement the approved change.",
          repository_id: "agentos-service",
          base_ref: "main",
          repository: "agentos/service",
          relevant_specs: ["docs/api.md"],
        },
        requested_engine: "fake",
      });
      repo.transition(item.id, "ready");
      const adapter = new RecordingFakeAdapter([{
        status: "completed",
        artifacts: [],
        output: JSON.stringify(output),
        exitCode: 0,
      }]);

      await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick();

      expect(repo.getWorkItem(item.id)?.state).toBe(expectedState);
      expect(adapter.prompts[0]).toContain('{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}');
      if (expectedState === "completed") {
        expect(repo.listArtifacts(item.id)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "coding.result" }),
        ]));
      }
    },
  );

  it("recovers a durable Coding context snapshot before the prepare checkpoint commits", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recover Coding context",
      workflow: "coding",
      mode: "plan",
      payload: {
        instructions: "Use the durable Coding context.",
        repository_id: "agentos-recovery-boundary",
        base_ref: "main",
        repository: "agentos/recovery-boundary",
        relevant_specs: ["docs/recovery.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalTransition = repo.transitionRunStage.bind(repo);
    let crashed = false;
    repo.transitionRunStage = (...arguments_) => {
      if (!crashed && arguments_[2] === "prepare" && arguments_[3] === "passed") {
        crashed = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[0]);
        throw new RunAttemptNotActiveError();
      }
      return originalTransition(...arguments_);
    };
    const adapter = new RecordingFakeAdapter([completedPlanningResult("# Recovered Coding plan")]);

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
    }).tick();

    const run = repo.listRuns(item.id)[0]!;
    expect(crashed).toBe(true);
    expect(adapter.prompts).toEqual([]);
    expect(existsSync(join(directory, "runs", run.id, "workflow-pack-context.json"))).toBe(true);
    repo.transitionRunStage = originalTransition;

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    }).tick();

    expect(repo.listRuns(item.id)[0]?.errorSummary).toBeUndefined();
    expect(adapter.prompts).toHaveLength(1);
    expect(adapter.prompts[0]).toContain("agentos/recovery-boundary");
    expect(repo.listRunStages(run.id).find(({ stageKey }) => stageKey === "prepare"))
      .toMatchObject({ status: "passed", attemptCount: 1 });
  });

  it("reconciles a durable pack context after a crash before artifact insertion", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recover the unrecorded pack context",
      workflow: "coding",
      mode: "plan",
      payload: {
        instructions: "Use the durable context.",
        repository_id: "agentos-recovery-boundary",
        base_ref: "main",
        repository: "agentos/recovery-boundary",
        relevant_specs: ["docs/recovery.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalRecordArtifact = repo.recordRunArtifact.bind(repo);
    let crashed = false;
    repo.recordRunArtifact = (runId, attemptToken, input) => {
      if (!crashed && input.kind === "workflow.pack_context") {
        crashed = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", runId);
        throw new RunAttemptNotActiveError();
      }
      return originalRecordArtifact(runId, attemptToken, input);
    };
    const adapter = new RecordingFakeAdapter([completedPlanningResult("# Recovered Coding plan")]);

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
    }).tick();

    const run = repo.listRuns(item.id)[0]!;
    expect(crashed).toBe(true);
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(existsSync(join(directory, "runs", run.id, "workflow-pack-context.json"))).toBe(true);
    repo.recordRunArtifact = originalRecordArtifact;

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.prompts).toHaveLength(1);
    expect(repo.listArtifacts(item.id)).toEqual([
      expect.objectContaining({ kind: "workflow.pack_context" }),
      expect.objectContaining({ kind: "agent.plan" }),
    ]);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
  });

  it("persists a redacted reviewable Slack draft artifact without a post action", async () => {
    const slackToken = "xoxb-worker-slack-secret";
    const { repo, directory } = createStore([slackToken]);
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Draft launch update",
      workflow: "slack_task",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: `Can we share timing? ${slackToken}` }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({
        draft: `The rollout remains on track. ${slackToken}`,
        channel: "#launch-updates",
        thread_ts: "1723420800.000100",
        curation: { decision: "hold", reason: "Awaiting reviewer approval." },
      }),
    }]);

    await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick();

    const artifact = repo.listArtifacts(item.id).find(({ kind }) => kind === "slack.draft")!;
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey }) => stageKey)).toEqual([
      "prepare",
      "execute",
      "review",
    ]);
    expect(repo.listReviews(item.id)).toHaveLength(1);
    expect(repo.listReviews(item.id)[0]).toMatchObject({ action: "agent.output", status: "pending" });
    expect(repo.listReviews(item.id).map(({ action }) => action)).not.toContain("slack.post");
    expect(adapter.prompts[0]).toContain("[1723420800.000100] Maya: [REDACTED]");
    expect(adapter.prompts[0]).toContain("#launch-updates");
    expect(adapter.prompts[0]).not.toContain(slackToken);
    const persistedDraft = JSON.parse(readFileSync(artifact.path, "utf8"));
    expect(JSON.stringify(persistedDraft)).not.toContain(slackToken);
    expect(artifact.metadata).toMatchObject({
      output_sha256: createHash("sha256").update(JSON.stringify(persistedDraft.output)).digest("hex"),
    });
  });

  it("blocks a malformed Slack curation decision without creating a review", async () => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Draft launch update",
      workflow: "slack_task",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: "Can we share timing?" }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({
        draft: "The rollout remains on track.",
        channel: "#launch-updates",
        thread_ts: null,
        curation: { decision: "send", reason: "Not a valid curation decision." },
      }),
    }]);

    await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick();

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listReviews(item.id)).toEqual([]);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).not.toContain("slack.draft");
  });

  it("blocks an unsupported Slack mode and advances to the next ready item without a run", async () => {
    const { repo, database, directory } = createStore();
    const unsupported = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Unsupported Slack plan",
      workflow: "slack_task",
      mode: "plan",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: "Can we share timing?" }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
      },
    });
    repo.transition(unsupported.id, "ready");
    database.prepare("UPDATE work_items SET created_at = ? WHERE id = ?")
      .run("2026-08-12T00:00:00.000Z", unsupported.id);
    const valid = enqueue(repo);
    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: "valid result" }]);

    await expect(new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick()).resolves.toBe(true);

    expect(repo.getWorkItem(unsupported.id)?.state).toBe("blocked");
    expect(repo.listRuns(unsupported.id)).toEqual([]);
    expect(repo.events(unsupported.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "work.rejected",
        data: { reason: "Workflow slack_task does not support planning mode plan" },
      }),
    ]));
    expect(repo.getWorkItem(valid.id)?.state).toBe("needs_review");
    expect(adapter.calls).toBe(1);
  });

  it("blocks a pack-shaped Slack payload with an unknown field and advances FIFO without a launch", async () => {
    const { repo, database, directory } = createStore();
    const invalid = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Invalid Slack pack payload",
      workflow: "slack_task",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: "Can we share timing?" }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
        unknown_field: "must not downgrade",
      },
      requested_engine: "fake",
    });
    repo.transition(invalid.id, "ready");
    database.prepare("UPDATE work_items SET created_at = ? WHERE id = ?")
      .run("2026-08-12T00:00:00.000Z", invalid.id);
    const valid = enqueue(repo);
    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: "valid result" }]);

    await expect(new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick()).resolves.toBe(true);

    expect(repo.getWorkItem(invalid.id)?.state).toBe("blocked");
    expect(repo.listRuns(invalid.id)).toEqual([]);
    expect(repo.listAgentInvocations(invalid.id)).toEqual([]);
    expect(repo.events(invalid.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "work.rejected",
        data: { reason: "Slack workflow pack payload is invalid" },
      }),
    ]));
    expect(repo.getWorkItem(valid.id)?.state).toBe("needs_review");
    expect(adapter.calls).toBe(1);
  });

  it.each(["instructions", "prompt", "text"] as const)(
    "blocks a Coding %s legacy shape with an extra field without poisoning FIFO",
    async (key) => {
      const { repo, database, directory } = createStore();
      const invalid = repo.ingest({
        source: "test",
        source_event_id: crypto.randomUUID(),
        title: "Invalid Coding legacy payload",
        workflow: "coding",
        payload: { [key]: "Legacy Coding request", unknown_field: "must not downgrade" },
        requested_engine: "fake",
      });
      repo.transition(invalid.id, "ready");
      database.prepare("UPDATE work_items SET created_at = ? WHERE id = ?")
        .run("2026-08-12T00:00:00.000Z", invalid.id);
      const valid = enqueue(repo);
      const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: "valid result" }]);

      await expect(new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick())
        .resolves.toBe(true);

      expect(repo.getWorkItem(invalid.id)?.state).toBe("blocked");
      expect(repo.listRuns(invalid.id)).toEqual([]);
      expect(repo.listAgentInvocations(invalid.id)).toEqual([]);
      expect(repo.events(invalid.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "work.rejected",
          data: { reason: "Coding workflow pack payload is invalid" },
        }),
      ]));
      expect(repo.getWorkItem(valid.id)?.state).toBe("needs_review");
      expect(adapter.calls).toBe(1);
    },
  );

  it("recovers a completed Slack post candidate checkpoint without relaunching or posting", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recover Slack draft",
      workflow: "slack_task",
      payload: {
        instructions: "Draft the response.",
        work_item: "Respond to the launch question.",
        slack_thread: [{ ts: "1723420800.000100", author: "Maya", text: "Can we share timing?" }],
        channel_policy: { channel: "#launch-updates", guidance: "Use approved facts only." },
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalFinishInvocation = repo.finishAgentInvocation.bind(repo);
    let expiredAfterCheckpoint = false;
    repo.finishAgentInvocation = (...arguments_) => {
      const settled = originalFinishInvocation(...arguments_);
      if (!expiredAfterCheckpoint && settled.result?.status === "completed") {
        expiredAfterCheckpoint = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[1]);
      }
      return settled;
    };
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({
        draft: "The rollout remains on track.",
        channel: "#launch-updates",
        thread_ts: "1723420800.000100",
        curation: { decision: "post", reason: "Ready for reviewer approval." },
      }),
    }]);

    await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000 }).tick();

    const run = repo.listRuns(item.id)[0]!;
    const manifestPath = join(directory, "runs", run.id, "workflow-pack-context.json");
    const snapshot = readFileSync(manifestPath, "utf8");
    expect(expiredAfterCheckpoint).toBe(true);
    expect(adapter.prompts).toHaveLength(1);
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({ stageKey: "execute", status: "finished", resultStatus: "completed" }),
    ]);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual(["workflow.pack_context"]);
    repo.finishAgentInvocation = originalFinishInvocation;

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    }).tick();

    expect(readFileSync(manifestPath, "utf8")).toBe(snapshot);
    expect(adapter.prompts).toHaveLength(1);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual([
      "workflow.pack_context",
      "slack.draft",
      "agent.final_text",
    ]);
    expect(repo.listReviews(item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
    expect(repo.listReviews(item.id).map(({ action }) => action)).not.toContain("slack.post");
  });

  it("rebuilds a Meeting continuation from the immutable transcript snapshot and response", async () => {
    const attendeeEmail = "maya@meeting.example";
    const { repo, directory } = createStore([attendeeEmail]);
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Follow up on launch readiness",
      workflow: "meeting_followup",
      payload: {
        instructions: "Prepare a reviewable follow-up.",
        work_item: "Summarize the launch readiness meeting.",
        meeting_transcript: [{
          timestamp: "2026-08-12T14:00:00.000Z",
          speaker: { name: "Maya", email: attendeeEmail },
          text: "unique-meeting-transcript-snapshot",
        }],
        attendees: [{ name: "Maya", email: attendeeEmail }],
        linked_material: ["docs/launch-readiness.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      {
        status: "needs_input",
        questions: [{ id: "due-date", prompt: "When is the checklist due?" }],
        reason: "The follow-up needs a due date.",
        suggestedAssumptions: [],
      },
      {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          summary: "Launch readiness is on track.",
          decisions: ["Keep the launch timeline."],
          action_items: [{ owner: "Maya", task: "Publish the checklist.", due: "Friday" }],
          follow_up_draft: "Maya will publish the checklist by Friday.",
        }),
        exitCode: 0,
      },
    ]);
    const worker = () => new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker().tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "Friday");
    await worker().tick();

    expect(adapter.prompts).toHaveLength(2);
    for (const prompt of adapter.prompts) {
      expect(prompt.match(/unique-meeting-transcript-snapshot/g)).toHaveLength(1);
      expect(prompt).toContain("Maya <[REDACTED]>");
      expect(prompt).not.toContain(attendeeEmail);
    }
    expect(adapter.prompts[1]).toContain("Response: Friday");
  });

  it("recovers a completed Meeting follow-up checkpoint without duplicating its artifact", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recover meeting follow-up",
      workflow: "meeting_followup",
      payload: {
        instructions: "Prepare a reviewable follow-up.",
        work_item: "Summarize the launch readiness meeting.",
        meeting_transcript: [{
          timestamp: "2026-08-12T14:00:00.000Z",
          speaker: { name: "Maya", email: "maya@meeting.example" },
          text: "Launch remains on track.",
        }],
        attendees: [{ name: "Maya", email: "maya@meeting.example" }],
        linked_material: ["docs/launch-readiness.md"],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalFinishInvocation = repo.finishAgentInvocation.bind(repo);
    let expiredAfterCheckpoint = false;
    repo.finishAgentInvocation = (...arguments_) => {
      const settled = originalFinishInvocation(...arguments_);
      if (!expiredAfterCheckpoint && settled.result?.status === "completed") {
        expiredAfterCheckpoint = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[1]);
      }
      return settled;
    };
    const adapter = new RecordingFakeAdapter([{
      status: "completed",
      artifacts: [],
      output: JSON.stringify({
        summary: "Launch readiness is on track.",
        decisions: ["Keep the launch timeline."],
        action_items: [{ owner: "Maya", task: "Publish the checklist.", due: "Friday" }],
        follow_up_draft: "Maya will publish the checklist by Friday.",
      }),
    }]);

    await new Worker(repo, { adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000 }).tick();

    expect(expiredAfterCheckpoint).toBe(true);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual(["workflow.pack_context"]);
    repo.finishAgentInvocation = originalFinishInvocation;

    await new Worker(repo, {
      adapters: [adapter], runtimeDirectory: directory, heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.prompts).toHaveLength(1);
    expect(repo.listArtifacts(item.id).map(({ kind }) => kind)).toEqual([
      "workflow.pack_context",
      "meeting.follow_up",
      "agent.final_text",
    ]);
    expect(repo.listArtifacts(item.id).filter(({ kind }) => kind === "meeting.follow_up")).toHaveLength(1);
    expect(repo.listReviews(item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
  });

  it("fails execute and skips review when a general adapter fails", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "failed",
        output: "partial",
        error: "terminal failure",
        transient: false,
        exitCode: 1,
      }])],
    });

    expect(await worker.tick()).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "failed" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("ignores producer-controlled delivery policy and still requires review", async () => {
    const repo = createRepository();
    const item = enqueue(repo, { delivery_policy: "automatic" });
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", artifacts: [], output: "done", exitCode: 0 }])],
    });

    await worker.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listReviews(item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
  });

  it("keeps general workflow output review-bound when article configuration is present", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", artifacts: [], output: "general result", exitCode: 0 }])],
      runtimeDirectory: directory,
      article: { vaultRoot: join(directory, "vault") },
    });

    await worker.tick();

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listReviews(item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
  });

  it("runs in a private per-run directory with a finite timeout and immutable output artifact", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    let request: Parameters<AgentAdapter["start"]>[0] | undefined;
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start(actualRequest) {
        request = actualRequest;
        return { status: "completed", artifacts: [], output: "isolated result", exitCode: 0 };
      },
    };
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker.tick();

    const run = repo.listRuns(item.id)[0]!;
    const expectedRunDirectory = join(directory, "runs", run.id);
    expect(request).toMatchObject({
      cwd: expectedRunDirectory,
      homeDirectory: join(expectedRunDirectory, "home"),
      timeoutMs: 15 * 60_000,
    });
    expect(statSync(expectedRunDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(join(expectedRunDirectory, "home")).mode & 0o777).toBe(0o700);
    const artifacts = repo.listArtifacts(item.id);
    expect(artifacts.map((artifact) => artifact.kind)).toEqual(["agent.final_text"]);
    const artifact = artifacts[0]!;
    expect(artifact).toMatchObject({
      runId: run.id,
      kind: "agent.final_text",
      path: join(expectedRunDirectory, "final.txt"),
      metadata: { label: "Final response", media_type: "text/plain" },
    });
    expect(readFileSync(artifact.path, "utf8")).toBe("isolated result");
    expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
  });

  it("parks and resumes the same general run across database reopen boundaries", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-input-resume-"));
    const databasePath = join(directory, "agentos.sqlite");
    let database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    let repository = new AgentRepository(database);
    const item = enqueue(repository);
    const adapter = new RecordingFakeAdapter([
      {
        status: "needs_input",
        questions: [{ id: "project", prompt: "Which harness?" }],
        reason: "The target changes the comparison.",
        suggestedAssumptions: ["Use AgentOS"],
      },
      { status: "completed", artifacts: [], output: "continued result", exitCode: 0 },
    ], {
      pid: 8123,
      processGroupId: 8123,
      startedAt: "2026-08-10T12:00:00.000Z",
      ownershipToken: "12345678-1234-4234-8234-123456789abc",
    });

    expect(await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick())
      .toBe(true);

    const parkedRun = repository.listRuns(item.id)[0]!;
    const originalToken = parkedRun.attemptToken;
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(parkedRun).toMatchObject({
      status: "running",
      attemptNumber: 1,
      leaseExpiresAt: undefined,
      processId: undefined,
      processGroupId: undefined,
      processStartedAt: undefined,
      processOwnershipToken: undefined,
    });
    expect(repository.listHumanGates(item.id)).toEqual([
      expect.objectContaining({
        kind: "input",
        status: "pending",
        round: 1,
        limitSnapshot: 3,
      }),
    ]);
    expect(repository.listReviews(item.id)).toEqual([]);
    expect(repository.listArtifacts(item.id)).toEqual([]);
    expect(repository.events(item.id).map((event) => event.type)).not.toContain("run.finished");
    expect(repository.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({
        stageKey: "execute", role: "executor", sequence: 1,
        status: "finished", resultStatus: "needs_input",
      }),
    ]);
    expect(repository.listRunStages(parkedRun.id).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "plan", status: "skipped", attemptCount: 0 },
      { stageKey: "plan_review", status: "skipped", attemptCount: 0 },
      { stageKey: "execute", status: "waiting_for_human", attemptCount: 1 },
      { stageKey: "review", status: "pending", attemptCount: 0 },
    ]);
    expect(adapter.prompts[0]).toContain("## Human interaction history\n## Current objective");
    expect(adapter.prompts[0]).not.toContain("### Clarification");

    database.close();
    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
    const gate = repository.listHumanGates(item.id)[0]!;
    repository.respondToInputGate(gate.id, gate.requestHash, "AgentOS", "tester");

    database.close();
    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
    expect(await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick())
      .toBe(true);

    const finishedRun = repository.listRuns(item.id)[0]!;
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(finishedRun).toMatchObject({ id: parkedRun.id, attemptNumber: 1, status: "completed" });
    expect(finishedRun.attemptToken).not.toBe(originalToken);
    expect(repository.listRunStages(finishedRun.id).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "plan", status: "skipped", attemptCount: 0 },
      { stageKey: "plan_review", status: "skipped", attemptCount: 0 },
      { stageKey: "execute", status: "passed", attemptCount: 1 },
      { stageKey: "review", status: "waiting_for_human", attemptCount: 0 },
    ]);
    expect(repository.events(item.id).filter((event) => (
      event.type === "stage.transitioned"
      && typeof event.data === "object"
      && event.data !== null
      && !Array.isArray(event.data)
      && event.data.stage_key === "prepare"
      && event.data.to === "passed"
    ))).toHaveLength(1);
    expect(repository.listArtifacts(item.id)).toEqual([
      expect.objectContaining({ runId: finishedRun.id, kind: "agent.final_text" }),
    ]);
    expect(repository.listReviews(item.id)).toEqual([
      expect.objectContaining({ runId: finishedRun.id, action: "agent.output", status: "pending" }),
    ]);
    expect(adapter.prompts[1]).toContain("### Clarification 1");
    expect(adapter.prompts[1]).toContain("Response: AgentOS");
    expect(adapter.prompts[1]).toContain("Continue the interrupted execution stage.");
    expect(repository.listAgentInvocations(item.id).map(({ sequence, resultStatus }) => ({
      sequence, resultStatus,
    }))).toEqual([
      { sequence: 1, resultStatus: "needs_input" },
      { sequence: 2, resultStatus: "completed" },
    ]);
  });

  it("claims a responded continuation before unrelated ready work", async () => {
    const { repo, directory } = createStore();
    const first = enqueue(repo);
    const adapter = new RecordingFakeAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: "first continued", exitCode: 0 },
      { status: "completed", artifacts: [], output: "second completed", exitCode: 0 },
    ]);
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
    await worker.tick();
    const gate = repo.listHumanGates(first.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "all projects");
    const second = enqueue(repo);

    await worker.tick();

    expect(repo.getWorkItem(first.id)?.state).toBe("needs_review");
    expect(repo.getWorkItem(second.id)?.state).toBe("ready");
    expect(repo.listRuns(first.id)).toHaveLength(1);
    expect(repo.listRuns(second.id)).toHaveLength(0);
    expect(adapter.prompts[1]).toContain("Response: all projects");
  });

  it("fails an oversized invocation context without launching or wedging the worker", async () => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Oversized request",
      workflow: "general",
      payload: { prompt: "x".repeat(160_001) },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      { status: "completed", artifacts: [], output: "must not run", exitCode: 0 },
    ]);
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await expect(worker.tick()).resolves.toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      status: "failed",
      errorSummary: "Planning context exceeds 160000 bytes",
      leaseExpiresAt: undefined,
    });
    expect(adapter.prompts).toEqual([]);
    expect(await worker.tick()).toBe(false);
  });

  it("does not start a Research provider when context preparation blocks", async () => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Research unsafe context",
      workflow: "research",
      payload: {
        prompt: "Research the supplied context.",
        project_files: [{ path: "../outside.txt", content: "must not be read" }],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      completedPlanningResult("# Must not run"),
    ]);

    await expect(new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick())
      .resolves.toBe(true);

    expect(adapter.prompts).toEqual([]);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)[0]?.errorSummary).toContain("traversal");
    expect(repo.listAgentInvocations(item.id)).toEqual([]);
  });

  it("fences Research snapshot writes with the claim token when a successor attempt wins", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Research reclaimed context",
      workflow: "research",
      payload: { project_files: [{ path: "notes.md", content: "stale bytes" }] },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalTransition = repo.transitionRunStage.bind(repo);
    let reclaimed = false;
    repo.transitionRunStage = (...arguments_) => {
      const stage = originalTransition(...arguments_);
      if (!reclaimed && arguments_[2] === "prepare" && arguments_[3] === "running") {
        reclaimed = true;
        database.prepare("UPDATE runs SET attempt_token = ? WHERE id = ?")
          .run("successor-attempt-token", arguments_[0]);
      }
      return stage;
    };
    const adapter = new RecordingFakeAdapter([completedPlanningResult("# Must not run")]);

    await expect(new Worker(repo, { adapters: [adapter], runtimeDirectory: directory }).tick())
      .resolves.toBe(true);

    const run = repo.listRuns(item.id)[0]!;
    expect(reclaimed).toBe(true);
    expect(run.attemptToken).toBe("successor-attempt-token");
    expect(existsSync(join(directory, "runs", run.id, "research-context"))).toBe(false);
    expect(existsSync(join(directory, "runs", run.id, "research-context-manifest.json"))).toBe(false);
    expect(adapter.prompts).toEqual([]);
  });

  it("uses only one verified Research snapshot in direct execution and continuation prompts", async () => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Research direct context",
      workflow: "research",
      mode: "direct",
      payload: {
        project_files: [{ path: "notes.md", content: "unique-project-snapshot-bytes" }],
        sources: [{
          url: "https://snapshot.example/source",
          title: "Snapshot source",
          excerpt: "unique-source-snapshot-bytes",
        }],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      },
      {
        status: "completed",
        artifacts: [],
        output: JSON.stringify({
          title: "Continued Research",
          markdown: "Continued result. [source:s1]",
          sources: [{ id: "s1", url: "https://example.com/evidence", title: "Evidence" }],
        }),
        exitCode: 0,
      },
    ]);
    const worker = () => new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker().tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "all projects");
    await worker().tick();

    expect(adapter.prompts).toHaveLength(2);
    for (const prompt of adapter.prompts) {
      expect(prompt.match(/unique-project-snapshot-bytes/g)).toHaveLength(1);
      expect(prompt.match(/unique-source-snapshot-bytes/g)).toHaveLength(1);
      expect(prompt.match(/https:\/\/snapshot\.example\/source/g)).toHaveLength(1);
      expect(prompt).not.toContain("project_files");
      expect(prompt).not.toContain('"sources":[{"url":"https://snapshot.example/source"');
    }
    expect(adapter.prompts[1]).toContain("Response: all projects");
  });

  it.each(["missing", "corrupt"] as const)(
    "does not reconstruct a %s Research snapshot after the prepare stage passed",
    async (damage) => {
    const { repo, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Research restart context",
      workflow: "research",
      payload: { prompt: "Research without optional seed context." },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const adapter = new RecordingFakeAdapter([
      completedPlanningResult("# Candidate"),
      completedPlanningResult("# Synthesis"),
      { status: "completed", artifacts: [], output: "must not execute", exitCode: 0 },
    ]);
    const worker = () => new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
    await worker().tick();
    const review = repo.listReviews(item.id)[0]!;
    const run = repo.listRuns(item.id)[0]!;
    const manifestPath = join(directory, "runs", run.id, "research-context-manifest.json");
    if (damage === "missing") {
      unlinkSync(manifestPath);
    } else {
      chmodSync(manifestPath, 0o600);
      writeFileSync(manifestPath, "{}\n", "utf8");
      chmodSync(manifestPath, 0o400);
    }
    repo.approvePlanReview(review.id, review.payloadHash, "reviewer");

    await worker().tick();

    expect(adapter.prompts).toHaveLength(2);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)[0]?.errorSummary).toContain("manifest");
    },
  );

  it("recovers a durable Research context snapshot before the prepare checkpoint commits", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Recover Research context",
      workflow: "research",
      payload: {
        instructions: "Use the durable context.",
        project_files: [{ path: "notes.md", content: "immutable-context-bytes" }],
      },
      requested_engine: "fake",
    });
    repo.transition(item.id, "ready");
    const originalTransition = repo.transitionRunStage.bind(repo);
    let crashed = false;
    repo.transitionRunStage = (...arguments_) => {
      if (!crashed && arguments_[2] === "prepare" && arguments_[3] === "passed") {
        crashed = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", arguments_[0]);
        throw new RunAttemptNotActiveError();
      }
      return originalTransition(...arguments_);
    };
    const adapter = new RecordingFakeAdapter([
      completedPlanningResult("# Recovered candidate"),
      completedPlanningResult("# Recovered synthesis"),
    ]);

    expect(await new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      heartbeatMs: 60_000,
    }).tick()).toBe(true);

    const run = repo.listRuns(item.id)[0]!;
    expect(crashed).toBe(true);
    expect(adapter.prompts).toEqual([]);
    expect(repo.listRunStages(run.id).find(({ stageKey }) => stageKey === "prepare"))
      .toMatchObject({ status: "running", attemptCount: 1 });
    expect(existsSync(join(directory, "runs", run.id, "research-context-manifest.json"))).toBe(true);
    repo.transitionRunStage = originalTransition;

    expect(await new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    }).tick()).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRunStages(run.id).find(({ stageKey }) => stageKey === "prepare"))
      .toMatchObject({ status: "passed", attemptCount: 1 });
    expect(adapter.prompts).toHaveLength(2);
    for (const prompt of adapter.prompts) {
      expect(prompt.match(/immutable-context-bytes/g)).toHaveLength(1);
    }
  });

  it.each(["research", "general"] as const)(
    "parks and resumes an unversioned %s run",
    async (workflow) => {
      const { repo, database, directory } = createStore();
      const item = repo.ingest({
        source: "test",
        source_event_id: crypto.randomUUID(),
        title: `Run ${workflow}`,
        workflow,
        payload: { prompt: `Complete ${workflow}` },
        requested_engine: "fake",
      });
      repo.transition(item.id, "ready");
      const claimNext = repo.claimNext.bind(repo);
      repo.claimNext = (options) => {
        const claim = claimNext(options);
        if (claim === undefined) return undefined;
        database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(claim.run.id);
        database.prepare(`
          UPDATE runs
          SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
              policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
          WHERE id = ?
        `).run(claim.run.id);
        return {
          workItem: repo.getWorkItem(claim.workItem.id)!,
          run: repo.listRuns(claim.workItem.id)[0]!,
        };
      };
      const adapter = new RecordingFakeAdapter([
        {
          status: "needs_input",
          questions: [{ id: "detail", prompt: "Which detail?" }],
          reason: "One detail is missing.",
          suggestedAssumptions: [],
        },
        { status: "completed", artifacts: [], output: `${workflow} done`, exitCode: 0 },
      ]);
      const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

      await worker.tick();
      const gate = repo.listHumanGates(item.id)[0]!;
      expect(gate.stageKey).toBe("execute");
      repo.respondToInputGate(gate.id, gate.requestHash, "the durable path");
      await worker.tick();

      expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repo.listRuns(item.id)).toHaveLength(1);
      expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id)).toEqual([
        expect.objectContaining({ stageKey: "execute", kind: "agent", status: "passed" }),
      ]);
      expect(repo.listArtifacts(item.id)).toHaveLength(1);
      expect(adapter.prompts[1]).toContain(`Workflow: ${workflow}`);
      expect(adapter.prompts[1]).toContain("Response: the durable path");
    },
  );

  it("cancels a run while it is parked for input", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });
    await worker.tick();

    expect(await worker.cancel(item.id)).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]?.status).toBe("cancelled");
    expect(repo.listHumanGates(item.id)[0]?.status).toBe("cancelled");
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(repo.listReviews(item.id)).toEqual([]);
  });

  it("cancels a parked run after its input response and before continuation", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });
    await worker.tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "all projects");

    expect(await worker.cancel(item.id)).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      status: "cancelled",
      leaseExpiresAt: undefined,
    });
    expect(repo.listHumanGates(item.id)[0]?.status).toBe("responded");
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(repo.listReviews(item.id)).toEqual([]);
    expect(await worker.tick()).toBe(false);
  });

  it("lets cancellation override a needs-input result at the parking boundary", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const pauseRunForInput = repo.pauseRunForInput.bind(repo);
    repo.pauseRunForInput = (...args) => {
      repo.requestCancellation(item.id);
      return pauseRunForInput(...args);
    };
    const worker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });

    await expect(worker.tick()).resolves.toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]?.status).toBe("cancelled");
    expect(repo.listHumanGates(item.id)).toEqual([]);
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(repo.listReviews(item.id)).toEqual([]);
  });

  it("interrupts a claimed continuation when the worker shuts down", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const firstWorker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });
    await firstWorker.tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    const parkedToken = repo.listRuns(item.id)[0]!.attemptToken;
    repo.respondToInputGate(gate.id, gate.requestHash, "everything");
    let started!: () => void;
    const adapterStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) => new Promise((resolve) => {
        started();
        signal.addEventListener(
          "abort",
          () => resolve({ status: "cancelled", output: "" }),
          { once: true },
        );
      }),
    };
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    const tick = worker.tick();
    await adapterStarted;
    expect(repo.listRuns(item.id)[0]?.attemptToken).not.toBe(parkedToken);
    await worker.stop();
    await tick;

    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ attemptNumber: 1, status: "failed", leaseExpiresAt: undefined }),
    ]);
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(repo.listReviews(item.id)).toEqual([]);
  });

  it("fails closed when a legacy fixture mutates run provenance after binding an input gate", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const firstWorker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });
    await firstWorker.tick();
    useLegacyGeneralWorkflow(database, repo.listRuns(item.id)[0]!.id);
    const gate = repo.listHumanGates(item.id)[0]!;
    expect(() => repo.respondToInputGate(gate.id, gate.requestHash, "all projects"))
      .toThrow(/binding no longer matches/i);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repo.listHumanGates(item.id)[0]?.status).toBe("pending");
  });

  it("recovers a stale claimed Research continuation in the same run with its response", async () => {
    const { repo, database, directory } = createStore();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Compare orchestration systems",
      workflow: "research",
      payload: { instructions: "Compare this harness." },
      requested_engine: "fake",
      project: "AgentOS",
    });
    repo.transition(item.id, "ready");
    const claimNext = repo.claimNext.bind(repo);
    repo.claimNext = (options) => {
      const claim = claimNext(options);
      if (claim === undefined) return undefined;
      database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(claim.run.id);
      database.prepare(`
        UPDATE runs
        SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
            policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
        WHERE id = ?
      `).run(claim.run.id);
      return {
        workItem: repo.getWorkItem(claim.workItem.id)!,
        run: repo.listRuns(claim.workItem.id)[0]!,
      };
    };
    await new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which harness?" }],
        reason: "The comparison target is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    }).tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "AgentOS");
    const stale = repo.claimInputContinuation({
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    const adapter = new RecordingFakeAdapter([
      { status: "completed", artifacts: [], output: "Recovered comparison", exitCode: 0 },
    ]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    expect(await worker.tick()).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, attemptNumber: 1, status: "completed" }),
    ]);
    expect(repo.listRuns(item.id)[0]?.attemptToken).not.toBe(stale.run.attemptToken);
    expect(adapter.prompts).toHaveLength(1);
    expect(adapter.prompts[0]).toContain("Compare this harness.");
    expect(adapter.prompts[0]).toContain("Question scope: Which harness?");
    expect(adapter.prompts[0]).toContain("Response: AgentOS");
    expect(adapter.prompts[0]).toContain("Continue the interrupted execution stage.");
  });

  it("recovers a stale continuation claim before the waiting stage advances", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const firstWorker = new Worker(repo, {
      adapters: [new FakeAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }])],
      runtimeDirectory: directory,
    });
    await firstWorker.tick();
    const gate = repo.listHumanGates(item.id)[0]!;
    repo.respondToInputGate(gate.id, gate.requestHash, "all projects");
    const stale = repo.claimInputContinuation({
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    const adapter = new RecordingFakeAdapter([
      { status: "completed", artifacts: [], output: "recovered waiting continuation", exitCode: 0 },
    ]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    expect(await worker.tick()).toBe(true);

    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRuns(item.id)).toHaveLength(1);
    expect(repo.listRuns(item.id)[0]).toMatchObject({ id: stale.run.id, attemptNumber: 1 });
    expect(repo.listRunStages(stale.run.id).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "plan", status: "skipped", attemptCount: 0 },
      { stageKey: "plan_review", status: "skipped", attemptCount: 0 },
      { stageKey: "execute", status: "passed", attemptCount: 1 },
      { stageKey: "review", status: "waiting_for_human", attemptCount: 0 },
    ]);
    expect(adapter.prompts[0]).toContain("Response: all projects");
    expect(adapter.prompts[0]).toContain("Continue the interrupted execution stage.");
  });

  it("redacts exact runtime secrets before writing the final artifact", async () => {
    const { repo, directory } = createStore(["exact-install-secret"]);
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "completed", artifacts: [],
        output: "safe prefix exact-install-secret safe suffix",
        exitCode: 0,
      }])],
      runtimeDirectory: directory,
    });

    await worker.tick();

    const artifact = repo.listArtifacts(item.id)[0]!;
    expect(readFileSync(artifact.path, "utf8")).toBe("safe prefix [REDACTED] safe suffix");
  });

  it("retries one transient failure and never starts a third attempt", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter = new StubAdapter([
      { status: "failed", output: "", error: "temporary", transient: true, exitCode: 1 },
      { status: "failed", output: "", error: "temporary again", transient: true, exitCode: 1 },
    ]);
    const worker = new Worker(repo, { adapters: [adapter] });

    await worker.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    await worker.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(await worker.tick()).toBe(false);
    expect(adapter.calls).toBe(2);
  });

  it("heartbeats an active claim and requeues it without consuming the transient retry budget", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    let release!: (result: AgentResult) => void;
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) =>
        new Promise((resolve) => {
          release = resolve;
          signal.addEventListener("abort", () => resolve({ status: "cancelled", output: "" }), { once: true });
        }),
    };
    const worker = new Worker(repo, {
      adapters: [adapter],
      heartbeatMs: 10,
      pollMs: 5,
      runtimeDirectory: directory,
    });
    worker.start();
    const deadline = Date.now() + 1_000;
    while (!repo.events(item.id).some((event) => event.type === "run.heartbeat")) {
      if (Date.now() > deadline) throw new Error("Worker did not heartbeat");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await worker.stop();
    release({ status: "cancelled", output: "" });

    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.interrupted");
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "failed" },
      { stageKey: "review", status: "skipped" },
    ]);

    const restarted = new Worker(repo, {
      adapters: [new StubAdapter([
        { status: "failed", output: "", error: "transient after restart", transient: true },
        { status: "completed", artifacts: [], output: "recovered after retry", exitCode: 0 },
      ])],
      runtimeDirectory: directory,
    });
    await restarted.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    await restarted.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRuns(item.id)).toHaveLength(3);
  });

  it("cancels only the active work item and persists the adapter cancellation", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    let adapterSawAbort = false;
    let adapterStarted = false;
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) =>
        new Promise((resolve) => {
          adapterStarted = true;
          signal.addEventListener(
            "abort",
            () => {
              adapterSawAbort = true;
              resolve({ status: "cancelled", output: "" });
            },
            { once: true },
          );
        }),
    };
    const worker = new Worker(repo, { adapters: [adapter] });
    const tick = worker.tick();
    while (repo.getWorkItem(item.id)?.state !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(await worker.cancel(crypto.randomUUID())).toBe(false);
    expect(await worker.cancel(item.id)).toBe(true);
    await tick;

    expect(adapterSawAbort || !adapterStarted).toBe(true);
    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]?.status).toBe("cancelled");
    expect(repo.listAgentInvocations(item.id)).toEqual([
      expect.objectContaining({ status: "finished", resultStatus: "cancelled" }),
    ]);
    expect(repo.listRunStages(repo.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "cancelled" },
      { stageKey: "review", status: "skipped" },
    ]);
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.cancellation_requested");
  });

  it("does not leave a success artifact when cancellation wins a completed-result race", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) => new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ status: "completed", artifacts: [], output: "late success", exitCode: 0 }),
          { once: true },
        );
      }),
    };
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });
    const tick = worker.tick();
    while (repo.getWorkItem(item.id)?.state !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const run = repo.listRuns(item.id)[0]!;

    expect(await worker.cancel(item.id)).toBe(true);
    await tick;

    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listArtifacts(item.id)).toEqual([]);
    expect(existsSync(join(directory, "runs", run.id, "final.txt"))).toBe(false);
  });

  it("atomically lets cancellation at the finalization boundary override completed stages", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const originalFinishRun = repo.finishRun.bind(repo);
    repo.finishRun = (runId, attemptToken, input) => {
      repo.requestCancellation(item.id);
      return originalFinishRun(runId, attemptToken, input);
    };
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "completed", artifacts: [],
        output: "completion that lost the cancellation race",
        exitCode: 0,
      }])],
      runtimeDirectory: directory,
    });

    await worker.tick();

    const run = repo.listRuns(item.id)[0]!;
    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(run.status).toBe("cancelled");
    expect(repo.listRunStages(run.id).map(({ stageKey, status }) => ({ stageKey, status }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "cancelled" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("persists process ownership reported by an adapter before accepting its result", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start(request) {
        request.onProcessStarted({
          pid: 7123,
          processGroupId: 7123,
          startedAt: "2026-08-05T05:00:00.000Z",
          ownershipToken: "22222222-2222-4222-8222-222222222222",
        });
        return { status: "completed", artifacts: [], output: "owned", exitCode: 0 };
      },
    };
    const worker = new Worker(repo, { adapters: [adapter], runtimeDirectory: directory });

    await worker.tick();

    expect(repo.listRuns(item.id)[0]).toMatchObject({
      processId: 7123,
      processGroupId: 7123,
      processStartedAt: "2026-08-05T05:00:00.000Z",
      processOwnershipToken: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("resumes a general run from its first unfinished stage after worker restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-general-restart-"));
    const databasePath = join(directory, "agentos.sqlite");
    let database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    let repository = new AgentRepository(database);
    const item = enqueue(repository);
    const claimedAt = new Date(Date.now() - 2_000);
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
    const oldToken = claim.run.attemptToken;
    const runId = claim.run.id;
    createExistingRunDirectories(directory, runId);
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "resumed draft",
      exitCode: 0,
    }]);
    const worker = new Worker(repository, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    expect(await worker.tick()).toBe(true);
    expect(repository.listRuns(item.id)).toHaveLength(1);
    expect(repository.listRuns(item.id)[0]).toMatchObject({ id: runId, attemptNumber: 1 });
    expect(repository.listRuns(item.id)[0]?.attemptToken).not.toBe(oldToken);
    expect(adapter.calls).toBe(1);
    expect(repository.listRunStages(runId).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "plan", status: "skipped", attemptCount: 0 },
      { stageKey: "plan_review", status: "skipped", attemptCount: 0 },
      { stageKey: "execute", status: "passed", attemptCount: 1 },
      { stageKey: "review", status: "waiting_for_human", attemptCount: 0 },
    ]);

    const review = repository.listReviews(item.id)[0]!;
    repository.approveReview(review.id, review.payloadHash, "reviewer");
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(repository.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: runId, attemptNumber: 1, status: "completed" }),
    ]);
    expect(repository.listRunStages(runId).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "passed" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "passed" },
      { stageKey: "review", status: "passed" },
    ]);
    expect(repository.events(item.id).filter((event) => (
      event.type === "stage.transitioned"
      && typeof event.data === "object"
      && event.data !== null
      && !Array.isArray(event.data)
      && event.data.stage_key === "prepare"
      && event.data.to === "passed"
    ))).toHaveLength(1);
  });

  it("settles recovery without starting an adapter when the persisted home directory is missing", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    mkdirSync(join(directory, "runs", claim.run.id), { recursive: true, mode: 0o700 });
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    await expect(worker.tick()).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: claim.run.id, status: "failed" }),
    ]);
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.recovery_blocked");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("removes a regular orphan final artifact before retrying execute", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    useLegacyGeneralWorkflow(database, claim.run.id);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running", {}, claimedAt);
    createExistingRunDirectories(directory, claim.run.id);
    const artifactPath = join(directory, "runs", claim.run.id, "final.txt");
    writeFileSync(artifactPath, "orphaned output", { encoding: "utf8", flag: "wx", mode: 0o600 });
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "recovered output",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    await expect(worker.tick()).resolves.toBe(true);

    expect(adapter.calls).toBe(1);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(readFileSync(artifactPath, "utf8")).toBe("recovered output");
    expect(repo.listArtifacts(item.id)).toEqual([
      expect.objectContaining({ runId: claim.run.id, path: artifactPath }),
    ]);
    expect(repo.listRunStages(claim.run.id).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "execute", status: "passed", attemptCount: 2 },
      { stageKey: "review", status: "waiting_for_human", attemptCount: 0 },
    ]);
  });

  it("blocks recovery before adapter start when an orphan final artifact is a symlink", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const claim = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed", {}, claimedAt);
    repo.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running", {}, claimedAt);
    createExistingRunDirectories(directory, claim.run.id);
    const externalPath = join(directory, "external.txt");
    writeFileSync(externalPath, "external content", { encoding: "utf8", flag: "wx", mode: 0o600 });
    symlinkSync(externalPath, join(directory, "runs", claim.run.id, "final.txt"));
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    await expect(worker.tick()).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(readFileSync(externalPath, "utf8")).toBe("external content");
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.recovery_blocked");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
  });

  it("does not retry a stale run when persisted process ownership cannot be proven", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const stale = repo.claimNext({
      engine: "fake",
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6123,
      processGroupId: 6123,
      startedAt: "2026-01-01T00:00:00.000Z",
      ownershipToken: "33333333-3333-4333-8333-333333333333",
    }, new Date("2026-01-01T00:00:00.000Z"));
    let adapterCalls = 0;
    const worker = new Worker(repo, {
      adapters: [{
        ...readyFakeAdapter,
        name: "fake",
        async start() {
          adapterCalls += 1;
          return { status: "completed", artifacts: [], output: "must not run" };
        },
      }],
      runtimeDirectory: directory,
      recoverProcess: async () => "unverified",
    });

    expect(await worker.tick()).toBe(false);
    expect(adapterCalls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.recovery_blocked");
  });

  it("fails closed without retry when stale process termination throws", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date("2026-01-01T00:00:00.000Z");
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6126,
      processGroupId: 6126,
      startedAt: claimedAt.toISOString(),
      ownershipToken: "77777777-7777-4777-8777-777777777777",
    }, claimedAt);
    let adapterCalls = 0;
    const worker = new Worker(repo, {
      adapters: [{
        ...readyFakeAdapter,
        name: "fake",
        async start() {
          adapterCalls += 1;
          return { status: "completed", artifacts: [], output: "must not run" };
        },
      }],
      runtimeDirectory: directory,
      recoverProcess: async () => {
        throw new Error("termination failed");
      },
    });

    await expect(worker.tick()).resolves.toBe(false);

    expect(adapterCalls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.recovery_blocked");
  });

  it("does not signal a process whose lease renews after stale enumeration", async () => {
    const { repo, database, directory } = createStore();
    const heartbeatDatabase = openDatabase(join(directory, "agentos.sqlite"));
    cleanups.push(() => heartbeatDatabase.close());
    const heartbeatRepository = new AgentRepository(heartbeatDatabase);
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 100);
    const stale = repo.claimNext({ engine: "fake", leaseMs: 50, now: claimedAt })!;
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6125,
      processGroupId: 6125,
      startedAt: claimedAt.toISOString(),
      ownershipToken: "66666666-6666-4666-8666-666666666666",
    }, claimedAt);
    const originalListStaleRuns = repo.listStaleRuns.bind(repo);
    repo.listStaleRuns = (now) => {
      const rows = originalListStaleRuns(now);
      expect(heartbeatRepository.heartbeat(
        stale.run.id,
        stale.run.attemptToken,
        60_000,
        new Date(claimedAt.getTime() + 25),
      )).toBe(true);
      return rows;
    };
    cleanups.push(() => {
      repo.listStaleRuns = originalListStaleRuns;
    });
    let processSignalled = false;
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", artifacts: [], output: "must not run" }])],
      runtimeDirectory: directory,
      recoverProcess: async () => {
        processSignalled = true;
        return "terminated";
      },
    });

    expect(await worker.tick()).toBe(false);

    expect(processSignalled).toBe(false);
    expect(repo.getWorkItem(item.id)?.state).toBe("running");
    expect(database.prepare("SELECT attempt_token FROM runs WHERE id = ?").get(stale.run.id)).toEqual({
      attempt_token: stale.run.attemptToken,
    });
  });

  it("stops during stale-process recovery without claiming or launching another run", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const stale = repo.claimNext({
      engine: "fake",
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    createExistingRunDirectories(directory, stale.run.id);
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6124,
      processGroupId: 6124,
      startedAt: "2026-01-01T00:00:00.000Z",
      ownershipToken: "44444444-4444-4444-8444-444444444444",
    }, new Date("2026-01-01T00:00:00.000Z"));
    let beginRecovery!: () => void;
    const recoveryStarted = new Promise<void>((resolve) => {
      beginRecovery = resolve;
    });
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      finishRecovery = resolve;
    });
    let finishAdapter: (() => void) | undefined;
    let adapterCalls = 0;
    const worker = new Worker(repo, {
      adapters: [{
        ...readyFakeAdapter,
        name: "fake",
        async start() {
          adapterCalls += 1;
          await new Promise<void>((resolve) => {
            finishAdapter = resolve;
          });
          return { status: "completed", artifacts: [], output: "must not run" };
        },
      }],
      runtimeDirectory: directory,
      recoverProcess: async () => {
        beginRecovery();
        await recoveryGate;
        return "terminated";
      },
    });

    const tick = worker.tick();
    await recoveryStarted;
    const stopping = worker.stop();
    finishRecovery();
    const stoppedPromptly = await Promise.race([
      stopping.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    finishAdapter?.();
    await stopping;
    await tick;

    expect(stoppedPromptly).toBe(true);
    expect(adapterCalls).toBe(0);
    expect(repo.listRuns(item.id)).toHaveLength(1);
    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
  });

  it("settles cancellation requested while process recovery is awaiting", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    createExistingRunDirectories(directory, stale.run.id);
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6130,
      processGroupId: 6130,
      startedAt: claimedAt.toISOString(),
      ownershipToken: "88888888-8888-4888-8888-888888888888",
    }, claimedAt);
    let beginRecovery!: () => void;
    const recoveryStarted = new Promise<void>((resolve) => {
      beginRecovery = resolve;
    });
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      finishRecovery = resolve;
    });
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => {
        beginRecovery();
        await recoveryGate;
        return "terminated";
      },
    });

    const tick = worker.tick();
    await recoveryStarted;
    expect(repo.requestCancellation(item.id)).toBe(true);
    finishRecovery();
    await expect(tick).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, status: "cancelled" }),
    ]);
    expect(repo.listRunStages(stale.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "cancelled" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "skipped" },
      { stageKey: "review", status: "skipped" },
    ]);
  });

  it("settles racing cancellation with a skipped predecessor under the recovery token", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    const oldToken = stale.run.attemptToken;
    database.prepare(`
      UPDATE run_stages SET status = 'skipped'
      WHERE run_id = ? AND stage_key = 'prepare'
    `).run(stale.run.id);
    createExistingRunDirectories(directory, stale.run.id);
    repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, {
      pid: 6131,
      processGroupId: 6131,
      startedAt: claimedAt.toISOString(),
      ownershipToken: "99999999-9999-4999-8999-999999999999",
    }, claimedAt);
    let beginRecovery!: () => void;
    const recoveryStarted = new Promise<void>((resolve) => {
      beginRecovery = resolve;
    });
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      finishRecovery = resolve;
    });
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => {
        beginRecovery();
        await recoveryGate;
        return "terminated";
      },
    });

    const tick = worker.tick();
    await recoveryStarted;
    expect(repo.requestCancellation(item.id)).toBe(true);
    finishRecovery();
    await expect(tick).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: stale.run.id,
        status: "cancelled",
        attemptNumber: 1,
      }),
    ]);
    expect(repo.listRuns(item.id)[0]?.attemptToken).not.toBe(oldToken);
    expect(repo.listRunStages(stale.run.id).map(({ stageKey, status }) => ({
      stageKey,
      status,
    }))).toEqual([
      { stageKey: "prepare", status: "skipped" },
      { stageKey: "plan", status: "skipped" },
      { stageKey: "plan_review", status: "skipped" },
      { stageKey: "execute", status: "cancelled" },
      { stageKey: "review", status: "skipped" },
    ]);
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.requeued");
    expect(repo.listRuns(item.id).some((run) => (
      run.status === "claimed" || run.status === "running" || run.status === "cancelling"
    ))).toBe(false);
  });

  it("settles a migrated general 1.0 retrying stage already at its attempt budget", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    useLegacyGeneralWorkflow(database, stale.run.id, "1.0.0");
    repo.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "running", {}, claimedAt);
    repo.transitionRunStage(stale.run.id, stale.run.attemptToken, "prepare", "passed", {}, claimedAt);
    database.prepare(`
      UPDATE run_stages SET status = 'retrying', attempt_count = 1
      WHERE run_id = ? AND stage_key = 'execute'
    `).run(stale.run.id);
    createExistingRunDirectories(directory, stale.run.id);
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    await expect(worker.tick()).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({
        id: stale.run.id,
        attemptNumber: 1,
        workflowVersion: "1.0.0",
        status: "failed",
      }),
    ]);
    expect(repo.listRunStages(stale.run.id).map(({ stageKey, status, attemptCount }) => ({
      stageKey,
      status,
      attemptCount,
    }))).toEqual([
      { stageKey: "prepare", status: "passed", attemptCount: 1 },
      { stageKey: "execute", status: "failed", attemptCount: 1 },
      { stageKey: "review", status: "skipped", attemptCount: 0 },
    ]);
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.requeued");
  });

  it("does not requeue a general run when stored definition validation fails after claim", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const originalClaimNext = repo.claimNext.bind(repo);
    repo.claimNext = (options) => {
      const claim = originalClaimNext(options);
      if (claim) {
        database.prepare("UPDATE runs SET workflow_version = '9.9.9' WHERE id = ?")
          .run(claim.run.id);
      }
      return claim;
    };
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
    });

    await expect(worker.tick()).resolves.toBe(true);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ workflowVersion: "9.9.9", status: "failed" }),
    ]);
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.requeued");
  });

  it("blocks a recovered general run with a skipped predecessor before unfinished work", async () => {
    const { repo, database, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date(Date.now() - 2_000);
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1_000, now: claimedAt })!;
    database.prepare(`
      UPDATE run_stages SET status = 'skipped'
      WHERE run_id = ? AND stage_key = 'prepare'
    `).run(stale.run.id);
    createExistingRunDirectories(directory, stale.run.id);
    const adapter = new StubAdapter([{
      status: "completed", artifacts: [],
      output: "must not run",
      exitCode: 0,
    }]);
    const worker = new Worker(repo, {
      adapters: [adapter],
      runtimeDirectory: directory,
      recoverProcess: async () => "not_running",
    });

    await expect(worker.tick()).resolves.toBe(false);

    expect(adapter.calls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, status: "failed" }),
    ]);
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.recovery_blocked");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.resumed");
    expect(repo.events(item.id).map((event) => event.type)).not.toContain("run.requeued");
  });

  it("terminates a proven-owned stale process group before resuming its run", async () => {
    if (process.platform === "win32") return;
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const stale = repo.claimNext({
      engine: "fake",
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    createExistingRunDirectories(directory, stale.run.id);
    const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).pathname;
    const processHandle = startProcess({
      command: process.execPath,
      args: [fixture, "wait"],
      stdin: "",
      signal: new AbortController().signal,
      onProcessStarted: (identity) => {
        repo.recordProcessIdentity(
          stale.run.id,
          stale.run.attemptToken,
          identity,
          new Date("2026-01-01T00:00:00.000Z"),
        );
      },
    });
    cleanups.push(() => {
      try {
        process.kill(-processHandle.pid, "SIGKILL");
      } catch {}
    });
    const worker = new Worker(repo, {
      adapters: [{
        ...readyFakeAdapter,
        name: "fake",
        async start() {
          expect(() => process.kill(-processHandle.pid, 0)).toThrow();
          return { status: "completed" as const, output: "retry", artifacts: [], exitCode: 0 };
        },
      }],
      runtimeDirectory: directory,
      recoverProcess: (identity) => terminateOwnedProcessGroup(identity, { killGraceMs: 20 }),
    });

    expect(await worker.tick()).toBe(true);
    await processHandle.result;

    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, attemptNumber: 1 }),
    ]);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(() => process.kill(-processHandle.pid, 0)).toThrow();
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.resumed");
  });

  it("recovers a complete stale identity after its matching process group already exited", async () => {
    if (process.platform === "win32") return;
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const claimedAt = new Date("2026-01-01T00:00:00.000Z");
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    createExistingRunDirectories(directory, stale.run.id);
    const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).pathname;
    const processHandle = startProcess({
      command: process.execPath,
      args: [fixture, "success"],
      stdin: "finished before recovery",
      signal: new AbortController().signal,
      onProcessStarted: (identity) => {
        repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, identity, claimedAt);
      },
    });
    expect((await processHandle.result).status).toBe("completed");
    expect(repo.listRuns(item.id)[0]).toMatchObject({
      processId: processHandle.pid,
      processGroupId: processHandle.pid,
    });
    expect(() => process.kill(-processHandle.pid, 0)).toThrow();
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", artifacts: [], output: "retried", exitCode: 0 }])],
      runtimeDirectory: directory,
      recoverProcess: (identity) => terminateOwnedProcessGroup(identity, { killGraceMs: 20 }),
    });

    expect(await worker.tick()).toBe(true);

    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, attemptNumber: 1 }),
    ]);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.events(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "run.resumed", data: expect.objectContaining({ process_recovery: "not_running" }) }),
    ]));
  });

  it("finalizes persisted cancellation after restart when the recorded process already exited", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-cancel-restart-"));
    const databasePath = join(directory, "agentos.sqlite");
    let database = openDatabase(databasePath);
    cleanups.push(() => {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    let repo = new AgentRepository(database);
    const item = enqueue(repo);
    const claimedAt = new Date("2026-01-01T00:00:00.000Z");
    const stale = repo.claimNext({ engine: "fake", leaseMs: 1, now: claimedAt })!;
    const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).pathname;
    const processHandle = startProcess({
      command: process.execPath,
      args: [fixture, "success"],
      stdin: "finished before cancellation recovery",
      signal: new AbortController().signal,
      onProcessStarted: (identity) => {
        repo.recordProcessIdentity(stale.run.id, stale.run.attemptToken, identity, claimedAt);
      },
    });
    expect((await processHandle.result).status).toBe("completed");
    expect(repo.requestCancellation(item.id)).toBe(true);
    database.close();

    database = openDatabase(databasePath);
    repo = new AgentRepository(database);
    let adapterCalls = 0;
    const worker = new Worker(repo, {
      adapters: [{
        ...readyFakeAdapter,
        name: "fake",
        async start() {
          adapterCalls += 1;
          return { status: "completed", artifacts: [], output: "must not launch" };
        },
      }],
      runtimeDirectory: directory,
      recoverProcess: (identity) => terminateOwnedProcessGroup(identity, { killGraceMs: 20 }),
    });

    expect(await worker.tick()).toBe(false);

    expect(adapterCalls).toBe(0);
    expect(repo.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repo.listRuns(item.id)[0]?.status).toBe("cancelled");
    expect(database.prepare("SELECT retry_consumed FROM runs WHERE id = ?").get(stale.run.id)).toEqual({
      retry_consumed: 0,
    });
    expect(repo.events(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "run.recovered",
        data: expect.objectContaining({ state: "cancelled", process_recovery: "not_running" }),
      }),
    ]));
  });

  it("persists and redacts scheduled worker failures", async () => {
    const { repo, directory } = createStore();
    const originalClaim = repo.claimNext.bind(repo);
    repo.claimNext = () => {
      throw new Error("Authorization: Bearer scheduler-secret");
    };
    cleanups.push(() => {
      repo.claimNext = originalClaim;
    });
    const worker = new Worker(repo, { pollMs: 5, runtimeDirectory: directory });

    worker.start();
    const deadline = Date.now() + 1_000;
    while (repo.listWorkerFailures().length === 0) {
      if (Date.now() > deadline) throw new Error("Worker failure was not persisted");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await worker.stop();

    expect(repo.listWorkerFailures()[0]).toMatchObject({
      scope: "scheduled_tick",
      errorSummary: "Authorization: [REDACTED]",
    });
    expect(JSON.stringify(repo.listWorkerFailures())).not.toContain("scheduler-secret");
    expect(existsSync(join(directory, "runs"))).toBe(true);
  });

  it("persists and redacts heartbeat failures before fencing the attempt", async () => {
    const { repo, directory } = createStore();
    enqueue(repo);
    const originalHeartbeat = repo.heartbeat.bind(repo);
    repo.heartbeat = () => {
      throw new Error("Authorization: Bearer heartbeat-secret");
    };
    cleanups.push(() => {
      repo.heartbeat = originalHeartbeat;
    });
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) => new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ status: "cancelled", output: "" }),
          { once: true },
        );
      }),
    };
    const worker = new Worker(repo, {
      adapters: [adapter],
      heartbeatMs: 5,
      runtimeDirectory: directory,
    });

    await worker.tick();

    expect(repo.listWorkerFailures()).toEqual([
      expect.objectContaining({
        scope: "heartbeat",
        errorSummary: "Authorization: [REDACTED]",
      }),
    ]);
  });

  it("recovers an expired lease before resuming the same run", async () => {
    const { repo, directory } = createStore();
    const item = enqueue(repo);
    const stale = repo.claimNext({
      engine: "fake",
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    createExistingRunDirectories(directory, stale.run.id);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{ status: "completed", artifacts: [], output: "recovered", exitCode: 0 }])],
      runtimeDirectory: directory,
    });

    await worker.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repo.listRuns(item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, attemptNumber: 1 }),
    ]);
    expect(repo.events(item.id).map((event) => event.type)).toContain("run.resumed");
  });

  it("does not persist a late result after the attempt loses its lease", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ status: "completed", artifacts: [], output: "late result", exitCode: 0 }),
            { once: true },
          );
        }),
    };
    const worker = new Worker(repo, { adapters: [adapter], heartbeatMs: 10, leaseMs: 1_000 });
    const tick = worker.tick();
    while (repo.getWorkItem(item.id)?.state !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    repo.recoverStaleRuns(new Date(Date.now() + 2_000));

    await tick;
    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    const finished = repo.events(item.id).filter((event) => event.type === "run.finished");
    expect(finished).toEqual([]);
  });

  it("blocks an item requesting an unknown adapter without retrying", async () => {
    const repo = createRepository();
    const item = repo.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Draft an update",
      workflow: "general",
      mode: "direct",
      yolo: false,
      payload: {},
      requested_engine: "unknown",
    });
    repo.transition(item.id, "ready");

    const worker = new Worker(repo);
    await worker.tick();
    expect(repo.getWorkItem(item.id)?.state).toBe("blocked");
  });

  it("redacts failed output, errors, diagnostics, and exact environment secrets before persistence", async () => {
    const original = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "opaque-worker-secret";
    cleanups.push(() => {
      if (original === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = original;
    });
    const { repo, database } = createStore();
    const item = enqueue(repo);
    const worker = new Worker(repo, {
      adapters: [new StubAdapter([{
        status: "failed",
        output: "Authorization: Bearer output-secret opaque-worker-secret",
        error: "Authorization: Bearer error-secret opaque-worker-secret",
        diagnostics: ["malformed Authorization: Bearer diagnostic-secret opaque-worker-secret"],
        transient: false,
        exitCode: 7,
      }])],
    });

    await worker.tick();
    const stored = database.prepare("SELECT output_text, error_summary FROM runs").get();
    const visible = JSON.stringify(stored);
    expect(visible).not.toContain("output-secret");
    expect(visible).not.toContain("error-secret");
    expect(visible).not.toContain("diagnostic-secret");
    expect(visible).not.toContain("opaque-worker-secret");
    expect(visible).toContain("malformed");
    expect(visible).toContain("[REDACTED]");
    expect(JSON.stringify(database.prepare("SELECT * FROM agent_invocations").all()))
      .not.toContain("opaque-worker-secret");
    expect(JSON.stringify(database.prepare("SELECT data_json FROM events").all()))
      .not.toContain("opaque-worker-secret");
    expect(repo.getWorkItem(item.id)?.state).toBe("failed");
  });

  it("treats a finish-time lost lease as nonfatal and remains able to process the retry", async () => {
    const repo = createRepository();
    const item = enqueue(repo);
    let calls = 0;
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start() {
        calls += 1;
        if (calls === 1) {
          repo.recoverStaleRuns(new Date(Date.now() + 61_000));
          return { status: "completed", artifacts: [], output: "late", exitCode: 0 };
        }
        return { status: "completed", artifacts: [], output: "current", exitCode: 0 };
      },
    };
    const worker = new Worker(repo, { adapters: [adapter] });

    await expect(worker.tick()).resolves.toBe(true);
    expect(repo.getWorkItem(item.id)?.state).toBe("ready");
    await expect(worker.tick()).resolves.toBe(true);
    expect(repo.getWorkItem(item.id)?.state).toBe("needs_review");
  });
});
