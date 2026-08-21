import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { AgentRepository } from "../db/repository.js";
import type { CodingWorkspaceRecord, RepositoryCatalogEntry } from "./contracts.js";
import { GitCommandRunner, type GitCommandResult } from "./command.js";
import { RepositoryInspector } from "./repository-inspector.js";

const OUTPUT_LIMIT = 64 * 1024;
const TEST_TIMEOUT_MS = 120_000;

export interface PrepareCodingWorktreeInput {
  workItemId: string;
  runId: string;
  repository: RepositoryCatalogEntry;
  baseRef: string;
  runDirectory: string;
}

export interface FinalizeCodingWorktreeInput {
  runId: string;
  signal?: AbortSignal;
}

export interface CodingWorktreeInput {
  runId: string;
}

export interface CodingEvidence {
  resultCommit: string;
  diffSha256: string;
  testEvidenceSha256: string;
  diffPath: string;
  testEvidencePath: string;
  diffBytes: number;
  testEvidenceBytes: number;
}

interface TestResult {
  argv: readonly string[];
  exitCode: number;
  stdoutSha256: string;
  stderrSha256: string;
}

function sha256(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function physicalFile(path: string): Buffer {
  let descriptor: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("Evidence artifact is not a physical file");
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || (status.mode & 0o777) !== 0o400) {
      throw new Error("Evidence artifact is not immutable");
    }
    return readFileSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function writeImmutable(path: string, content: Buffer): void {
  if (existsSync(path)) {
    if (!physicalFile(path).equals(content)) throw new Error("Immutable evidence artifact changed");
    return;
  }
  writeFileSync(path, content, { flag: "wx", mode: 0o400 });
  chmodSync(path, 0o400);
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function testEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "CI"]
      .flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]),
  );
}

function runTest(cwd: string, argv: readonly string[], signal?: AbortSignal): Promise<TestResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(argv[0]!, argv.slice(1), {
      cwd,
      encoding: "buffer",
      env: testEnvironment(),
      maxBuffer: OUTPUT_LIMIT,
      timeout: TEST_TIMEOUT_MS,
      signal,
    }, (error, stdout, stderr) => {
      const out = Buffer.from(stdout);
      const err = Buffer.from(stderr);
      if (error) {
        const exitCode = typeof error.code === "number" ? error.code : undefined;
        if (exitCode !== undefined) reject(new Error(`Repository test command failed with exit code ${exitCode}`));
        else reject(error);
        return;
      }
      resolvePromise({
        argv,
        exitCode: 0,
        stdoutSha256: sha256(out),
        stderrSha256: sha256(err),
      });
    });
  });
}

export class CodingWorktree {
  private readonly inspector: RepositoryInspector;

  constructor(
    private readonly repository: AgentRepository,
    private readonly git = new GitCommandRunner(),
  ) {
    this.inspector = new RepositoryInspector(git);
  }

  async prepare(input: PrepareCodingWorktreeInput): Promise<CodingWorkspaceRecord> {
    if (!/^[A-Za-z0-9._-]+$/.test(input.runId)) throw new Error("Unsafe run identifier");
    const requestedRunRoot = resolve(input.runDirectory);
    const rootStatus = lstatSync(requestedRunRoot);
    if (!rootStatus.isDirectory() || rootStatus.isSymbolicLink()) {
      throw new Error("Run directory must be a physical directory");
    }
    const runRoot = realpathSync(requestedRunRoot);
    const worktreePath = join(runRoot, "worktree");
    const branchName = `agentos/${input.runId}`;
    const existing = this.repository.getCodingWorkspaceByRun(input.runId);
    if (existing !== undefined) {
      if (
        existing.workItemId !== input.workItemId
        || existing.repositoryId !== input.repository.id
        || existing.repositoryIdentity !== input.repository.repositoryIdentity
        || existing.baseRef !== input.baseRef
        || existing.worktreePath !== worktreePath
        || !["prepared", "review_pending"].includes(existing.status)
      ) {
        throw new Error("Persisted coding workspace does not match preparation request");
      }
      await this.assertRepository(input.repository);
      await this.verifyWorktree(existing, existing.resultCommit ?? existing.baseCommit);
      return existing;
    }

    await this.assertRepository(input.repository);
    if (!input.repository.allowedBaseBranches.includes(input.baseRef)) {
      throw new Error("Coding base branch is not allowed");
    }
    this.assertNoMcp(input.repository.canonicalPath);
    if (pathExists(worktreePath)) throw new Error("Coding worktree path already exists");
    if (await this.branchHead(input.repository.canonicalPath, branchName) !== undefined) {
      throw new Error("Coding worktree branch already exists");
    }

    const baseCommit = (await this.git.run(input.repository.canonicalPath, [
      "rev-parse", "--verify", `refs/heads/${input.baseRef}^{commit}`,
    ])).stdout.trim();
    const targetCommit = (await this.git.run(input.repository.canonicalPath, [
      "rev-parse", "--verify", `refs/heads/${input.repository.targetBranch}^{commit}`,
    ])).stdout.trim();
    if (baseCommit !== targetCommit) throw new Error("Coding base does not match target branch");
    const now = new Date().toISOString();
    const record: CodingWorkspaceRecord = {
      runId: input.runId,
      workItemId: input.workItemId,
      repositoryId: input.repository.id,
      repositoryIdentity: input.repository.repositoryIdentity,
      baseRef: input.baseRef,
      baseCommit,
      targetBranch: input.repository.targetBranch,
      branchName,
      worktreePath,
      status: "prepared",
      createdAt: now,
      updatedAt: now,
    };

    await this.git.run(input.repository.canonicalPath, [
      "worktree", "add", "-b", branchName, worktreePath, baseCommit,
    ]);
    try {
      await this.verifyWorktree(record, baseCommit);
      return this.repository.createCodingWorkspace(record);
    } catch (error) {
      try {
        await this.removeRecognized(record, baseCommit);
      } catch {
        // Preserve anything whose identity cannot be proven for explicit handling.
      }
      throw error;
    }
  }

