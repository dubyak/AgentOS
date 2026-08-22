import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { AgentRepository } from "../db/repository.js";
import { runProcess, type ProcessRequest, type ProcessResult } from "../runner/process.js";
import type { CodingWorkspaceRecord, RepositoryCatalogEntry } from "./contracts.js";
import { GitCommandRunner, type GitCommandOptions, type GitCommandResult } from "./command.js";
import { RepositoryInspector } from "./repository-inspector.js";

const OUTPUT_LIMIT = 64 * 1024;
const TEST_TIMEOUT_MS = 120_000;
const SAFE_DIFF_ARGS = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"] as const;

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
  exitCode: number | null;
  status: ProcessResult["status"];
  stdoutSha256: string;
  stderrSha256: string;
  truncated: boolean;
}

interface FinalizeCheckpoint {
  baseCommit: string;
  branchName: string;
  diffSha256: string;
  resultTree: string;
  runId: string;
  testEvidenceSha256: string;
  workItemId: string;
}

interface SafeStage {
  diff: Buffer;
  resultTree: string;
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

function pathExists(path: string | Buffer): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function runTest(
  cwd: string,
  testHome: string,
  argv: readonly string[],
  signal: AbortSignal,
  launch: (request: ProcessRequest) => Promise<ProcessResult>,
  sanitize: (value: string) => string,
): Promise<TestResult> {
  let result: ProcessResult;
  try {
    result = await launch({
      command: "cursor-agent",
      args: ["sandbox", "run", "--sandbox", "--allow-paths", testHome, ...argv],
      stdin: "",
      signal,
      cwd,
      env: { HOME: testHome },
      maxOutputBytes: OUTPUT_LIMIT,
      timeoutMs: TEST_TIMEOUT_MS,
      killGraceMs: 100,
    });
  } catch (error) {
    result = {
      status: "failed",
      output: "",
      error: error instanceof Error ? error.message : String(error),
      truncated: false,
      lines: [],
    };
  }
  return {
    argv,
    exitCode: result.exitCode ?? null,
    status: result.status,
    stdoutSha256: sha256(Buffer.from(sanitize(result.output))),
    stderrSha256: sha256(Buffer.from(sanitize(result.error))),
    truncated: result.truncated,
  };
}

function failedTest(result: TestResult): boolean {
  return result.status !== "completed" || result.exitCode !== 0 || result.truncated;
}

function testEvidence(results: readonly TestResult[]): Buffer {
  return Buffer.from(`${canonicalJson({ commands: results })}\n`);
}

class HookDisabledGitRunner extends GitCommandRunner {
  constructor(
    private readonly delegate: GitCommandRunner,
    private readonly hooksPath: string,
  ) {
    super();
  }

  private options(options: GitCommandOptions): GitCommandOptions {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: this.hooksPath,
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    };
    delete env.GIT_EXTERNAL_DIFF;
    return {
      ...options,
      env,
    };
  }

  override run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    return this.delegate.run(cwd, args, this.options(options));
  }

  override runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    return this.delegate.runBuffer(cwd, args, this.options(options));
  }
}

export class CodingWorktree {
  private readonly inspector: RepositoryInspector;
  private readonly git: GitCommandRunner;

