import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CodingWorktree } from "../src/git/coding-worktree.js";
import { GitCommandRunner } from "../src/git/command.js";
import { GitApplyAction } from "../src/git/git-apply.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";
import type { ProcessResult } from "../src/runner/process.js";
import { CODING_WORKFLOW_PACK } from "../src/workflows/pack.js";
import { writeWorkflowPackResult } from "../src/workflows/pack-result.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function gitBytes(cwd: string, args: readonly string[]): Buffer {
  return execFileSync("git", args, { cwd, encoding: "buffer" });
}

function prefixedHash(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function successfulTest(): Promise<ProcessResult> {
  return { status: "completed", output: "", error: "", exitCode: 0, truncated: false, lines: [] };
}

class FailingRetirement extends CodingWorktree {
  override async retireApplied(): Promise<void> {
    throw new Error("simulated retirement failure");
  }
}

class FailedPostMergeVerification extends GitCommandRunner {
  private merged = false;

  override async run(cwd: string, args: readonly string[]) {
    const result = await super.run(cwd, args);
    if (args[0] === "merge") this.merged = true;
    if (this.merged && args[0] === "rev-parse" && args[1] === "HEAD") {
      return { ...result, stdout: `${"0".repeat(40)}\n` };
    }
    return result;
  }
}

class MergeBarrier extends GitCommandRunner {
  readonly entered: Promise<void>;
  private enter!: () => void;
  private releaseBarrier!: () => void;
  private readonly barrier: Promise<void>;

  constructor() {
    super();
    this.entered = new Promise((resolve) => { this.enter = resolve; });
    this.barrier = new Promise((resolve) => { this.releaseBarrier = resolve; });
  }

  release(): void {
    this.releaseBarrier();
  }

  override async run(cwd: string, args: readonly string[]) {
    if (args[0] === "merge") {
      this.enter();
      await this.barrier;
    }
    return super.run(cwd, args);
  }
}

async function fixture(options: { binary?: boolean; yolo?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agentos-git-apply-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const primaryPath = join(root, "repository");
  const runDirectory = join(root, "run");
  mkdirSync(primaryPath);
  mkdirSync(runDirectory);
  git(primaryPath, ["init", "-b", "main"]);
  git(primaryPath, ["config", "user.name", "AgentOS Test"]);
  git(primaryPath, ["config", "user.email", "agentos@example.test"]);
  writeFileSync(join(primaryPath, "tracked.txt"), "base\n");
  git(primaryPath, ["add", "tracked.txt"]);
  git(primaryPath, ["commit", "-m", "initial"]);

  const databasePath = join(root, "agentos.sqlite");
  const database = openDatabase(databasePath);
  cleanups.push(() => database.close());
  const repository = new AgentRepository(database);
  const item = repository.ingest({
    source: "manual",
    source_event_id: `apply-${Date.now()}-${Math.random()}`,
    title: "Apply the reviewed change",
    workflow: "coding",
    mode: "direct",
    yolo: options.yolo ?? false,
    requested_engine: "cursor",
    payload: {
      instructions: "Change the fixture",
      repository_id: "agentos-test",
      base_ref: "main",
      repository: "agentos/test",
      relevant_specs: [],
    },
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "cursor_local" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");

  const registered = await new RepositoryInspector().inspectRegistration({
    id: "agentos-test",
    canonicalPath: primaryPath,
    allowedBaseBranches: ["main"],
    targetBranch: "main",
    testCommands: [[process.execPath, "-e", "process.exit(0)"]],
  });
  repository.registerRepository(registered);
  const codingWorktree = new CodingWorktree(repository, undefined, successfulTest);
  const workspace = await codingWorktree.prepare({
    workItemId: item.id,
    runId: claim.run.id,
    repository: registered,
    baseRef: "main",
    runDirectory,
  });
  writeFileSync(join(workspace.worktreePath, "tracked.txt"), "reviewed\n");
  if (options.binary) writeFileSync(join(workspace.worktreePath, "binary.bin"), Buffer.from([0, 255, 1, 2]));
  const evidence = await codingWorktree.finalize({ runId: claim.run.id });

  const profile = defaultProfileRegistry.resolve({
    role: "executor",
    requiredCapabilities: ["coding"],
    classification: "internal",
    requestedEngine: "cursor",
  }, { cursor_local: { status: "ready" } });
  const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
    workItemId: item.id,
    stageKey: "execute",
    role: "executor",
    resolvedProfile: profile,
  });
  const output = JSON.stringify({
    summary: "Changed the fixture.",
    changes: [{ path: "tracked.txt", purpose: "Exercise protected apply." }],
    verification: ["tests passed"],
  });
  repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
    status: "completed",
    result: { status: "completed", output, artifacts: [] },
  });
  const checkpoint = writeWorkflowPackResult(
    CODING_WORKFLOW_PACK,
    output,
    runDirectory,
    claim.run.id,
    invocation.id,
  );
  repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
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
  const workflowPackResult = {
    invocation_id: invocation.id,
    output_sha256: createHash("sha256").update(output).digest("hex"),
    pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
    result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
    result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
  };
  const payload = {
    repository_id: workspace.repositoryId,
    repository_identity: workspace.repositoryIdentity,
    base_ref: workspace.baseRef,
    base_commit: workspace.baseCommit,
    result_commit: evidence.resultCommit,
    target_branch: workspace.targetBranch,
    worktree_path: workspace.worktreePath,
    diff_sha256: evidence.diffSha256,
    test_evidence_sha256: evidence.testEvidenceSha256,
    invocation_id: invocation.id,
    pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
    workflow_pack_result: workflowPackResult,
  };
  repository.finishRun(claim.run.id, claim.run.attemptToken, {
    state: options.yolo ? "completed" : "needs_review",
    output,
    review: { action: "git.apply", payload, payloadHash: repository.reviewPayloadHash(payload) },
    artifacts: [{
      kind: "git.diff",
      path: evidence.diffPath,
      metadata: { bytes: evidence.diffBytes, sha256: evidence.diffSha256 },
    }, {
      kind: "git.tests",
      path: evidence.testEvidencePath,
      metadata: { bytes: evidence.testEvidenceBytes, sha256: evidence.testEvidenceSha256 },
    }],
  });
  const review = repository.listReviews(item.id)[0]!;
  return {
    database,
    databasePath,
    repository,
    item,
    run: claim.run,
    primaryPath,
    runDirectory,
    workspace,
    payload,
    review,
    codingWorktree,
    action: new GitApplyAction(repository, codingWorktree),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function replaceReviewPayload(context: Fixture, payload: typeof context.payload): string {
  context.database.exec("DROP TRIGGER reviews_binding_immutable");
  const payloadHash = context.repository.reviewPayloadHash(payload);
  const review = context.repository.getReview(context.review.id)!;
  const binding = { ...review.binding!, payloadHash };
  const bindingJson = JSON.stringify(binding);
  context.database.prepare(`
    UPDATE reviews SET payload_json = ?, payload_hash = ?, binding_json = ?, binding_hash = ?
    WHERE id = ?
  `).run(JSON.stringify(payload), payloadHash, bindingJson, prefixedHash(bindingJson), review.id);
  return payloadHash;
}

function rewriteImmutable(path: string, bytes: Buffer): void {
  chmodSync(path, 0o600);
  writeFileSync(path, bytes);
  chmodSync(path, 0o400);
}

describe("GitApplyAction", () => {
  it("applies only the exact reviewed direct-child commit and settles all bound state", async () => {
    const context = await fixture();
    const approved = await context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    );

    expect(approved.status).toBe("approved");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("applied");
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("completed");
    expect(context.repository.listRunStages(context.run.id).find(({ stageKey }) => stageKey === "review")?.status)
      .toBe("passed");
    expect(context.repository.listActiveNotifications().some(({ kind }) => kind === "approval_requested"))
      .toBe(false);
    expect(context.database.prepare(`
      SELECT status FROM notification_outbox WHERE dedupe_key = ?
    `).get(`approval_requested:${context.review.id}`)).toEqual({ status: "settled" });
    expect(context.repository.events(context.item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review.approved" }),
      expect.objectContaining({ type: "coding.workspace_applied" }),
      expect.objectContaining({ type: "work.transitioned", data: expect.objectContaining({ to: "completed" }) }),
      expect.objectContaining({ type: "stage.transitioned", data: expect.objectContaining({ stage_key: "review", to: "passed" }) }),
    ]));
    expect(existsSync(context.workspace.worktreePath)).toBe(false);
    expect(git(context.primaryPath, ["branch", "--list", context.workspace.branchName])).toBe("");
  });

  it("applies an exact reviewed binary diff", async () => {
    const context = await fixture({ binary: true });

    await context.action.approve(context.review.id, context.review.payloadHash, "local-user");

    expect(readFileSync(join(context.primaryPath, "binary.bin"))).toEqual(Buffer.from([0, 255, 1, 2]));
  });

  it("fences a concurrent rejection once approval enters the mutation window", async () => {
    const context = await fixture();
    const barrier = new MergeBarrier();
    const action = new GitApplyAction(context.repository, context.codingWorktree, barrier);
    const approval = action.approve(context.review.id, context.review.payloadHash, "local-user");
    await barrier.entered;
    const competingDatabase = openDatabase(context.databasePath);
    const competingRepository = new AgentRepository(competingDatabase);

    let rejectionError: unknown;
    try {
      competingRepository.rejectReview(
        context.review.id,
        context.review.payloadHash,
        "other-user",
      );
    } catch (error) {
      rejectionError = error;
    }
    let genericApprovalError: unknown;
    try {
      competingRepository.approveReview(
        context.review.id,
        context.review.payloadHash,
        "other-user",
      );
    } catch (error) {
      genericApprovalError = error;
    } finally {
      competingDatabase.close();
      barrier.release();
    }
    const approvalOutcome = await approval.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(rejectionError).toEqual(expect.objectContaining({
      message: expect.stringMatching(/Git apply mutation is in progress/i),
    }));
    expect(genericApprovalError).toEqual(expect.objectContaining({
      message: expect.stringMatching(/Git apply mutation is in progress/i),
    }));
    if (!("value" in approvalOutcome)) throw approvalOutcome.error;
    const approved = approvalOutcome.value;
    expect(approved.status).toBe("approved");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(context.repository.getReview(context.review.id)?.status).toBe("approved");
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("completed");
  });

  it("keeps protected apply approvable when YOLO skipped only the output-review stage", async () => {
    const context = await fixture({ yolo: true });
    expect(context.repository.listRunStages(context.run.id).find(({ stageKey }) => stageKey === "review")?.status)
      .toBe("skipped");

    const approved = await context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    );

    expect(approved.status).toBe("approved");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("completed");
  });

  it("does not mutate review or repository state when the requested payload hash is stale", async () => {
    const context = await fixture();
    const before = {
      head: git(context.primaryPath, ["rev-parse", "HEAD"]),
      review: context.repository.getReview(context.review.id),
      workspace: context.repository.getCodingWorkspaceByRun(context.run.id),
      item: context.repository.getWorkItem(context.item.id),
    };

    await expect(context.action.approve(
      context.review.id,
      `sha256:${"0".repeat(64)}`,
      "local-user",
    )).rejects.toThrow(/payload hash/i);

    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(before.head);
    expect(context.repository.getReview(context.review.id)).toEqual(before.review);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toEqual(before.workspace);
    expect(context.repository.getWorkItem(context.item.id)).toEqual(before.item);
  });

  it("keeps generic approval closed and explicit rejection database-only", async () => {
    const generic = await fixture();
    expect(() => generic.repository.approveReview(
      generic.review.id,
      generic.review.payloadHash,
      "local-user",
    )).toThrow(/trusted dispatcher/i);
    expect(git(generic.primaryPath, ["rev-parse", "HEAD"])).toBe(generic.payload.base_commit);

    const rejected = await fixture();
    const decision = rejected.repository.rejectReview(
      rejected.review.id,
      rejected.review.payloadHash,
      "local-user",
    );
    expect(decision.status).toBe("rejected");
    expect(git(rejected.primaryPath, ["rev-parse", "HEAD"])).toBe(rejected.payload.base_commit);
    expect(rejected.repository.getWorkItem(rejected.item.id)?.state).toBe("blocked");
    expect(rejected.repository.getCodingWorkspaceByRun(rejected.run.id)?.status).toBe("review_pending");
  });

  it("does not roll back an applied target when safe worktree retirement fails", async () => {
    const context = await fixture();
    const action = new GitApplyAction(
      context.repository,
      new FailingRetirement(context.repository),
    );

    const approved = await action.approve(context.review.id, context.review.payloadHash, "local-user");

    expect(approved.status).toBe("approved");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("applied");
    expect(context.repository.listWorkerFailures().at(-1)).toMatchObject({ scope: "git.apply.retire" });
  });

  it("records failed post-merge verification without approving or resetting the applied branch", async () => {
    const context = await fixture();
    const action = new GitApplyAction(
      context.repository,
      new CodingWorktree(context.repository),
      new FailedPostMergeVerification(),
    );

    await expect(action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/post-merge verification/i);

    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("review_pending");
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("needs_review");
    expect(context.repository.listWorkerFailures().at(-1)).toMatchObject({ scope: "git.apply" });
    expect(context.repository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id, mutationStartedAt: expect.any(String) }),
    ]);
  });

  it.each([
    {
      name: "execution binding",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER reviews_binding_immutable");
        const review = context.repository.getReview(context.review.id)!;
        const binding = { ...review.binding!, policySnapshotHash: `sha256:${"0".repeat(64)}` };
        const json = JSON.stringify(binding);
        context.database.prepare("UPDATE reviews SET binding_json = ?, binding_hash = ? WHERE id = ?")
          .run(json, prefixedHash(json), review.id);
      },
    },
    {
      name: "catalog identity",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER repository_catalog_identity_immutable");
        context.database.prepare("UPDATE repository_catalog SET repository_identity = ? WHERE id = ?")
          .run(`sha256:${"0".repeat(64)}`, context.payload.repository_id);
      },
    },
    {
      name: "catalog canonical path",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER repository_catalog_identity_immutable");
        context.database.prepare("UPDATE repository_catalog SET canonical_path = ? WHERE id = ?")
          .run(context.runDirectory, context.payload.repository_id);
      },
    },
    {
      name: "catalog target branch",
      mutate(context: Fixture) {
        git(context.primaryPath, ["branch", "other"]);
        context.database.prepare("UPDATE repository_catalog SET target_branch = 'other' WHERE id = ?")
          .run(context.payload.repository_id);
      },
    },
    {
      name: "primary branch",
      mutate(context: Fixture) {
        git(context.primaryPath, ["checkout", "-b", "other"]);
      },
    },
    {
      name: "dirty primary status",
      mutate(context: Fixture) {
        writeFileSync(join(context.primaryPath, "untracked.txt"), "dirty\n");
      },
    },
    {
      name: "base commit",
      mutate(context: Fixture) {
        writeFileSync(join(context.primaryPath, "tracked.txt"), "moved base\n");
        git(context.primaryPath, ["add", "tracked.txt"]);
        git(context.primaryPath, ["commit", "-m", "move primary base"]);
      },
    },
    {
      name: "workspace result commit",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE coding_workspaces SET result_commit = ? WHERE run_id = ?")
          .run(context.payload.base_commit, context.run.id);
      },
    },
    {
      name: "direct-parent relationship",
      mutate(context: Fixture) {
        writeFileSync(join(context.workspace.worktreePath, "tracked.txt"), "second reviewed commit\n");
        git(context.workspace.worktreePath, ["add", "tracked.txt"]);
        git(context.workspace.worktreePath, ["commit", "-m", `AgentOS result for ${context.item.id}`]);
        const resultCommit = git(context.workspace.worktreePath, ["rev-parse", "HEAD"]);
        const diff = gitBytes(context.primaryPath, [
          "diff", "--binary", `${context.payload.base_commit}..${resultCommit}`, "--",
        ]);
        const diffHash = prefixedHash(diff);
        const diffPath = join(context.runDirectory, "git.diff");
        rewriteImmutable(diffPath, diff);
        context.database.prepare(`
          UPDATE artifacts SET metadata_json = ? WHERE work_item_id = ? AND kind = 'git.diff'
        `).run(JSON.stringify({ bytes: diff.length, sha256: diffHash }), context.item.id);
        context.database.prepare(`
          UPDATE coding_workspaces SET result_commit = ?, diff_sha256 = ? WHERE run_id = ?
        `).run(resultCommit, diffHash, context.run.id);
        replaceReviewPayload(context, { ...context.payload, result_commit: resultCommit, diff_sha256: diffHash });
      },
    },
    {
      name: "diff evidence bytes and hash",
      mutate(context: Fixture) {
        const path = join(context.runDirectory, "git.diff");
        rewriteImmutable(path, Buffer.concat([readFileSync(path), Buffer.from("tampered\n")]));
      },
    },
    {
      name: "test evidence bytes and hash",
      mutate(context: Fixture) {
        const path = join(context.runDirectory, "git.tests");
        rewriteImmutable(path, Buffer.concat([readFileSync(path), Buffer.from("tampered\n")]));
      },
    },
    {
      name: "worktree registration",
      mutate(context: Fixture) {
        git(context.primaryPath, ["worktree", "remove", context.workspace.worktreePath]);
      },
    },
    {
      name: "workspace path binding",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE coding_workspaces SET worktree_path = ? WHERE run_id = ?")
          .run(join(context.runDirectory, "other-worktree"), context.run.id);
      },
    },
    {
      name: "worktree HEAD",
      mutate(context: Fixture) {
        writeFileSync(join(context.workspace.worktreePath, "tracked.txt"), "changed head\n");
        git(context.workspace.worktreePath, ["add", "tracked.txt"]);
        git(context.workspace.worktreePath, ["commit", "-m", "unexpected commit"]);
      },
    },
    {
      name: "invocation binding",
      mutate(context: Fixture) {
        const invocationId = "missing-invocation";
        replaceReviewPayload(context, {
          ...context.payload,
          invocation_id: invocationId,
          workflow_pack_result: { ...context.payload.workflow_pack_result, invocation_id: invocationId },
        });
      },
    },
    {
      name: "workflow pack contract",
      mutate(context: Fixture) {
        const hash = "0".repeat(64);
        replaceReviewPayload(context, {
          ...context.payload,
          pack_contract_sha256: hash,
          workflow_pack_result: { ...context.payload.workflow_pack_result, pack_contract_sha256: hash },
        });
      },
    },
  ])("rejects a changed $name without settling any protected state", async ({ mutate }) => {
    const context = await fixture();
    await mutate(context);
    const currentReview = context.repository.getReview(context.review.id)!;
    const before = {
      head: git(context.primaryPath, ["rev-parse", "HEAD"]),
      review: currentReview,
      workspace: context.repository.getCodingWorkspaceByRun(context.run.id),
      item: context.repository.getWorkItem(context.item.id),
    };

    await expect(context.action.approve(
      currentReview.id,
      currentReview.payloadHash,
      "local-user",
    )).rejects.toThrow();

    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(before.head);
    expect(context.repository.getReview(currentReview.id)).toEqual(before.review);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toEqual(before.workspace);
    expect(context.repository.getWorkItem(context.item.id)).toEqual(before.item);
    expect(context.repository.listGitApplyMutationClaims()).toEqual([]);
  });
});
