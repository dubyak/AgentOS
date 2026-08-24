import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CodingWorktree } from "../src/git/coding-worktree.js";
import {
  GitCommandRunner,
  type GitCommandBufferResult,
  type GitCommandOptions,
} from "../src/git/command.js";
import { GitApplyAction, GitApplyBindingValidator } from "../src/git/git-apply.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";
import type { ProcessResult } from "../src/runner/process.js";
import { CODING_WORKFLOW_PACK } from "../src/workflows/pack.js";
import { writeWorkflowPackResult } from "../src/workflows/pack-result.js";
import { Worker } from "../src/runner/worker.js";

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
  private synchronized = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (args.includes("read-tree") && args.includes("-m")) this.synchronized = true;
    if (this.synchronized && args.includes("rev-list")) {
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

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    if (args.includes("rev-parse") && args.includes("--git-path") && args.at(-1) === "index") {
      this.enter();
      await this.barrier;
    }
    return super.run(cwd, args, options);
  }
}

class CheckoutSyncBarrier extends GitCommandRunner {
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

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    if (args.includes("read-tree") && args.includes("-m")) {
      this.enter();
      await this.barrier;
    }
    return super.run(cwd, args, options);
  }
}

class CrashAfterTargetRefAdvance extends GitCommandRunner {
  private merged = false;
  private interrupted = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (args.includes("merge")) this.merged = true;
    if (this.merged && !this.interrupted && args.includes("symbolic-ref")) {
      this.interrupted = true;
      throw new Error("simulated process interruption after target ref advance");
    }
    return result;
  }
}

class CrashAfterCheckoutMaterialization extends GitCommandRunner {
  private materialized = false;
  private interrupted = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (args.includes("read-tree") && args.includes("-m")) this.materialized = true;
    if (this.materialized && !this.interrupted && args.includes("symbolic-ref")) {
      this.interrupted = true;
      throw new Error("simulated process interruption after checkout materialization");
    }
    return result;
  }
}

class CrashAfterPrimaryIndexInstall extends GitCommandRunner {
  private materialized = false;
  private interrupted = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (args.includes("read-tree") && args.includes("-m")) this.materialized = true;
    if (
      this.materialized
      && !this.interrupted
      && args.includes("rev-list")
    ) {
      this.interrupted = true;
      throw new Error("simulated process interruption after primary index install");
    }
    return result;
  }
}