  constructor(
    private readonly repository: AgentRepository,
    git = new GitCommandRunner(),
    private readonly launchTest = runProcess,
  ) {
    const hooksPath = realpathSync(mkdtempSync(join(tmpdir(), "agentos-empty-hooks-")));
    this.git = new HookDisabledGitRunner(git, hooksPath);
    this.inspector = new RepositoryInspector(this.git);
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
    const registered = this.persistedRepository(input.repository);
    const existing = this.repository.getCodingWorkspaceByRun(input.runId);
    if (existing !== undefined) {
      if (
        existing.workItemId !== input.workItemId
        || existing.repositoryId !== registered.id
        || existing.repositoryIdentity !== registered.repositoryIdentity
        || existing.baseRef !== input.baseRef
        || existing.worktreePath !== worktreePath
        || !["prepared", "review_pending"].includes(existing.status)
      ) {
        throw new Error("Persisted coding workspace does not match preparation request");
      }
      await this.assertRepository(registered);
      const expectedHead = existing.resultCommit ?? existing.baseCommit;
      await this.verifyWorktree(existing, expectedHead);
      await this.assertNoGitlinksInTree(existing.worktreePath, expectedHead);
      await this.assertNoGitlinks(existing.worktreePath);
      this.assertNoMcp(existing.worktreePath);
      return existing;
    }

    await this.assertRepository(registered);
    if (!registered.allowedBaseBranches.includes(input.baseRef)) {
      throw new Error("Coding base branch is not allowed");
    }
    this.assertNoMcp(registered.canonicalPath);
    if (pathExists(worktreePath)) throw new Error("Coding worktree path already exists");
    if (await this.branchHead(registered.canonicalPath, branchName) !== undefined) {
      throw new Error("Coding worktree branch already exists");
    }

    const baseCommit = (await this.git.run(registered.canonicalPath, [
      "rev-parse", "--verify", `refs/heads/${input.baseRef}^{commit}`,
    ])).stdout.trim();
    const targetCommit = (await this.git.run(registered.canonicalPath, [
      "rev-parse", "--verify", `refs/heads/${registered.targetBranch}^{commit}`,
    ])).stdout.trim();
    if (baseCommit !== targetCommit) throw new Error("Coding base does not match target branch");
    await this.assertNoGitlinksInTree(registered.canonicalPath, baseCommit);
    const now = new Date().toISOString();
    const record: CodingWorkspaceRecord = {
      runId: input.runId,
      workItemId: input.workItemId,
      repositoryId: registered.id,
      repositoryIdentity: registered.repositoryIdentity,
      baseRef: input.baseRef,
      baseCommit,
      targetBranch: registered.targetBranch,
      branchName,
      worktreePath,
      status: "prepared",
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.git.run(registered.canonicalPath, [
        "worktree", "add", "-b", branchName, worktreePath, baseCommit,
      ]);
      await this.verifyWorktree(record, baseCommit);
      await this.assertNoGitlinksInTree(worktreePath, baseCommit);
      await this.assertNoGitlinks(worktreePath);
      this.assertNoMcp(worktreePath);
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
    if (workspace.status === "review_pending") {
      await this.verifyWorktree(workspace, workspace.resultCommit!);
      await this.assertNoGitlinksInTree(workspace.worktreePath, workspace.resultCommit!);
      await this.assertNoGitlinks(workspace.worktreePath);
      this.assertNoMcp(workspace.worktreePath);
      return this.persistedEvidence(workspace);
    }
    if (workspace.status !== "prepared") throw new Error(`Coding workspace is not finalizable: ${workspace.status}`);

    const head = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    if (head !== workspace.baseCommit) {
      return this.recoverCommittedEvidence(workspace, registered, head);
    }
    await this.verifyWorktree(workspace, workspace.baseCommit);
    await this.assertNoGitlinksInTree(workspace.worktreePath, workspace.baseCommit);
    await this.assertNoGitlinks(workspace.worktreePath);
    this.assertNoMcp(workspace.worktreePath);
    await this.assertChangedPaths(workspace.worktreePath, true);
    await this.requiredGitIdentity(workspace.worktreePath);

    const checkpointPath = this.evidencePaths(workspace).checkpointPath;
    if (pathExists(checkpointPath)) return this.commitCheckpointed(workspace);

    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    this.rejectIncompleteTestEvidence(testEvidencePath);

    const results: TestResult[] = [];
    const testHome = this.testHome(workspace);
    const signal = input.signal ?? new AbortController().signal;
    for (const command of registered.testCommands) {
      const result = await runTest(
        workspace.worktreePath,
        testHome,
        command,
        signal,
        this.launchTest,
        (value) => String(this.repository.sanitizeForPersistence(value)),
      );
      results.push(result);
      if (failedTest(result)) {
        writeImmutable(testEvidencePath, testEvidence(results));
        throw new Error(`Repository test command failed: ${result.status}`);
      }
    }
    await this.verifyWorktree(workspace, workspace.baseCommit);
    this.assertNoMcp(workspace.worktreePath);
    const changedPaths = await this.assertChangedPaths(workspace.worktreePath, true);

    const testBytes = testEvidence(results);
    const staged = await this.stageSafeSnapshot(workspace, changedPaths);
    if (staged.diff.length === 0) throw new Error("Coding worktree has no changes");
    writeImmutable(diffPath, staged.diff);
    writeImmutable(testEvidencePath, testBytes);
    this.writeFinalizeCheckpoint(workspace, {
      baseCommit: workspace.baseCommit,
      branchName: workspace.branchName,
      diffSha256: sha256(staged.diff),
      resultTree: staged.resultTree,
      runId: workspace.runId,
      testEvidenceSha256: sha256(testBytes),
      workItemId: workspace.workItemId,
    });
    return this.commitCheckpointed(workspace);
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
      await this.assertNoGitlinksInTree(workspace.worktreePath, expectedHead);
      await this.assertNoGitlinks(workspace.worktreePath);
      const status = await this.status(workspace.worktreePath);
      if (status.length > 0) throw new Error("Coding worktree has changes and cannot be abandoned");
      this.writeCleanupIntent(workspace, "abandon", expectedHead);
      await this.git.run(registered.canonicalPath, ["worktree", "remove", workspace.worktreePath]);
    } else {
      if (await this.registeredWorktree(registered.canonicalPath, workspace.worktreePath)) {
        throw new Error("Registered coding worktree path is missing");
      }
      this.requireCleanupIntent(workspace, "abandon", expectedHead);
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
      await this.assertNoGitlinksInTree(workspace.worktreePath, workspace.resultCommit);
      await this.assertNoGitlinks(workspace.worktreePath);
      if ((await this.status(workspace.worktreePath)).length > 0) {
        throw new Error("Applied coding worktree has changes and cannot be retired");
      }
      this.writeCleanupIntent(workspace, "retire", workspace.resultCommit);
      await this.git.run(registered.canonicalPath, ["worktree", "remove", workspace.worktreePath]);
    } else {
      if (await this.registeredWorktree(registered.canonicalPath, workspace.worktreePath)) {
        throw new Error("Registered applied worktree path is missing");
      }
      this.requireCleanupIntent(workspace, "retire", workspace.resultCommit);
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

  private persistedRepository(caller: RepositoryCatalogEntry): RepositoryCatalogEntry {
    const registered = this.repository.getRegisteredRepository(caller.id);
    if (
      registered === undefined
      || registered.canonicalPath !== caller.canonicalPath
      || registered.repositoryIdentity !== caller.repositoryIdentity
      || registered.targetBranch !== caller.targetBranch
      || JSON.stringify(registered.allowedBaseBranches) !== JSON.stringify(caller.allowedBaseBranches)
      || JSON.stringify(registered.testCommands) !== JSON.stringify(caller.testCommands)
    ) {
      throw new Error("Caller repository catalog entry does not match persisted policy");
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
    await this.assertNoGitlinks(worktreePath);
    return (await this.git.run(worktreePath, [
      "status", "--ignore-submodules=none", "--porcelain=v1", "-z", "--untracked-files=all",
    ])).stdout;
  }

  private async assertChangedPaths(worktreePath: string, requireChanges: boolean): Promise<Set<string>> {
    await this.assertNoGitlinks(worktreePath);
    await this.assertNoEmbeddedRepositories(worktreePath);
    const [trackedOutput, untrackedOutput] = await Promise.all([
      this.git.runBuffer(worktreePath, ["ls-files", "--cached", "-z", "--"]),
      this.git.runBuffer(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--"]),
    ]);
    const tracked = this.nullFields(trackedOutput.stdout);
    const untracked = this.nullFields(untrackedOutput.stdout);
    const externalFilters = await this.externalFilters(worktreePath, [...tracked, ...untracked]);
    if (externalFilters.size > 0) throw new Error("Repository paths use an external Git filter");
    const modified = this.parseRawDiff((await this.git.runBuffer(worktreePath, [
      ...SAFE_DIFF_ARGS, "--raw", "-z", "HEAD", "--",
    ])).stdout).paths;
    const paths = [...modified, ...untracked];
    if (requireChanges && paths.length === 0) throw new Error("Coding worktree has no changes");
    const root = realpathSync(worktreePath);
    const rootBytes = Buffer.from(root);
    for (const changedPath of paths) {
      const components: Buffer[] = [];
      let start = 0;
      for (let index = 0; index <= changedPath.length; index += 1) {
        if (index === changedPath.length || changedPath[index] === 0x2f) {
          components.push(changedPath.subarray(start, index));
          start = index + 1;
        }
      }
      if (
        changedPath[0] === 0x2f
        || components.some((component) => component.length === 0 || component.equals(Buffer.from("..")))
      ) {
        throw new Error("Changed path escapes the coding worktree");
      }
      const absolute = Buffer.concat([rootBytes, Buffer.from("/"), changedPath]);
      if (pathExists(absolute) && lstatSync(absolute).isSymbolicLink()) {
        const target = realpathSync.native(absolute, { encoding: "buffer" });
        if (!target.equals(rootBytes) && !target.subarray(0, rootBytes.length + 1).equals(Buffer.concat([rootBytes, Buffer.from("/")]))) {
          throw new Error("Changed path escapes the coding worktree");
        }
      }
    }
    return new Set(paths.map((path) => path.toString("base64")));
  }

  private parseRawDiff(output: Buffer): { blobs: Set<string>; paths: Buffer[] } {
    const fields = this.nullFields(output);
    const blobs = new Set<string>();
    const paths: Buffer[] = [];
    for (let index = 0; index < fields.length;) {
      const header = fields[index++]!.toString("ascii");
      const match = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*$/.exec(header);
      if (match === null) throw new Error("Git changed-object evidence is invalid");
      if (match[3] === "R" || match[3] === "C") {
        const source = fields[index++];
        if (source === undefined) throw new Error("Git changed-object evidence is invalid");
        if (match[3] === "R") paths.push(source);
        if (index >= fields.length) throw new Error("Git changed-object evidence is invalid");
      }
      const path = fields[index++];
      if (path === undefined) throw new Error("Git changed-object evidence is invalid");
      paths.push(path);
      if (match[1] !== "160000" && !/^0+$/.test(match[2]!)) blobs.add(match[2]!);
    }
    return { blobs, paths };
  }

  private nullFields(output: Buffer): Buffer[] {
    const fields: Buffer[] = [];
    let start = 0;
    for (let index = 0; index < output.length; index += 1) {
      if (output[index] !== 0) continue;
      if (index > start) fields.push(output.subarray(start, index));
      start = index + 1;
    }
    if (start < output.length) fields.push(output.subarray(start));
    return fields;
  }

  private async assertNoGitlinks(worktreePath: string, env?: NodeJS.ProcessEnv): Promise<void> {
    const entries = this.nullFields((await this.git.runBuffer(
      worktreePath,
      ["ls-files", "-s", "-z", "--"],
      env === undefined ? {} : { env },
    )).stdout);
    if (entries.some((entry) => entry.subarray(0, 7).equals(Buffer.from("160000 ")))) {
      throw new Error("Coding repositories with submodules are unsupported");
    }
  }

  private async assertNoGitlinksInTree(repositoryPath: string, treeish: string): Promise<void> {
    const entries = this.nullFields((await this.git.runBuffer(
      repositoryPath,
      ["ls-tree", "-r", "-z", treeish, "--"],
    )).stdout);
    if (entries.some((entry) => entry.subarray(0, 7).equals(Buffer.from("160000 ")))) {
      throw new Error("Coding repositories with submodules are unsupported");
    }
  }

  private async assertNoEmbeddedRepositories(worktreePath: string): Promise<void> {
    const root = Buffer.from(`${realpathSync(worktreePath)}/`);
    const untracked = this.nullFields((await this.git.runBuffer(
      worktreePath,
      ["ls-files", "--others", "--exclude-standard", "-z", "--"],
    )).stdout);
    for (const path of untracked) {
      if (path[path.length - 1] !== 0x2f) continue;
      const gitPath = Buffer.concat([root, path, Buffer.from(".git")]);
      if (pathExists(gitPath)) throw new Error("Coding repositories with submodules are unsupported");
    }
  }

  private async externalFilters(worktreePath: string, paths: readonly Buffer[]): Promise<Map<string, string>> {
    const external = new Map<string, string>();
    if (paths.length === 0) return external;
    const output = (await this.git.runBuffer(
      worktreePath,
      ["check-attr", "-z", "--stdin", "filter"],
      { stdin: Buffer.concat(paths.flatMap((path) => [path, Buffer.from([0])])) },
    )).stdout;
    const fields = this.nullFields(output);
    if (fields.length !== paths.length * 3) throw new Error("Git filter attribute evidence is invalid");
    for (let index = 0; index < paths.length; index += 1) {
      const offset = index * 3;
      if (!fields[offset]!.equals(paths[index]!) || fields[offset + 1]!.toString("ascii") !== "filter") {
        throw new Error("Git filter attribute evidence is invalid");
      }
      const value = fields[offset + 2]!.toString("ascii");
      if (value !== "unspecified" && value !== "unset") {
        if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error("Git filter attribute is unsafe");
        external.set(paths[index]!.toString("base64"), value);
      }
    }
    return external;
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
      checkpointPath: join(runRoot, "git.finalize-checkpoint"),
    };
  }

  private rejectIncompleteTestEvidence(path: string): void {
    if (!pathExists(path)) return;
    let parsed: unknown;
    try {
      const content = physicalFile(path).toString("utf8");
      parsed = JSON.parse(content);
      if (`${canonicalJson(parsed)}\n` !== content) throw new Error();
    } catch {
      throw new Error("AgentOS test evidence exists without a finalize checkpoint");
    }
    const commands = (parsed as { commands?: unknown }).commands;
    if (Array.isArray(commands)) {
      const failed = commands.find((command) => (
        command !== null
        && typeof command === "object"
        && (
          (command as TestResult).status !== "completed"
          || (command as TestResult).exitCode !== 0
          || (command as TestResult).truncated === true
        )
      )) as TestResult | undefined;
      if (failed !== undefined) throw new Error(`Repository test command failed: ${failed.status}`);
    }
    throw new Error("AgentOS test evidence exists without a finalize checkpoint");
  }

  private async stageSafeSnapshot(
    workspace: CodingWorkspaceRecord,
    expectedPaths: ReadonlySet<string>,
  ): Promise<SafeStage> {
    const root = mkdtempSync(join(dirname(workspace.worktreePath), ".scan-index-"));
    const privateObjects = join(root, "objects");
    mkdirSync(privateObjects, { mode: 0o700 });
    const objectPath = realpathSync(resolve(
      workspace.worktreePath,
      (await this.git.run(workspace.worktreePath, ["rev-parse", "--git-path", "objects"])).stdout.trim(),
    ));
    const env = {
      ...process.env,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectPath,
      GIT_INDEX_FILE: join(root, "index"),
      GIT_OBJECT_DIRECTORY: privateObjects,
    };
    try {
      const indexPath = resolve(
        workspace.worktreePath,
        (await this.git.run(workspace.worktreePath, ["rev-parse", "--git-path", "index"])).stdout.trim(),
      );
      const indexStatus = lstatSync(indexPath);
      if (!indexStatus.isFile() || indexStatus.isSymbolicLink()) throw new Error("Git index is not a physical file");
      const originalIndex = readFileSync(indexPath);
      await this.assertNoGitlinks(workspace.worktreePath);
      await this.assertNoEmbeddedRepositories(workspace.worktreePath);
      await this.git.run(workspace.worktreePath, ["read-tree", workspace.baseCommit], { env });
      await this.git.run(workspace.worktreePath, ["add", "-A", "--"], { env });
      await this.assertNoGitlinks(workspace.worktreePath, env);
      const diff = (await this.git.runBuffer(workspace.worktreePath, [
        ...SAFE_DIFF_ARGS, "--cached", "--binary", workspace.baseCommit, "--",
      ], { env })).stdout;
      this.assertSafeEvidence(diff);
      const evidencePaths = await this.assertSafeChangedBlobs(workspace, env);
      if (
        evidencePaths.size !== expectedPaths.size
        || [...expectedPaths].some((path) => !evidencePaths.has(path))
      ) {
        throw new Error("Coding diff omitted changed paths");
      }
      try {
        await this.git.run(workspace.worktreePath, [...SAFE_DIFF_ARGS, "--quiet", "--"], { env });
      } catch {
        throw new Error("Coding worktree changed during finalization");
      }
      const resultTree = (await this.git.run(workspace.worktreePath, ["write-tree"], { env })).stdout.trim();
      await this.installIndex(indexPath, join(root, "index"), originalIndex, async () => {
        await this.promotePrivateObjects(workspace.worktreePath, resultTree, privateObjects, env);
      });
      const installedDiff = (await this.git.runBuffer(workspace.worktreePath, [
        ...SAFE_DIFF_ARGS, "--cached", "--binary", workspace.baseCommit, "--",
      ])).stdout;
      if (!installedDiff.equals(diff)) throw new Error("Coding index changed during finalization");
      return { diff, resultTree };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  private async promotePrivateObjects(
    worktreePath: string,
    resultTree: string,
    objectDirectory: string,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const reachable = new Map<string, string>([[resultTree, "tree"]]);
    const entries = this.nullFields((await this.git.runBuffer(worktreePath, [
      "ls-tree", "-r", "-t", "-z", "--full-tree", resultTree,
    ], { env })).stdout);
    for (const entry of entries) {
      const match = /^\d{6} (blob|tree|commit) ([0-9a-f]+)\t/.exec(entry.toString("latin1"));
      if (match === null) throw new Error("Git result-tree evidence is invalid");
      reachable.set(match[2]!, match[1]!);
    }
    for (const [objectId, expectedType] of reachable) {
      const privatePath = join(objectDirectory, objectId.slice(0, 2), objectId.slice(2));
      if (!pathExists(privatePath)) continue;
      const type = (await this.git.run(worktreePath, ["cat-file", "-t", objectId], { env })).stdout.trim();
      if (type !== expectedType) throw new Error("Git result-tree object type changed");
      const content = (await this.git.runBuffer(worktreePath, ["cat-file", type, objectId], { env })).stdout;
      if (type === "blob") this.assertSafeEvidence(content);
      const promoted = (await this.git.run(worktreePath, [
        "hash-object", "-w", "--no-filters", "-t", type, "--stdin",
      ], { stdin: content })).stdout.trim();
      if (promoted !== objectId) throw new Error("Promoted Git object identity changed");
    }
  }

  private async installIndex(
    indexPath: string,
    candidatePath: string,
    originalIndex: Buffer,
    beforeInstall: () => Promise<void>,
  ): Promise<void> {
    const directory = realpathSync(dirname(indexPath));
    if (dirname(indexPath) !== directory) throw new Error("Git index directory changed");
    const lockPath = `${indexPath}.lock`;
    let descriptor: number | undefined;
    let lockIdentity: ReturnType<typeof fstatSync> | undefined;
    let installed = false;
    try {
      descriptor = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      lockIdentity = fstatSync(descriptor);
      const indexStatus = lstatSync(indexPath);
      if (!indexStatus.isFile() || indexStatus.isSymbolicLink() || !readFileSync(indexPath).equals(originalIndex)) {
        throw new Error("Git index changed during finalization");
      }
      await beforeInstall();
      writeFileSync(descriptor, readFileSync(candidatePath));
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      const currentLock = lstatSync(lockPath);
      if (currentLock.dev !== lockIdentity.dev || currentLock.ino !== lockIdentity.ino) {
        throw new Error("Git index lock changed during finalization");
      }
      renameSync(lockPath, indexPath);
      installed = true;
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      if (!installed && lockIdentity !== undefined && pathExists(lockPath)) {
        const currentLock = lstatSync(lockPath);
        if (currentLock.dev === lockIdentity.dev && currentLock.ino === lockIdentity.ino) unlinkSync(lockPath);
      }
    }
  }

  private assertSafeEvidence(value: Buffer): void {
    if (!this.repository.bytesAreSafeForPersistence(value)) {
      throw new Error("Coding diff contains sensitive data");
    }
  }

  private async assertSafeChangedBlobs(
    workspace: CodingWorkspaceRecord,
    env: NodeJS.ProcessEnv,
  ): Promise<Set<string>> {
    const { blobs, paths } = this.parseRawDiff((await this.git.runBuffer(workspace.worktreePath, [
      ...SAFE_DIFF_ARGS, "--cached", "--raw", "-z", workspace.baseCommit, "--",
    ], { env })).stdout);
    for (const blob of blobs) {
      this.assertSafeEvidence((await this.git.runBuffer(
        workspace.worktreePath,
        ["cat-file", "blob", blob],
        { env },
      )).stdout);
    }
    return new Set(paths.map((path) => path.toString("base64")));
  }

  private testHome(workspace: CodingWorkspaceRecord): string {
    const path = join(dirname(workspace.worktreePath), "test-home");
    if (!pathExists(path)) mkdirSync(path, { mode: 0o700 });
    const status = lstatSync(path);
    if (!status.isDirectory() || status.isSymbolicLink() || realpathSync(path) !== path) {
      throw new Error("Repository test HOME is not a physical AgentOS directory");
    }
    return path;
  }

  private cleanupProofBytes(
    workspace: CodingWorkspaceRecord,
    action: "abandon" | "retire",
    expectedHead: string,
  ): Buffer {
    return Buffer.from(`${canonicalJson({
      action,
      branchName: workspace.branchName,
      expectedHead,
      repositoryId: workspace.repositoryId,
      repositoryIdentity: workspace.repositoryIdentity,
      runId: workspace.runId,
      worktreePath: workspace.worktreePath,
    })}\n`);
  }

  private cleanupProofPath(workspace: CodingWorkspaceRecord, action: "abandon" | "retire"): string {
    return join(dirname(workspace.worktreePath), `git.${action}-checkpoint`);
  }

  private writeCleanupIntent(
    workspace: CodingWorkspaceRecord,
    action: "abandon" | "retire",
    expectedHead: string,
  ): void {
    writeImmutable(this.cleanupProofPath(workspace, action), this.cleanupProofBytes(workspace, action, expectedHead));
  }

  private requireCleanupIntent(
    workspace: CodingWorkspaceRecord,
    action: "abandon" | "retire",
    expectedHead: string,
  ): void {
    let proof: Buffer;
    try {
      proof = physicalFile(this.cleanupProofPath(workspace, action));
    } catch {
      throw new Error("Missing coding worktree has no durable cleanup intent proof");
    }
    if (!proof.equals(this.cleanupProofBytes(workspace, action, expectedHead))) {
      throw new Error("Coding worktree cleanup proof does not match persisted identity");
    }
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

  private readFinalizeCheckpoint(workspace: CodingWorkspaceRecord): FinalizeCheckpoint {
    const { checkpointPath } = this.evidencePaths(workspace);
    let content: Buffer;
    try {
      content = physicalFile(checkpointPath);
    } catch {
      throw new Error("AgentOS finalize checkpoint is missing or invalid");
    }
    let checkpoint: FinalizeCheckpoint;
    try {
      checkpoint = JSON.parse(content.toString("utf8")) as FinalizeCheckpoint;
    } catch {
      throw new Error("AgentOS finalize checkpoint is missing or invalid");
    }
    if (
      `${canonicalJson(checkpoint)}\n` !== content.toString("utf8")
      || checkpoint.runId !== workspace.runId
      || checkpoint.workItemId !== workspace.workItemId
      || checkpoint.baseCommit !== workspace.baseCommit
      || checkpoint.branchName !== workspace.branchName
      || !/^[0-9a-f]{40,64}$/.test(checkpoint.resultTree)
      || !/^sha256:[0-9a-f]{64}$/.test(checkpoint.diffSha256)
      || !/^sha256:[0-9a-f]{64}$/.test(checkpoint.testEvidenceSha256)
    ) {
      throw new Error("AgentOS finalize checkpoint does not match the coding workspace");
    }
    return checkpoint;
  }

  private writeFinalizeCheckpoint(workspace: CodingWorkspaceRecord, checkpoint: FinalizeCheckpoint): void {
    writeImmutable(
      this.evidencePaths(workspace).checkpointPath,
      Buffer.from(`${canonicalJson(checkpoint)}\n`),
    );
  }

  private async verifyCommitShape(workspace: CodingWorkspaceRecord, resultCommit: string): Promise<void> {
    const parents = (await this.git.run(workspace.worktreePath, [
      "rev-list", "--parents", "-n", "1", resultCommit,
    ])).stdout.trim().split(/\s+/);
    if (parents.length !== 2 || parents[0] !== resultCommit || parents[1] !== workspace.baseCommit) {
      throw new Error("Result commit must have exactly one parent equal to the coding base");
    }
    const subject = (await this.git.run(workspace.worktreePath, ["show", "-s", "--format=%s", resultCommit])).stdout.trim();
    if (subject !== `AgentOS result for ${workspace.workItemId}`) throw new Error("Result commit was not created by AgentOS");
  }

  private async verifyResultCommit(
    workspace: CodingWorkspaceRecord,
    resultCommit: string,
    checkpoint: FinalizeCheckpoint,
  ): Promise<void> {
    await this.verifyCommitShape(workspace, resultCommit);
    const tree = (await this.git.run(workspace.worktreePath, ["show", "-s", "--format=%T", resultCommit])).stdout.trim();
    if (tree !== checkpoint.resultTree) throw new Error("Result commit tree does not match the AgentOS checkpoint");
  }

  private async commitCheckpointed(workspace: CodingWorkspaceRecord): Promise<CodingEvidence> {
    const checkpoint = this.readFinalizeCheckpoint(workspace);
    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    const diff = physicalFile(diffPath);
    const tests = physicalFile(testEvidencePath);
    if (sha256(diff) !== checkpoint.diffSha256 || sha256(tests) !== checkpoint.testEvidenceSha256) {
      throw new Error("AgentOS finalize checkpoint evidence changed");
    }
    const head = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    if (head !== workspace.baseCommit) return this.recoverCommittedEvidence(
      workspace,
      this.requiredRepository(workspace),
      head,
    );
    const tree = (await this.git.run(workspace.worktreePath, ["write-tree"])).stdout.trim();
    const stagedDiff = (await this.git.runBuffer(workspace.worktreePath, [
      ...SAFE_DIFF_ARGS, "--cached", "--binary", workspace.baseCommit, "--",
    ])).stdout;
    if (tree !== checkpoint.resultTree || !stagedDiff.equals(diff)) {
      throw new Error("Checkpointed coding index changed before commit");
    }
    const hooks = mkdtempSync(join(dirname(workspace.worktreePath), ".empty-hooks-"));
    try {
      await this.git.run(workspace.worktreePath, [
        "-c", `core.hooksPath=${hooks}`, "commit", "--no-gpg-sign", "-m", `AgentOS result for ${workspace.workItemId}`,
      ]);
    } finally {
      rmSync(hooks, { recursive: true, force: true });
    }
    const resultCommit = (await this.git.run(workspace.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    await this.verifyResultCommit(workspace, resultCommit, checkpoint);
    const committedDiff = (await this.git.runBuffer(workspace.worktreePath, [
      ...SAFE_DIFF_ARGS, "--binary", `${workspace.baseCommit}..${resultCommit}`, "--",
    ])).stdout;
    if (!committedDiff.equals(diff)) throw new Error("Result commit differs from reviewed worktree diff");
    const settled = this.repository.settleCodingWorkspace(workspace.runId, {
      status: "review_pending",
      resultCommit,
      diffSha256: checkpoint.diffSha256,
      testEvidenceSha256: checkpoint.testEvidenceSha256,
    });
    return this.persistedEvidence(settled);
  }

  private async recoverCommittedEvidence(
    workspace: CodingWorkspaceRecord,
    registered: RepositoryCatalogEntry,
    resultCommit: string,
  ): Promise<CodingEvidence> {
    await this.verifyWorktree(workspace, resultCommit);
    await this.assertNoGitlinksInTree(workspace.worktreePath, resultCommit);
    await this.assertNoGitlinks(workspace.worktreePath);
    await this.verifyCommitShape(workspace, resultCommit);
    const checkpoint = this.readFinalizeCheckpoint(workspace);
    await this.verifyResultCommit(workspace, resultCommit, checkpoint);
    if ((await this.status(workspace.worktreePath)).length > 0) throw new Error("Coding worktree HEAD changed");
    this.assertNoMcp(workspace.worktreePath);
    const { diffPath, testEvidencePath } = this.evidencePaths(workspace);
    const diff = physicalFile(diffPath);
    const tests = physicalFile(testEvidencePath);
    if (sha256(diff) !== checkpoint.diffSha256 || sha256(tests) !== checkpoint.testEvidenceSha256) {
      throw new Error("Recovered evidence differs from AgentOS finalize checkpoint");
    }
    const currentDiff = (await this.git.runBuffer(registered.canonicalPath, [
      ...SAFE_DIFF_ARGS, "--binary", `${workspace.baseCommit}..${resultCommit}`, "--",
    ])).stdout;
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
    await this.assertNoGitlinksInTree(workspace.worktreePath, expectedHead);
    await this.assertNoGitlinks(workspace.worktreePath);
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