  async finalize(input: FinalizeCodingWorktreeInput): Promise<CodingEvidence> {
    const workspace = this.requiredWorkspace(input.runId);
    const registered = this.requiredRepository(workspace);
    await this.assertRepository(registered);
    if (workspace.status === "review_pending") return this.persistedEvidence(workspace);
    if (workspace.status !== "prepared") throw new Error(`Coding workspace is not finalizable: ${workspace.status}`);

    const head = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    if (head !== workspace.baseCommit) {
      return this.recoverCommittedEvidence(workspace, registered, head);
    }
    await this.verifyWorktree(workspace, workspace.baseCommit);
    this.assertNoMcp(workspace.worktreePath);
    await this.assertChangedPaths(workspace.worktreePath, true);
    await this.requiredGitIdentity(workspace.worktreePath);

    const results: TestResult[] = [];
    for (const command of registered.testCommands) {
      results.push(await runTest(workspace.worktreePath, command, input.signal));
    }
    await this.verifyWorktree(workspace, workspace.baseCommit);
    this.assertNoMcp(workspace.worktreePath);
    await this.assertChangedPaths(workspace.worktreePath, true);

    const testBytes = Buffer.from(`${canonicalJson({ commands: results })}\n`);
    await this.git.run(workspace.worktreePath, ["add", "-A", "--"]);
    const stagedDiff = Buffer.from((await this.git.run(workspace.worktreePath, [
      "diff", "--cached", "--binary", workspace.baseCommit, "--",
    ])).stdout);
    if (stagedDiff.length === 0) throw new Error("Coding worktree has no changes");
    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    writeImmutable(diffPath, stagedDiff);
    writeImmutable(testEvidencePath, testBytes);

    await this.git.run(workspace.worktreePath, [
      "commit", "-m", `AgentOS result for ${workspace.workItemId}`,
    ]);
    const resultCommit = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    await this.verifyResultCommit(workspace, resultCommit);
    const committedDiff = Buffer.from((await this.git.run(workspace.worktreePath, [
      "diff", "--binary", `${workspace.baseCommit}..${resultCommit}`, "--",
    ])).stdout);
    if (!committedDiff.equals(stagedDiff)) throw new Error("Result commit differs from reviewed worktree diff");
    const settled = this.repository.settleCodingWorkspace(workspace.runId, {
      status: "review_pending",
      resultCommit,
      diffSha256: sha256(committedDiff),
      testEvidenceSha256: sha256(testBytes),
    });
    return this.persistedEvidence(settled);
  }

  async abandon(input: CodingWorktreeInput): Promise<void> {
    const workspace = this.requiredWorkspace(input.runId);
    if (workspace.status === "abandoned") return;
    if (workspace.status === "applied") throw new Error("Applied coding workspace cannot be abandoned");
    const registered = this.requiredRepository(workspace);
    await this.assertRepository(registered);
    const expectedHead = workspace.resultCommit ?? workspace.baseCommit;
    if (pathExists(workspace.worktreePath)) {
      await this.verifyWorktree(workspace, expectedHead);
      const status = await this.status(workspace.worktreePath);
      if (status.length > 0) throw new Error("Coding worktree has changes and cannot be abandoned");
      await this.git.run(registered.canonicalPath, ["worktree", "remove", workspace.worktreePath]);
    } else if (await this.registeredWorktree(registered.canonicalPath, workspace.worktreePath)) {
      throw new Error("Registered coding worktree path is missing");
    }
    await this.deleteRecognizedBranch(registered.canonicalPath, workspace.branchName, expectedHead);
    this.repository.settleCodingWorkspace(workspace.runId, { status: "abandoned" });
  }