class BypassSubmoduleGateUntilRefAdvance extends CrashAfterTargetRefAdvance {
  override async runBuffer(
    cwd: string,
    args: readonly string[],
    options: GitCommandOptions = {},
  ): Promise<GitCommandBufferResult> {
    if (
      args.slice(-4).join("\0") === ["ls-files", "--stage", "-z", "--"].join("\0")
      || (
        args.at(-5) === "ls-tree"
        && args.at(-4) === "-r"
        && args.at(-3) === "-z"
        && args.at(-1) === "--"
      )
    ) {
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return super.runBuffer(cwd, args, options);
  }
}

class LegacySubmoduleFixtureGitRunner extends GitCommandRunner {
  override async runBuffer(
    cwd: string,
    args: readonly string[],
    options: GitCommandOptions = {},
  ): Promise<GitCommandBufferResult> {
    if (
      args.slice(-4).join("\0") === ["ls-files", "-s", "-z", "--"].join("\0")
      || (
        args.at(-5) === "ls-tree"
        && args.at(-4) === "-r"
        && args.at(-3) === "-z"
        && args.at(-1) === "--"
      )
    ) {
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return super.runBuffer(cwd, args, options);
  }
}

async function fixture(options: {
  binary?: boolean;
  gitlink?: boolean;
  gitlinkChange?: boolean;
  structural?: boolean;
  yolo?: boolean;
} = {}) {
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
  let gitlinkBaseCommit: string | undefined;
  let gitlinkResultCommit: string | undefined;
  let submodulePath: string | undefined;
  if (options.gitlink) {
    submodulePath = join(root, "local-submodule");
    mkdirSync(submodulePath);
    git(submodulePath, ["init", "-b", "main"]);
    git(submodulePath, ["config", "user.name", "AgentOS Test"]);
    git(submodulePath, ["config", "user.email", "agentos@example.test"]);
    writeFileSync(join(submodulePath, "version.txt"), "one\n");
    git(submodulePath, ["add", "version.txt"]);
    git(submodulePath, ["commit", "-m", "submodule one"]);
    gitlinkBaseCommit = git(submodulePath, ["rev-parse", "HEAD"]);
    git(primaryPath, [
      "-c", "protocol.file.allow=always", "submodule", "add", submodulePath, "dependency",
    ]);
    git(primaryPath, ["config", "-f", ".gitmodules", "submodule.dependency.ignore", "all"]);
  }
  if (options.structural) {
    writeFileSync(join(primaryPath, "deleted.txt"), "delete me\n");
    writeFileSync(join(primaryPath, "renamed.txt"), "rename me\n");
    writeFileSync(join(primaryPath, "binary.bin"), Buffer.from([0, 1, 2]));
  }
  git(primaryPath, ["add", options.structural || options.gitlink ? "." : "tracked.txt"]);
  git(primaryPath, ["commit", "-m", "initial"]);
  if (submodulePath !== undefined) {
    writeFileSync(join(submodulePath, "version.txt"), "two\n");
    git(submodulePath, ["add", "version.txt"]);
    git(submodulePath, ["commit", "-m", "submodule two"]);
    gitlinkResultCommit = git(submodulePath, ["rev-parse", "HEAD"]);
  }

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
  const codingWorktree = new CodingWorktree(
    repository,
    options.gitlink ? new LegacySubmoduleFixtureGitRunner() : undefined,
    successfulTest,
  );
  const workspace = await codingWorktree.prepare({
    workItemId: item.id,
    runId: claim.run.id,
    repository: registered,
    baseRef: "main",
    runDirectory,
  });
  if (gitlinkResultCommit !== undefined && options.gitlinkChange !== false) {
    git(workspace.worktreePath, [
      "-c", "protocol.file.allow=always", "submodule", "update", "--init", "dependency",
    ]);
    git(join(workspace.worktreePath, "dependency"), ["checkout", gitlinkResultCommit]);
  }
  writeFileSync(join(workspace.worktreePath, "tracked.txt"), "reviewed\n");
  if (options.binary) writeFileSync(join(workspace.worktreePath, "binary.bin"), Buffer.from([0, 255, 1, 2]));
  if (options.structural) {
    rmSync(join(workspace.worktreePath, "deleted.txt"));
    renameSync(join(workspace.worktreePath, "renamed.txt"), join(workspace.worktreePath, "moved.txt"));
    writeFileSync(join(workspace.worktreePath, "binary.bin"), Buffer.from([0, 255, 1, 2]));
  }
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
    gitlinkBaseCommit,
    gitlinkResultCommit,
    submodulePath,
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

function installHidingDiffDriver(
  context: Fixture,
  kind: "external" | "textconv",
): string {
  const marker = join(context.runDirectory, `${kind}-diff-marker`);
  const command = join(context.runDirectory, `${kind}-diff`);
  writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nprintf 'hidden\\n'\n`, { mode: 0o700 });
  if (kind === "external") {
    git(context.primaryPath, ["config", "diff.external", command]);
  } else {
    writeFileSync(join(context.primaryPath, ".git", "info", "attributes"), "tracked.txt diff=malicious\n");
    git(context.primaryPath, ["config", "diff.malicious.textconv", command]);
  }
  return marker;
}

function installFsmonitor(context: Fixture): string {
  const marker = join(context.runDirectory, "fsmonitor-marker");
  const command = join(context.runDirectory, "fsmonitor");
  writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nprintf '\\0'\n`, { mode: 0o700 });
  git(context.primaryPath, ["config", "core.fsmonitor", command]);
  return marker;
}

function installNestedCleanFilter(context: Fixture): { marker: string; nestedFile: string } {
  const nestedPath = join(context.primaryPath, "dependency");
  const marker = join(context.runDirectory, "nested-clean-filter-marker");
  const filter = join(context.runDirectory, "nested-clean-filter");
  const infoDirectory = join(git(nestedPath, ["rev-parse", "--absolute-git-dir"]), "info");
  const attributes = join(infoDirectory, "attributes");
  mkdirSync(infoDirectory, { recursive: true });
  writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
  writeFileSync(attributes, "version.txt filter=agentos-marker\n");
  git(nestedPath, ["config", "filter.agentos-marker.clean", filter]);
  git(nestedPath, ["config", "filter.agentos-marker.required", "true"]);
  const nestedFile = join(nestedPath, "version.txt");
  writeFileSync(nestedFile, "bad\n");
  git(nestedPath, ["status", "--porcelain=v2"]);
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  return { marker, nestedFile };
}

function dependencyGitlink(repositoryPath: string, ref = "HEAD"): string | undefined {
  return git(repositoryPath, ["ls-tree", ref, "dependency"]).split(/\s+/)[2];
}

function dependencyIndexGitlink(repositoryPath: string): string | undefined {
  return git(repositoryPath, ["ls-files", "--stage", "dependency"]).split(/\s+/)[1];
}

describe("GitApplyAction", () => {
  it.each([
    {
      name: "review payload hash",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER reviews_binding_immutable");
        context.database.prepare("UPDATE reviews SET payload_hash = ? WHERE id = ?")
          .run(`sha256:${"0".repeat(64)}`, context.review.id);
      },
    },
    {
      name: "review action",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER reviews_binding_immutable");
        context.database.prepare("UPDATE reviews SET action = 'agent.output' WHERE id = ?").run(context.review.id);
      },
    },
    {
      name: "review status",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE reviews SET status = 'rejected' WHERE id = ?").run(context.review.id);
      },
    },
    {
      name: "claim token",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE reviews SET mutation_claim_token = ? WHERE id = ?")
          .run(crypto.randomUUID(), context.review.id);
      },
    },
    {
      name: "work item state",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(context.item.id);
      },
    },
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
      name: "run workflow binding",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE runs SET workflow_version = '3.0.0' WHERE id = ?").run(context.run.id);
      },
    },
    {
      name: "review stage",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE run_stages SET status = 'failed' WHERE run_id = ? AND stage_key = 'review'")
          .run(context.run.id);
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
      name: "catalog identity",
      mutate(context: Fixture) {
        context.database.exec("DROP TRIGGER repository_catalog_identity_immutable");
        context.database.prepare("UPDATE repository_catalog SET repository_identity = ? WHERE id = ?")
          .run(`sha256:${"0".repeat(64)}`, context.payload.repository_id);
      },
    },
    {
      name: "primary branch",
      mutate(context: Fixture) {
        git(context.primaryPath, ["checkout", "-b", "other"]);
      },
    },
    {
      name: "primary status",
      mutate(context: Fixture) {
        writeFileSync(join(context.primaryPath, "untracked.txt"), "dirty\n");
      },
    },
    {
      name: "primary HEAD and target ref",
      mutate(context: Fixture, primary: "base" | "result") {
        git(context.primaryPath, [
          "update-ref",
          `refs/heads/${context.payload.target_branch}`,
          primary === "base" ? context.payload.result_commit : context.payload.base_commit,
        ]);
      },
    },
    {
      name: "payload repository id",
      mutate(context: Fixture) {
        replaceReviewPayload(context, { ...context.payload, repository_id: "other-repository" });
      },
    },
    {
      name: "workspace repository identity",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE coding_workspaces SET repository_identity = ? WHERE run_id = ?")
          .run(`sha256:${"0".repeat(64)}`, context.run.id);
      },
    },
    {
      name: "workspace repository id",
      mutate(context: Fixture) {
        context.database.prepare(`
          INSERT INTO repository_catalog (
            id, canonical_path, repository_identity, allowed_base_branches_json,
            target_branch, test_commands_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          "other-repository",
          context.runDirectory,
          `sha256:${"0".repeat(64)}`,
          JSON.stringify(["main"]),
          "main",
          "[]",
          new Date().toISOString(),
          new Date().toISOString(),
        );
        context.database.prepare("UPDATE coding_workspaces SET repository_id = ? WHERE run_id = ?")
          .run("other-repository", context.run.id);
      },
    },
    {
      name: "workspace base ref",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE coding_workspaces SET base_ref = 'other' WHERE run_id = ?")
          .run(context.run.id);
      },
    },
    {
      name: "workspace branch",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE coding_workspaces SET branch_name = 'agentos/other' WHERE run_id = ?")
          .run(context.run.id);
      },
    },
    {
      name: "worktree branch",
      mutate(context: Fixture) {
        git(context.workspace.worktreePath, ["checkout", "-b", "unexpected"]);
      },
    },
    {
      name: "worktree status",
      mutate(context: Fixture) {
        writeFileSync(join(context.workspace.worktreePath, "untracked.txt"), "dirty\n");
      },
    },
    ...([
      ["workspace base commit", "base_commit", "0".repeat(40)],
      ["workspace result commit", "result_commit", "0".repeat(40)],
      ["workspace target branch", "target_branch", "other"],
      ["workspace path", "worktree_path", "/tmp/other-worktree"],
      ["workspace diff hash", "diff_sha256", `sha256:${"0".repeat(64)}`],
      ["workspace test hash", "test_evidence_sha256", `sha256:${"0".repeat(64)}`],
      ["workspace status", "status", "blocked"],
    ] as const).map(([name, column, value]) => ({
      name,
      mutate(context: Fixture) {
        context.database.prepare(`UPDATE coding_workspaces SET ${column} = ? WHERE run_id = ?`)
          .run(value, context.run.id);
      },
    })),
    {
      name: "invocation execution stage",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE agent_invocations SET stage_key = 'plan' WHERE id = ?")
          .run(context.payload.invocation_id);
      },
    },
    {
      name: "invocation role",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE agent_invocations SET role = 'reviewer' WHERE id = ?")
          .run(context.payload.invocation_id);
      },
    },
    {
      name: "invocation result",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE agent_invocations SET result_json = ? WHERE id = ?")
          .run(JSON.stringify({ status: "completed", output: "{}", artifacts: [] }), context.payload.invocation_id);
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
    {
      name: "workflow result binding",
      mutate(context: Fixture) {
        replaceReviewPayload(context, {
          ...context.payload,
          workflow_pack_result: {
            ...context.payload.workflow_pack_result,
            output_sha256: "0".repeat(64),
          },
        });
      },
    },
    ...(["result_contract_version", "result_contract_sha256"] as const).map((field) => ({
      name: `workflow result ${field}`,
      mutate(context: Fixture) {
        replaceReviewPayload(context, {
          ...context.payload,
          workflow_pack_result: {
            ...context.payload.workflow_pack_result,
            [field]: field === "result_contract_version" ? "0.0.0" : "0".repeat(64),
          },
        });
      },
    })),
    {
      name: "result artifact metadata",
      mutate(context: Fixture) {
        context.database.prepare("UPDATE artifacts SET metadata_json = ? WHERE work_item_id = ? AND kind = 'coding.result'")
          .run(JSON.stringify({ bytes: 0 }), context.item.id);
      },
    },
    {
      name: "result artifact path",
      mutate(context: Fixture) {
        const diffPath = context.repository.listArtifacts(context.item.id)
          .find(({ kind }) => kind === "git.diff")!.path;
        context.database.prepare("UPDATE artifacts SET path = ? WHERE work_item_id = ? AND kind = 'coding.result'")
          .run(diffPath, context.item.id);
      },
    },
    ...(["git.diff", "git.tests"] as const).flatMap((kind) => [{
      name: `${kind} artifact metadata`,
      mutate(context: Fixture) {
        const artifact = context.repository.listArtifacts(context.item.id).find((entry) => entry.kind === kind)!;
        const metadata = artifact.metadata as { bytes: number; sha256: string };
        context.database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?")
          .run(JSON.stringify({ ...metadata, bytes: metadata.bytes + 1 }), artifact.id);
      },
    }, {
      name: `${kind} artifact bytes`,
      mutate(context: Fixture) {
        const artifact = context.repository.listArtifacts(context.item.id).find((entry) => entry.kind === kind)!;
        rewriteImmutable(artifact.path, Buffer.concat([readFileSync(artifact.path), Buffer.from("tampered\n")]));
      },
    }]),
    {
      name: "result artifact bytes",
      mutate(context: Fixture) {
        rewriteImmutable(
          context.repository.listArtifacts(context.item.id).find(({ kind }) => kind === "coding.result")!.path,
          Buffer.from("{}\n"),
        );
      },
    },
  ])("rejects changed $name through both recovery states", async ({ mutate }) => {
    for (const primary of ["base", "result"] as const) {
      const context = await fixture();
      const claim = context.repository.claimGitApplyReview(
        context.review.id,
        context.review.payloadHash,
        context.review.binding,
      ).claim;
      const validator = new GitApplyBindingValidator(context.repository);
      if (primary === "result") {
        const base = await validator.validate({
          reviewId: context.review.id,
          payloadHash: context.review.payloadHash,
          claimToken: claim.token,
          mutationStarted: false,
          primary: "base",
        });
        context.repository.markGitApplyMutationStarted(
          context.review.id,
          context.review.payloadHash,
          claim.token,
          base.databaseSnapshot,
        );
        git(context.primaryPath, ["merge", "--ff-only", context.payload.result_commit]);
      }
      await mutate(context, primary);
      expect(context.repository.listGitApplyMutationClaims()).toEqual([
        expect.objectContaining({ reviewId: context.review.id }),
      ]);

      await expect(validator.validate({
        reviewId: context.review.id,
        payloadHash: context.repository.getReview(context.review.id)?.payloadHash ?? context.review.payloadHash,
        claimToken: claim.token,
        mutationStarted: primary === "result",
        primary,
      })).rejects.toThrow();
    }
  });

  it.each(["base", "result"] as const)("accepts the exact immutable binding at %s recovery", async (primary) => {
    const context = await fixture();
    const claim = context.repository.claimGitApplyReview(
      context.review.id,
      context.review.payloadHash,
      context.review.binding,
    ).claim;
    const validator = new GitApplyBindingValidator(context.repository);
    if (primary === "result") {
      const base = await validator.validate({
        reviewId: context.review.id,
        payloadHash: context.review.payloadHash,
        claimToken: claim.token,
        mutationStarted: false,
        primary: "base",
      });
      context.repository.markGitApplyMutationStarted(
        context.review.id,
        context.review.payloadHash,
        claim.token,
        base.databaseSnapshot,
      );
      git(context.primaryPath, ["merge", "--ff-only", context.payload.result_commit]);
    }

    await expect(validator.validate({
      reviewId: context.review.id,
      payloadHash: context.review.payloadHash,
      claimToken: claim.token,
      mutationStarted: primary === "result",
      primary,
    })).resolves.toMatchObject({ review: { id: context.review.id }, payload: context.payload });
  });

  it.each([
    {
      name: "workspace",
      mutate(database: Fixture["database"], context: Fixture) {
        database.prepare("UPDATE coding_workspaces SET base_ref = 'other' WHERE run_id = ?")
          .run(context.run.id);
      },
    },
    {
      name: "catalog",
      mutate(database: Fixture["database"], context: Fixture) {
        database.prepare("UPDATE repository_catalog SET target_branch = 'other' WHERE id = ?")
          .run(context.payload.repository_id);
      },
    },
    {
      name: "artifact",
      mutate(database: Fixture["database"], context: Fixture) {
        const artifact = context.repository.listArtifacts(context.item.id).find(({ kind }) => kind === "git.tests")!;
        const metadata = artifact.metadata as { bytes: number; sha256: string };
        database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?")
          .run(JSON.stringify({ ...metadata, bytes: metadata.bytes + 1 }), artifact.id);
      },
    },
    {
      name: "invocation",
      mutate(database: Fixture["database"], context: Fixture) {
        database.prepare("UPDATE agent_invocations SET role = 'reviewer' WHERE id = ?")
          .run(context.payload.invocation_id);
      },
    },
    {
      name: "workflow pack",
      mutate(database: Fixture["database"], context: Fixture) {
        database.prepare("UPDATE runs SET workflow_version = '3.0.0' WHERE id = ?").run(context.run.id);
      },
    },
  ])("transactionally refuses a post-validation $name change", async ({ mutate }) => {
    for (const primary of ["base", "result"] as const) {
      const context = await fixture();
      const secondDatabase = openDatabase(context.databasePath);
      cleanups.push(() => secondDatabase.close());
      const claim = context.repository.claimGitApplyReview(
        context.review.id,
        context.review.payloadHash,
        context.review.binding,
      ).claim;
      const validator = new GitApplyBindingValidator(context.repository);
      const base = await validator.validate({
        reviewId: context.review.id,
        payloadHash: context.review.payloadHash,
        claimToken: claim.token,
        mutationStarted: false,
        primary: "base",
      });
      let validated = base;
      if (primary === "result") {
        context.repository.markGitApplyMutationStarted(
          context.review.id,
          context.review.payloadHash,
          claim.token,
          base.databaseSnapshot,
        );
        git(context.primaryPath, ["merge", "--ff-only", context.payload.result_commit]);
        validated = await validator.validate({
          reviewId: context.review.id,
          payloadHash: context.review.payloadHash,
          claimToken: claim.token,
          mutationStarted: true,
          primary: "result",
        });
      }
      mutate(secondDatabase, context);

      if (primary === "base") {
        expect(() => context.repository.releaseGitApplyMutationClaim(
          context.review.id,
          context.review.payloadHash,
          claim.token,
          validated.databaseSnapshot,
        )).toThrow(/database binding changed/i);
      } else {
        expect(() => context.repository.settleGitApplyReview(
          context.review.id,
          context.review.payloadHash,
          claim.token,
          validated.databaseSnapshot,
          "test",
          context.review.binding,
        )).toThrow(/database binding changed/i);
      }
      expect(context.repository.listGitApplyMutationClaims()).toEqual([
        expect.objectContaining({ reviewId: context.review.id }),
      ]);
      expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
      expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("review_pending");
    }
  }, 15_000);

  it("refuses a normal apply when the catalog changes after validation but before mutation starts", async () => {
    const context = await fixture();
    const secondDatabase = openDatabase(context.databasePath);
    cleanups.push(() => secondDatabase.close());
    class CatalogBarrier extends GitCommandRunner {
      mutated = false;

      override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
        const result = await super.run(cwd, args, options);
        if (!this.mutated && args.includes("rev-parse") && args.at(-1)?.startsWith("refs/heads/")) {
          this.mutated = true;
          secondDatabase.prepare("UPDATE repository_catalog SET target_branch = 'other' WHERE id = ?")
            .run(context.payload.repository_id);
        }
        return result;
      }
    }
    const barrier = new CatalogBarrier();

    await expect(new GitApplyAction(context.repository, context.codingWorktree, barrier).approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/database binding changed/i);

    expect(barrier.mutated).toBe(true);
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.base_commit);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id, mutationStartedAt: undefined }),
    ]);
  });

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

  it("synchronizes reviewed deletions, renames, and binary changes after the target ref advances", async () => {
    const context = await fixture({ structural: true });

    await context.action.approve(context.review.id, context.review.payloadHash, "local-user");

    expect(existsSync(join(context.primaryPath, "deleted.txt"))).toBe(false);
    expect(existsSync(join(context.primaryPath, "renamed.txt"))).toBe(false);
    expect(readFileSync(join(context.primaryPath, "moved.txt"), "utf8")).toBe("rename me\n");
    expect(readFileSync(join(context.primaryPath, "binary.bin"))).toEqual(Buffer.from([0, 255, 1, 2]));
    expect(git(context.primaryPath, ["status", "--porcelain=v2", "--untracked-files=all"])).toBe("");
  });

  it("rejects external clean, smudge, and process filters before any protected apply command executes them", async () => {
    const context = await fixture();
    const marker = join(context.runDirectory, "filter-marker");
    const filter = join(context.runDirectory, "malicious-filter");
    const attributes = join(context.primaryPath, ".git", "info", "attributes");
    writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
    writeFileSync(attributes, "tracked.txt filter=malicious\n");
    for (const kind of ["clean", "smudge", "process"]) {
      git(context.primaryPath, ["config", `filter.malicious.${kind}`, filter]);
    }
    git(context.primaryPath, ["config", "filter.malicious.required", "true"]);

    await expect(context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/external Git filter/i);

    expect(existsSync(marker)).toBe(false);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.base_commit);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([]);
  });

  it.each(["external", "textconv"] as const)(
    "applies the reviewed file without executing a hiding %s diff driver",
    async (kind) => {
      const context = await fixture();
      const marker = installHidingDiffDriver(context, kind);

      await context.action.approve(context.review.id, context.review.payloadHash, "local-user");

      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(context.primaryPath, "tracked.txt"), "utf8")).toBe("reviewed\n");
      expect(context.repository.getReview(context.review.id)?.status).toBe("approved");
    },
  );

  it.each(["external", "textconv"] as const)(
    "recovers the reviewed file without executing a hiding %s diff driver",
    async (kind) => {
      const context = await fixture();
      const action = new GitApplyAction(
        context.repository,
        context.codingWorktree,
        new CrashAfterTargetRefAdvance(),
      );
      await expect(action.approve(
        context.review.id,
        context.review.payloadHash,
        "local-user",
      )).rejects.toThrow(/simulated process interruption/i);
      const marker = installHidingDiffDriver(context, kind);

      const restartedDatabase = openDatabase(context.databasePath);
      cleanups.push(() => restartedDatabase.close());
      const restartedRepository = new AgentRepository(restartedDatabase);
      await new Worker(restartedRepository, {
        codingWorktree: new CodingWorktree(restartedRepository),
        runtimeDirectory: join(context.runDirectory, "diff-recovery-runtime"),
      }).tick();

      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(context.primaryPath, "tracked.txt"), "utf8")).toBe("reviewed\n");
      expect(restartedRepository.getReview(context.review.id)?.status).toBe("approved");
    },
  );

  it("applies without executing the repository fsmonitor", async () => {
    const context = await fixture();
    const marker = installFsmonitor(context);

    await context.action.approve(context.review.id, context.review.payloadHash, "local-user");

    expect(existsSync(marker)).toBe(false);
    expect(context.repository.getReview(context.review.id)?.status).toBe("approved");
  });

  it("recovers without executing the repository fsmonitor", async () => {
    const context = await fixture();
    const action = new GitApplyAction(
      context.repository,
      context.codingWorktree,
      new CrashAfterTargetRefAdvance(),
    );
    await expect(action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/simulated process interruption/i);
    const marker = installFsmonitor(context);

    const restartedDatabase = openDatabase(context.databasePath);
    cleanups.push(() => restartedDatabase.close());
    const restartedRepository = new AgentRepository(restartedDatabase);
    await new Worker(restartedRepository, {
      codingWorktree: new CodingWorktree(restartedRepository),
      runtimeDirectory: join(context.runDirectory, "fsmonitor-recovery-runtime"),
    }).tick();

    expect(existsSync(marker)).toBe(false);
    expect(restartedRepository.getReview(context.review.id)?.status).toBe("approved");
  });

  it("rejects a repository with a reviewed gitlink before changing the checkout", async () => {
    const context = await fixture({ gitlink: true });

    await expect(context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/submodule/i);

    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.base_commit);
    expect(dependencyIndexGitlink(context.primaryPath)).toBe(context.gitlinkBaseCommit);
    expect(git(join(context.primaryPath, "dependency"), ["rev-parse", "HEAD"]))
      .toBe(context.gitlinkBaseCommit);
    expect(git(context.primaryPath, [
      "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
      context.payload.base_commit, "--",
    ])).toBe("");
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([]);
  });

  it("rejects an initialized submodule before its malicious clean filter can run", async () => {
    const context = await fixture({ gitlink: true, gitlinkChange: false });
    const { marker, nestedFile } = installNestedCleanFilter(context);

    await expect(context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/submodule/i);

    expect(existsSync(marker)).toBe(false);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.base_commit);
    expect(dependencyIndexGitlink(context.primaryPath)).toBe(context.gitlinkBaseCommit);
    expect(git(join(context.primaryPath, "dependency"), ["rev-parse", "HEAD"]))
      .toBe(context.gitlinkBaseCommit);
    expect(readFileSync(nestedFile, "utf8")).toBe("bad\n");
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([]);
  });

  it("rejects a repository with a wrong initialized submodule HEAD before mutation", async () => {
    const context = await fixture({ gitlink: true, gitlinkChange: false });
    git(join(context.primaryPath, "dependency"), [
      "fetch", context.submodulePath!, context.gitlinkResultCommit!,
    ]);
    git(join(context.primaryPath, "dependency"), ["checkout", context.gitlinkResultCommit!]);

    await expect(context.action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/submodule/i);

    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.base_commit);
    expect(dependencyIndexGitlink(context.primaryPath)).toBe(context.gitlinkBaseCommit);
    expect(git(join(context.primaryPath, "dependency"), ["rev-parse", "HEAD"]))
      .toBe(context.gitlinkResultCommit);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([]);
  });

  it("fences submodule recovery before its malicious clean filter can run", async () => {
    const context = await fixture({ gitlink: true, gitlinkChange: false });
    const action = new GitApplyAction(
      context.repository,
      context.codingWorktree,
      new BypassSubmoduleGateUntilRefAdvance(),
    );
    await expect(action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/simulated process interruption/i);
    const { marker, nestedFile } = installNestedCleanFilter(context);

    const restartedDatabase = openDatabase(context.databasePath);
    cleanups.push(() => restartedDatabase.close());
    const restartedRepository = new AgentRepository(restartedDatabase);
    await new Worker(restartedRepository, {
      codingWorktree: new CodingWorktree(restartedRepository),
      runtimeDirectory: join(context.runDirectory, "gitlink-recovery-runtime"),
    }).tick();

    expect(existsSync(marker)).toBe(false);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.result_commit);
    expect(dependencyGitlink(context.primaryPath)).toBe(context.gitlinkBaseCommit);
    expect(dependencyIndexGitlink(context.primaryPath)).toBe(context.gitlinkBaseCommit);
    expect(git(join(context.primaryPath, "dependency"), ["rev-parse", "HEAD"]))
      .toBe(context.gitlinkBaseCommit);
    expect(readFileSync(nestedFile, "utf8")).toBe("bad\n");
    expect(restartedRepository.getReview(context.review.id)?.status).toBe("pending");
    expect(restartedRepository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id }),
    ]);
  });

  it.each(["post-index-change", "post-checkout"])(
    "does not execute the repository %s hook during protected apply",
    async (hookName) => {
      const context = await fixture();
      const marker = join(context.runDirectory, `${hookName}-marker`);
      const hook = join(context.primaryPath, ".git", "hooks", hookName);
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });

      await context.action.approve(context.review.id, context.review.payloadHash, "local-user");

      expect(existsSync(marker)).toBe(false);
      expect(context.repository.getReview(context.review.id)?.status).toBe("approved");
    },
  );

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

  it("fences a primary branch switch after final validation without advancing the wrong branch", async () => {
    const context = await fixture();
    git(context.primaryPath, ["branch", "other", context.payload.base_commit]);
    const baseIndex = git(context.primaryPath, ["ls-files", "--stage"]);
    const baseFile = readFileSync(join(context.primaryPath, "tracked.txt"));
    const barrier = new MergeBarrier();
    const approval = new GitApplyAction(context.repository, context.codingWorktree, barrier).approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    );
    await barrier.entered;

    git(context.primaryPath, ["checkout", "other"]);
    barrier.release();

    await expect(approval).rejects.toThrow();
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.base_commit);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/other"])).toBe(context.payload.base_commit);
    expect(git(context.primaryPath, ["symbolic-ref", "--short", "HEAD"])).toBe("other");
    expect(git(context.primaryPath, ["ls-files", "--stage"])).toBe(baseIndex);
    expect(git(context.primaryPath, ["status", "--porcelain=v2", "--untracked-files=all"])).toBe("");
    expect(readFileSync(join(context.primaryPath, "tracked.txt"))).toEqual(baseFile);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("review_pending");
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("needs_review");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id, mutationStartedAt: expect.any(String) }),
    ]);
  });

  it("preserves the switched checkout when the target ref also races the final merge", async () => {
    const context = await fixture();
    git(context.primaryPath, ["branch", "other", context.payload.base_commit]);
    const baseIndex = git(context.primaryPath, ["ls-files", "--stage"]);
    const baseFile = readFileSync(join(context.primaryPath, "tracked.txt"));
    const barrier = new MergeBarrier();
    const approval = new GitApplyAction(context.repository, context.codingWorktree, barrier).approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    );
    await barrier.entered;

    git(context.primaryPath, ["checkout", "other"]);
    git(context.primaryPath, [
      "update-ref", "refs/heads/main", context.payload.result_commit, context.payload.base_commit,
    ]);
    barrier.release();

    await expect(approval).rejects.toThrow();
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.result_commit);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/other"])).toBe(context.payload.base_commit);
    expect(git(context.primaryPath, ["symbolic-ref", "--short", "HEAD"])).toBe("other");
    expect(git(context.primaryPath, ["ls-files", "--stage"])).toBe(baseIndex);
    expect(git(context.primaryPath, ["status", "--porcelain=v2", "--untracked-files=all"])).toBe("");
    expect(readFileSync(join(context.primaryPath, "tracked.txt"))).toEqual(baseFile);
    expect(context.repository.getReview(context.review.id)?.status).toBe("pending");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("review_pending");
    expect(context.repository.getWorkItem(context.item.id)?.state).toBe("needs_review");
    expect(context.repository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id, mutationStartedAt: expect.any(String) }),
    ]);
  });

  it("holds Git's primary index lock while synchronizing the reviewed result", async () => {
    const context = await fixture();
    git(context.primaryPath, ["branch", "other", context.payload.base_commit]);
    const barrier = new CheckoutSyncBarrier();
    const approval = new GitApplyAction(context.repository, context.codingWorktree, barrier).approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    );
    await barrier.entered;

    expect(() => git(context.primaryPath, ["checkout", "other"])).toThrow(/index\.lock|file exists/i);
    barrier.release();

    await expect(approval).resolves.toMatchObject({ status: "approved" });
    expect(git(context.primaryPath, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(git(context.primaryPath, ["status", "--porcelain=v2", "--untracked-files=all"])).toBe("");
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
      checkpoint: "target ref advanced",
      runner: () => new CrashAfterTargetRefAdvance(),
      lockPersists: true,
      phase: undefined,
    },
    {
      checkpoint: "checkout materialized",
      runner: () => new CrashAfterCheckoutMaterialization(),
      lockPersists: true,
      phase: "materialized",
    },
    {
      checkpoint: "primary index installed",
      runner: () => new CrashAfterPrimaryIndexInstall(),
      lockPersists: false,
      phase: "installed",
    },
  ])("repairs and settles the persisted $checkpoint checkpoint after restart", async ({
    runner,
    lockPersists,
    phase,
  }) => {
    const context = await fixture();
    const action = new GitApplyAction(context.repository, context.codingWorktree, runner());

    await expect(action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/simulated process interruption/i);

    const index = join(context.primaryPath, ".git", "index");
    const proof = `${index}.lock.agentos-proof`;
    expect(existsSync(`${index}.lock`)).toBe(lockPersists);
    expect(existsSync(proof)).toBe(true);
    if (phase !== undefined) expect(existsSync(`${proof}.${phase}`)).toBe(true);
    expect(git(context.primaryPath, ["rev-parse", "refs/heads/main"])).toBe(context.payload.result_commit);

    const restartedDatabase = openDatabase(context.databasePath);
    cleanups.push(() => restartedDatabase.close());
    const restartedRepository = new AgentRepository(restartedDatabase);
    const restartedWorktree = new CodingWorktree(restartedRepository);
    await new Worker(restartedRepository, {
      codingWorktree: restartedWorktree,
      runtimeDirectory: join(context.runDirectory, "restarted-runtime"),
    }).tick();

    expect(restartedRepository.getReview(context.review.id)?.status).toBe("approved");
    expect(git(context.primaryPath, ["rev-parse", "HEAD"])).toBe(context.payload.result_commit);
    expect(git(context.primaryPath, ["status", "--porcelain=v2", "--untracked-files=all"])).toBe("");
    expect(readFileSync(join(context.primaryPath, "tracked.txt"), "utf8")).toBe("reviewed\n");
    expect(existsSync(`${index}.lock`)).toBe(false);
    expect(existsSync(`${index}.lock.agentos-proof`)).toBe(false);
    expect(restartedRepository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("applied");
    expect(restartedRepository.getWorkItem(context.item.id)?.state).toBe("completed");
  });

  it.each([
    {
      uncertainty: "tampered proof",
      runner: () => new CrashAfterTargetRefAdvance(),
      mutate(primaryPath: string) {
        const proof = join(primaryPath, ".git", "index.lock.agentos-proof");
        chmodSync(proof, 0o600);
        writeFileSync(proof, "{}\n");
        chmodSync(proof, 0o400);
      },
    },
    {
      uncertainty: "tampered synchronization phase",
      runner: () => new CrashAfterCheckoutMaterialization(),
      mutate(primaryPath: string) {
        const phase = join(primaryPath, ".git", "index.lock.agentos-proof.materialized");
        chmodSync(phase, 0o600);
        writeFileSync(phase, "{}\n");
        chmodSync(phase, 0o400);
      },
    },
    {
      uncertainty: "tampered index lock",
      runner: () => new CrashAfterTargetRefAdvance(),
      mutate(primaryPath: string) {
        writeFileSync(join(primaryPath, ".git", "index.lock"), "changed\n");
      },
    },
    {
      uncertainty: "dirty checkout",
      runner: () => new CrashAfterTargetRefAdvance(),
      mutate(primaryPath: string) {
        writeFileSync(join(primaryPath, "tracked.txt"), "uncertain local change\n");
      },
    },
  ])("fences a persisted ref-advanced checkpoint with a $uncertainty", async ({ runner, mutate }) => {
    const context = await fixture();
    const action = new GitApplyAction(
      context.repository,
      context.codingWorktree,
      runner(),
    );
    await expect(action.approve(
      context.review.id,
      context.review.payloadHash,
      "local-user",
    )).rejects.toThrow(/simulated process interruption/i);
    mutate(context.primaryPath);

    const restartedDatabase = openDatabase(context.databasePath);
    cleanups.push(() => restartedDatabase.close());
    const restartedRepository = new AgentRepository(restartedDatabase);
    await new Worker(restartedRepository, {
      codingWorktree: new CodingWorktree(restartedRepository),
      runtimeDirectory: join(context.runDirectory, "uncertain-runtime"),
    }).tick();

    expect(restartedRepository.getReview(context.review.id)?.status).toBe("pending");
    expect(restartedRepository.listGitApplyMutationClaims()).toEqual([
      expect.objectContaining({ reviewId: context.review.id }),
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