  async retireApplied(input: CodingWorktreeInput): Promise<void> {
    const workspace = this.requiredWorkspace(input.runId);
    if (workspace.status !== "applied" || workspace.resultCommit === undefined) {
      throw new Error("Only an applied coding workspace can be retired");
    }
    const registered = this.requiredRepository(workspace);
    await this.assertRepository(registered);
    if (pathExists(workspace.worktreePath)) {
      await this.verifyWorktree(workspace, workspace.resultCommit);
      if ((await this.status(workspace.worktreePath)).length > 0) {
        throw new Error("Applied coding worktree has changes and cannot be retired");
      }
      await this.git.run(registered.canonicalPath, ["worktree", "remove", workspace.worktreePath]);
    }
    await this.deleteRecognizedBranch(registered.canonicalPath, workspace.branchName, workspace.resultCommit);
  }

  private requiredWorkspace(runId: string): CodingWorkspaceRecord {
    const workspace = this.repository.getCodingWorkspaceByRun(runId);
    if (workspace === undefined) throw new Error(`Coding workspace not found: ${runId}`);
    return workspace;
  }

  private requiredRepository(workspace: CodingWorkspaceRecord): RepositoryCatalogEntry {
    const registered = this.repository.getRegisteredRepository(workspace.repositoryId);
    if (
      registered === undefined
      || registered.repositoryIdentity !== workspace.repositoryIdentity
    ) {
      throw new Error("Coding workspace repository registration changed");
    }
    return registered;
  }

  private async assertRepository(repository: RepositoryCatalogEntry): Promise<void> {
    await this.inspector.assertCurrent(repository);
  }

  private assertNoMcp(root: string): void {
    if (pathExists(join(root, ".cursor", "mcp.json"))) {
      throw new Error("Repository MCP configuration is not allowed for coding work");
    }
  }

  private async verifyWorktree(workspace: CodingWorkspaceRecord, expectedHead: string): Promise<void> {
    const status = lstatSync(workspace.worktreePath);
    if (!status.isDirectory() || status.isSymbolicLink()) {
      throw new Error("Coding worktree path is not a physical directory");
    }
    const physicalPath = realpathSync(workspace.worktreePath);
    const runRoot = realpathSync(dirname(workspace.worktreePath));
    if (physicalPath !== workspace.worktreePath || physicalPath !== join(runRoot, "worktree")) {
      throw new Error("Coding worktree escaped its run directory");
    }
    if (!await this.registeredWorktree(this.requiredRepository(workspace).canonicalPath, physicalPath)) {
      throw new Error("Coding worktree is not registered");
    }
    const topLevel = (await this.git.run(workspace.worktreePath, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (realpathSync(topLevel) !== physicalPath) throw new Error("Coding worktree top level changed");
    const branch = (await this.git.run(workspace.worktreePath, ["symbolic-ref", "--short", "HEAD"])).stdout.trim();
    if (branch !== workspace.branchName) throw new Error("Coding worktree branch changed");
    const head = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    if (head !== expectedHead) throw new Error("Coding worktree HEAD changed");
  }

  private async registeredWorktree(repositoryPath: string, worktreePath: string): Promise<boolean> {
    const output = (await this.git.run(repositoryPath, ["worktree", "list", "--porcelain"])).stdout;
    return output.split("\n").some((line) => line === `worktree ${worktreePath}`);
  }

  private async branchHead(repositoryPath: string, branchName: string): Promise<string | undefined> {
    try {
      return (await this.git.run(repositoryPath, ["rev-parse", "--verify", `refs/heads/${branchName}`])).stdout.trim();
    } catch {
      return undefined;
    }
  }

  private async status(worktreePath: string): Promise<string> {
    return (await this.git.run(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout;
  }

  private async assertChangedPaths(worktreePath: string, requireChanges: boolean): Promise<void> {
    const outputs = await Promise.all([
      this.git.run(worktreePath, ["diff", "--name-only", "-z", "HEAD", "--"]),
      this.git.run(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--"]),
    ]);
    const paths = outputs.flatMap(({ stdout }) => stdout.split("\0").filter(Boolean));
    if (requireChanges && paths.length === 0) throw new Error("Coding worktree has no changes");
    const root = realpathSync(worktreePath);
    for (const changedPath of paths) {
      if (isAbsolute(changedPath) || changedPath.split(/[\\/]/).includes("..")) {
        throw new Error("Changed path escapes the coding worktree");
      }
      const absolute = resolve(root, changedPath);
      if (relative(root, absolute).startsWith(`..${sep}`) || relative(root, absolute) === "..") {
        throw new Error("Changed path escapes the coding worktree");
      }
      if (pathExists(absolute) && lstatSync(absolute).isSymbolicLink()) {
        const target = realpathSync(absolute);
        if (target !== root && !target.startsWith(`${root}${sep}`)) {
          throw new Error("Changed path escapes the coding worktree");
        }
      }
    }
  }

  private async requiredGitIdentity(worktreePath: string): Promise<void> {
    for (const key of ["user.name", "user.email"]) {
      let result: GitCommandResult;
      try {
        result = await this.git.run(worktreePath, ["config", "--local", "--get", key]);
      } catch {
        throw new Error("Coding repository has no effective Git identity");
      }
      if (result.stdout.trim().length === 0) throw new Error("Coding repository has no effective Git identity");
    }
  }

  private evidencePaths(workspace: CodingWorkspaceRecord) {
    const runRoot = dirname(workspace.worktreePath);
    return {
      diffPath: join(runRoot, "git.diff"),
      testEvidencePath: join(runRoot, "git.tests"),
    };
  }

  private persistedEvidence(workspace: CodingWorkspaceRecord): CodingEvidence {
    if (
      workspace.resultCommit === undefined
      || workspace.diffSha256 === undefined
      || workspace.testEvidenceSha256 === undefined
    ) {
      throw new Error("Coding workspace evidence is incomplete");
    }
    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    const diff = physicalFile(diffPath);
    const tests = physicalFile(testEvidencePath);
    if (sha256(diff) !== workspace.diffSha256 || sha256(tests) !== workspace.testEvidenceSha256) {
      throw new Error("Coding workspace evidence hash changed");
    }
    return {
      resultCommit: workspace.resultCommit,
      diffSha256: workspace.diffSha256,
      testEvidenceSha256: workspace.testEvidenceSha256,
      diffPath,
      testEvidencePath,
      diffBytes: diff.length,
      testEvidenceBytes: tests.length,
    };
  }

  private async verifyResultCommit(workspace: CodingWorkspaceRecord, resultCommit: string): Promise<void> {
    const parent = (await this.git.run(workspace.worktreePath, ["rev-parse", `${resultCommit}^`])).stdout.trim();
    if (parent !== workspace.baseCommit) throw new Error("Result commit is not a direct child of the coding base");
    const subject = (await this.git.run(workspace.worktreePath, ["show", "-s", "--format=%s", resultCommit])).stdout.trim();
    if (subject !== `AgentOS result for ${workspace.workItemId}`) throw new Error("Result commit was not created by AgentOS");
  }

  private async recoverCommittedEvidence(
    workspace: CodingWorkspaceRecord,
    registered: RepositoryCatalogEntry,
    resultCommit: string,
  ): Promise<CodingEvidence> {
    await this.verifyWorktree(workspace, resultCommit);
    await this.verifyResultCommit(workspace, resultCommit);
    if ((await this.status(workspace.worktreePath)).length > 0) throw new Error("Coding worktree HEAD changed");
    this.assertNoMcp(workspace.worktreePath);
    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    const diff = physicalFile(diffPath);
    const tests = physicalFile(testEvidencePath);
    const currentDiff = Buffer.from((await this.git.run(registered.canonicalPath, [
      "diff", "--binary", `${workspace.baseCommit}..${resultCommit}`, "--",
    ])).stdout);
    if (!currentDiff.equals(diff)) throw new Error("Recovered result commit differs from immutable evidence");
    const settled = this.repository.settleCodingWorkspace(workspace.runId, {
      status: "review_pending",
      resultCommit,
      diffSha256: sha256(diff),
      testEvidenceSha256: sha256(tests),
    });
    return this.persistedEvidence(settled);
  }

  private async removeRecognized(workspace: CodingWorkspaceRecord, expectedHead: string): Promise<void> {
    const registered = this.requiredRepository(workspace);
    await this.verifyWorktree(workspace, expectedHead);
    if ((await this.status(workspace.worktreePath)).length > 0) throw new Error("Coding worktree has changes");
    await this.git.run(registered.canonicalPath, ["worktree", "remove", workspace.worktreePath]);
    await this.deleteRecognizedBranch(registered.canonicalPath, workspace.branchName, expectedHead);
  }

  private async deleteRecognizedBranch(repositoryPath: string, branchName: string, expectedHead: string): Promise<void> {
    const currentHead = await this.branchHead(repositoryPath, branchName);
    if (currentHead === undefined) return;
    if (currentHead !== expectedHead) throw new Error("AgentOS branch changed and cannot be removed");
    await this.git.run(repositoryPath, ["update-ref", "-d", `refs/heads/${branchName}`, expectedHead]);
  }
}
