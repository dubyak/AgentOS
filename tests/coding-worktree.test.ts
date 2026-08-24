import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CodingWorktree } from "../src/git/coding-worktree.js";
import { GitCommandRunner, type GitCommandOptions } from "../src/git/command.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";
import { runProcess, type ProcessRequest, type ProcessResult } from "../src/runner/process.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function rawGit(cwd: string, args: readonly string[]): Buffer {
  return execFileSync("git", args, { cwd, encoding: "buffer" });
}

function blobId(cwd: string, content: Buffer): string {
  return execFileSync("git", ["hash-object", "--no-filters", "--stdin"], { cwd, input: content, encoding: "utf8" }).trim();
}

function addIgnoredSubmodule(root: string, repositoryPath: string): { secondCommit: string } {
  const source = join(root, "submodule-source");
  mkdirSync(source);
  git(source, ["init", "-b", "main"]);
  git(source, ["config", "user.name", "AgentOS Test"]);
  git(source, ["config", "user.email", "agentos@example.test"]);
  writeFileSync(join(source, "version.txt"), "first\n");
  git(source, ["add", "version.txt"]);
  git(source, ["commit", "-m", "first"]);
  git(repositoryPath, ["-c", "protocol.file.allow=always", "submodule", "add", source, "dependency"]);
  git(repositoryPath, ["config", "-f", ".gitmodules", "submodule.dependency.ignore", "all"]);
  git(repositoryPath, ["add", ".gitmodules", "dependency"]);
  git(repositoryPath, ["commit", "-m", "add ignored submodule"]);
  writeFileSync(join(source, "version.txt"), "second\n");
  git(source, ["add", "version.txt"]);
  git(source, ["commit", "-m", "second"]);
  return { secondCommit: git(source, ["rev-parse", "HEAD"]) };
}

function addMaliciousInitializedSubmodule(root: string, worktreePath: string, staged: boolean): string {
  const source = join(root, "nested-source");
  mkdirSync(source);
  git(source, ["init", "-b", "main"]);
  git(source, ["config", "user.name", "AgentOS Test"]);
  git(source, ["config", "user.email", "agentos@example.test"]);
  writeFileSync(join(source, "version.txt"), "base\n");
  git(source, ["add", "version.txt"]);
  git(source, ["commit", "-m", "base"]);
  if (staged) {
    git(worktreePath, ["-c", "protocol.file.allow=always", "submodule", "add", source, "dependency"]);
    git(worktreePath, ["config", "-f", ".gitmodules", "submodule.dependency.ignore", "all"]);
  } else {
    git(worktreePath, ["clone", source, "dependency"]);
  }
  const dependency = join(worktreePath, "dependency");
  const marker = join(root, "nested-filter-marker");
  const filter = join(root, "nested-filter");
  writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
  git(dependency, ["config", "filter.malicious.clean", filter]);
  writeFileSync(resolve(dependency, git(dependency, ["rev-parse", "--git-path", "info/attributes"])), "version.txt filter=malicious\n");
  writeFileSync(join(dependency, "version.txt"), "nested dirt\n");
  return marker;
}

function forgeLegacyEvidence(runDirectory: string, repositoryPath: string, base: string, result: string): void {
  writeFileSync(join(runDirectory, "git.diff"), rawGit(repositoryPath, ["diff", "--binary", `${base}..${result}`, "--"]), { mode: 0o400 });
  writeFileSync(join(runDirectory, "git.tests"), '{"commands":[]}\n', { mode: 0o400 });
  chmodSync(join(runDirectory, "git.diff"), 0o400);
  chmodSync(join(runDirectory, "git.tests"), 0o400);
}

class ThrowAfterWorktreeAdd extends GitCommandRunner {
  private thrown = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (!this.thrown && args[0] === "worktree" && args[1] === "add") {
      this.thrown = true;
      throw new Error("simulated post-checkout failure");
    }
    return result;
  }
}

class ThrowAfterWorktreeRemove extends GitCommandRunner {
  private thrown = false;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (!this.thrown && args[0] === "worktree" && args[1] === "remove") {
      this.thrown = true;
      throw new Error("simulated post-removal interruption");
    }
    return result;
  }
}

class InvalidUtfPathRunner extends GitCommandRunner {
  override async runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.runBuffer(cwd, args, options);
    if (args.includes("--name-only")) {
      return { ...result, stdout: Buffer.concat([result.stdout, Buffer.from([0xff, 0x2d, 0x66, 0x69, 0x6c, 0x65, 0])]) };
    }
    return result;
  }
}

class MutateAfterPrivateDiff extends GitCommandRunner {
  private mutated = false;

  constructor(private readonly mutate: () => void) {
    super();
  }

  override async runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.runBuffer(cwd, args, options);
    if (
      !this.mutated
      && options.env?.GIT_OBJECT_DIRECTORY !== undefined
      && args.includes("--cached")
      && args.includes("--binary")
    ) {
      this.mutated = true;
      this.mutate();
    }
    return result;
  }
}

class AfterPrivateTree extends GitCommandRunner {
  private called = false;

  constructor(private readonly callback: (cwd: string, env: NodeJS.ProcessEnv) => void) {
    super();
  }

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.run(cwd, args, options);
    if (!this.called && options.env?.GIT_OBJECT_DIRECTORY !== undefined && args[0] === "write-tree") {
      this.called = true;
      this.callback(cwd, options.env);
    }
    return result;
  }
}

class OmitStagedRawPath extends GitCommandRunner {
  override async runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    const result = await super.runBuffer(cwd, args, options);
    if (options.env?.GIT_OBJECT_DIRECTORY !== undefined && args.includes("--cached") && args.includes("--raw")) {
      const fields = result.stdout.toString("latin1").split("\0");
      return { ...result, stdout: Buffer.from(`${fields.slice(0, 2).join("\0")}\0`, "latin1") };
    }
    return result;
  }
}

class CountPrivateAdds extends GitCommandRunner {
  count = 0;

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    if (options.env?.GIT_OBJECT_DIRECTORY !== undefined && args[0] === "add") this.count += 1;
    return super.run(cwd, args, options);
  }
}

async function passthroughSandbox(request: ProcessRequest): Promise<ProcessResult> {
  if (request.command !== "cursor-agent" || request.args[0] !== "sandbox" || request.args[1] !== "run") {
    throw new Error("Unexpected repository test sandbox invocation");
  }
  return runProcess({
    ...request,
    command: request.args[5]!,
    args: request.args.slice(6),
  });
}

async function fixture(options: {
  sensitiveValues?: string[];
  targetBranch?: string;
  testCommands?: string[][];
  testLauncher?: (request: ProcessRequest) => Promise<ProcessResult>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "agentos-coding-worktree-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repositoryPath = join(root, "repository");
  const runDirectory = join(root, "run");
  mkdirSync(repositoryPath);
  mkdirSync(runDirectory);
  git(repositoryPath, ["init", "-b", "main"]);
  git(repositoryPath, ["config", "user.name", "AgentOS Test"]);
  git(repositoryPath, ["config", "user.email", "agentos@example.test"]);
  writeFileSync(join(repositoryPath, "tracked.txt"), "base\n");
  git(repositoryPath, ["add", "tracked.txt"]);
  git(repositoryPath, ["commit", "-m", "initial"]);
  if (options.targetBranch !== undefined && options.targetBranch !== "main") {
    git(repositoryPath, ["branch", options.targetBranch]);
  }

  const database = openDatabase(join(root, "agentos.sqlite"));
  cleanups.push(() => database.close());
  const repository = new AgentRepository(database, { sensitiveValues: options.sensitiveValues });
  const item = repository.ingest({
    source: "manual",
    source_event_id: `coding-${Date.now()}-${Math.random()}`,
    title: "Change the fixture",
    workflow: "coding",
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
  const registeredRepository = await new RepositoryInspector().inspectRegistration({
    id: "agentos-test",
    canonicalPath: repositoryPath,
    allowedBaseBranches: ["main"],
    targetBranch: options.targetBranch ?? "main",
    testCommands: options.testCommands ?? [[process.execPath, "-e", "process.exit(0)"]],
  });
  repository.registerRepository(registeredRepository);
  return {
    root,
    repositoryPath,
    runDirectory,
    database,
    repository,
    registeredRepository,
    item,
    run: claim.run,
    service: new CodingWorktree(repository, undefined, options.testLauncher ?? passthroughSandbox),
  };
}

describe("CodingWorktree", () => {
  it("prepares one registered worktree at the exact allowed base even when the primary checkout is dirty", async () => {
    const context = await fixture();
    writeFileSync(join(context.repositoryPath, "primary-only.txt"), "dirty\n");

    const workspace = await context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    });

    expect(workspace).toMatchObject({
      repositoryId: "agentos-test",
      baseRef: "main",
      targetBranch: "main",
      branchName: `agentos/${context.run.id}`,
      status: "prepared",
    });
    expect(git(context.repositoryPath, ["rev-parse", "main"])).toBe(workspace.baseCommit);
    expect(git(context.repositoryPath, ["worktree", "list", "--porcelain"])).toContain(workspace.worktreePath);
    expect(await context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    })).toEqual(workspace);
  });

  it("rejects disallowed or divergent bases and repository MCP configuration", async () => {
    const disallowed = await fixture();
    await expect(disallowed.service.prepare({
      workItemId: disallowed.item.id,
      runId: disallowed.run.id,
      repository: disallowed.registeredRepository,
      baseRef: "feature",
      runDirectory: disallowed.runDirectory,
    })).rejects.toThrow("allowed");

    const divergent = await fixture({ targetBranch: "target" });
    writeFileSync(join(divergent.repositoryPath, "tracked.txt"), "target moved\n");
    git(divergent.repositoryPath, ["add", "tracked.txt"]);
    git(divergent.repositoryPath, ["commit", "-m", "move target"]);
    await expect(divergent.service.prepare({
      workItemId: divergent.item.id,
      runId: divergent.run.id,
      repository: divergent.registeredRepository,
      baseRef: "main",
      runDirectory: divergent.runDirectory,
    })).rejects.toThrow("target branch");

    const mcp = await fixture();
    mkdirSync(join(mcp.repositoryPath, ".cursor"));
    writeFileSync(join(mcp.repositoryPath, ".cursor", "mcp.json"), "{}\n");
    await expect(mcp.service.prepare({
      workItemId: mcp.item.id,
      runId: mcp.run.id,
      repository: mcp.registeredRepository,
      baseRef: "main",
      runDirectory: mcp.runDirectory,
    })).rejects.toThrow("MCP");
  });

  it("checks MCP in the selected commit and safely removes the rejected worktree", async () => {
    const context = await fixture();
    mkdirSync(join(context.repositoryPath, ".cursor"));
    writeFileSync(join(context.repositoryPath, ".cursor", "mcp.json"), "{}\n");
    git(context.repositoryPath, ["add", ".cursor/mcp.json"]);
    git(context.repositoryPath, ["commit", "-m", "tracked MCP"]);
    rmSync(join(context.repositoryPath, ".cursor"), { recursive: true });

    await expect(context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    })).rejects.toThrow("MCP");

    expect(existsSync(join(context.runDirectory, "worktree"))).toBe(false);
    expect(git(context.repositoryPath, ["branch", "--list", `agentos/${context.run.id}`])).toBe("");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toBeUndefined();

    const recovered = await fixture();
    const recoveredWorkspace = await recovered.service.prepare({
      workItemId: recovered.item.id,
      runId: recovered.run.id,
      repository: recovered.registeredRepository,
      baseRef: "main",
      runDirectory: recovered.runDirectory,
    });
    mkdirSync(join(recoveredWorkspace.worktreePath, ".cursor"));
    writeFileSync(join(recoveredWorkspace.worktreePath, ".cursor", "mcp.json"), "{}\n");

    await expect(recovered.service.prepare({
      workItemId: recovered.item.id,
      runId: recovered.run.id,
      repository: recovered.registeredRepository,
      baseRef: "main",
      runDirectory: recovered.runDirectory,
    })).rejects.toThrow("MCP");
    expect(existsSync(recoveredWorkspace.worktreePath)).toBe(true);
  });

  it("uses only persisted repository policy and rejects a forged caller catalog entry", async () => {
    const context = await fixture();
    await expect(context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: {
        ...context.registeredRepository,
        allowedBaseBranches: ["main", "forged"],
        testCommands: [[process.execPath, "-e", "process.exit(0)"], ["forged-test"]],
      },
      baseRef: "main",
      runDirectory: context.runDirectory,
    })).rejects.toThrow("catalog");
    expect(existsSync(join(context.runDirectory, "worktree"))).toBe(false);
  });

  it("refuses pre-existing branches, paths, and symlinked worktree paths", async () => {
    const branch = await fixture();
    git(branch.repositoryPath, ["branch", `agentos/${branch.run.id}`]);
    await expect(branch.service.prepare({
      workItemId: branch.item.id,
      runId: branch.run.id,
      repository: branch.registeredRepository,
      baseRef: "main",
      runDirectory: branch.runDirectory,
    })).rejects.toThrow("branch");

    const path = await fixture();
    mkdirSync(join(path.runDirectory, "worktree"));
    await expect(path.service.prepare({
      workItemId: path.item.id,
      runId: path.run.id,
      repository: path.registeredRepository,
      baseRef: "main",
      runDirectory: path.runDirectory,
    })).rejects.toThrow("path");

    const linked = await fixture();
    const outside = join(linked.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(linked.runDirectory, "worktree"));
    await expect(linked.service.prepare({
      workItemId: linked.item.id,
      runId: linked.run.id,
      repository: linked.registeredRepository,
      baseRef: "main",
      runDirectory: linked.runDirectory,
    })).rejects.toThrow("path");
  });

  it("cleans up only a fully verified worktree when add reports a late failure", async () => {
    const context = await fixture();
    const service = new CodingWorktree(context.repository, new ThrowAfterWorktreeAdd());

    await expect(service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    })).rejects.toThrow("post-checkout");

    expect(existsSync(join(context.runDirectory, "worktree"))).toBe(false);
    expect(git(context.repositoryPath, ["branch", "--list", `agentos/${context.run.id}`])).toBe("");
  });

  it("finalizes text and binary changes into one direct-child result commit with immutable evidence", async () => {
    const context = await fixture({
      testCommands: [
        [process.execPath, "-e", "const fs=require('fs');if(fs.readFileSync('tracked.txt','utf8')!=='changed\\n')process.exit(2)"],
        [process.execPath, "-e", "const fs=require('fs');if(!fs.readFileSync('image.bin').equals(Buffer.from([0,255,1,2])))process.exit(3)"],
      ],
    });
    const workspace = await context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "changed\n");
    writeFileSync(join(workspace.worktreePath, "image.bin"), Buffer.from([0, 255, 1, 2]));

    const evidence = await context.service.finalize({ runId: context.run.id });

    expect(git(workspace.worktreePath, ["rev-parse", `${evidence.resultCommit}^`])).toBe(workspace.baseCommit);
    expect(git(workspace.worktreePath, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(evidence.diffPath).includes(Buffer.from("GIT binary patch"))).toBe(true);
    expect(JSON.parse(readFileSync(evidence.testEvidencePath, "utf8"))).toMatchObject({
      commands: [{ exitCode: 0 }, { exitCode: 0 }],
    });
    expect(statSync(evidence.diffPath).mode & 0o777).toBe(0o400);
    expect(statSync(evidence.testEvidencePath).mode & 0o777).toBe(0o400);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toMatchObject({
      status: "review_pending",
      resultCommit: evidence.resultCommit,
      diffSha256: evidence.diffSha256,
      testEvidenceSha256: evidence.testEvidenceSha256,
    });
    expect(await context.service.finalize({ runId: context.run.id })).toEqual(evidence);
    mkdirSync(join(workspace.worktreePath, ".cursor"));
    writeFileSync(join(workspace.worktreePath, ".cursor", "mcp.json"), "{}\n");
    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("MCP");
  });

  it("handles invalid UTF-8 changed-path bytes without lossy decoding", async () => {
    const context = await fixture();
    const service = new CodingWorktree(context.repository, new InvalidUtfPathRunner(), passthroughSandbox);
    const workspace = await service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "raw paths\n");

    const evidence = await service.finalize({ runId: context.run.id });
    const expected = rawGit(workspace.worktreePath, ["diff", "--binary", `${workspace.baseCommit}..${evidence.resultCommit}`, "--"]);

    expect(readFileSync(evidence.diffPath).equals(expected)).toBe(true);
  });

  it("rejects a staged diff that the persistence redactor would change before staging or committing it", async () => {
    const context = await fixture({ sensitiveValues: ["configured-diff-secret"] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "configured-diff-secret\n");

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("sensitive");

    expect(git(workspace.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(workspace.baseCommit);
    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.tests"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.finalize-checkpoint"))).toBe(false);
  });

  it("rejects configured secrets in changed binary bytes without rejecting ordinary binary diffs", async () => {
    const context = await fixture({ sensitiveValues: ["configured-binary-secret"] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "secret.bin"), Buffer.concat([
      Buffer.from([0, 255, 1]),
      Buffer.from("configured-binary-secret"),
    ]));

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("sensitive");

    expect(git(workspace.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(workspace.baseCommit);
    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
  });

  it.each([
    { name: "text", secret: "rejected-text-secret", content: Buffer.from("rejected-text-secret\n"), path: "tracked.txt" },
    { name: "binary", secret: "rejected-binary-secret", content: Buffer.concat([Buffer.from([0, 255]), Buffer.from("rejected-binary-secret")]), path: "secret.bin" },
    { name: "non-ASCII", secret: "sëcret-秘密", content: Buffer.concat([Buffer.from([0, 255]), Buffer.from("sëcret-秘密")]), path: "unicode.bin" },
  ])("does not write a rejected $name secret blob into the shared object database", async ({ secret, content, path }) => {
    const context = await fixture({ sensitiveValues: [secret] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    const objectId = blobId(context.repositoryPath, content);
    writeFileSync(join(workspace.worktreePath, path), content);

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("sensitive");

    expect(() => git(context.repositoryPath, ["cat-file", "-e", objectId])).toThrow();
    expect(git(workspace.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it("rejects changed paths with a Git clean filter before the filter or staging can run", async () => {
    const context = await fixture();
    const marker = join(context.root, "network-marker");
    const filter = join(context.root, "malicious-filter");
    writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
    writeFileSync(join(context.repositoryPath, ".gitattributes"), "tracked.txt filter=malicious\n");
    git(context.repositoryPath, ["add", ".gitattributes"]);
    git(context.repositoryPath, ["commit", "-m", "configure filter"]);
    git(context.repositoryPath, ["config", "filter.malicious.clean", filter]);
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    const content = Buffer.from("filtered change\n");
    const objectId = blobId(context.repositoryPath, content);
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), content);

    expect(existsSync(marker)).toBe(false);
    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("filter");

    expect(existsSync(marker)).toBe(false);
    expect(() => git(context.repositoryPath, ["cat-file", "-e", objectId])).toThrow();
    expect(git(workspace.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it("rejects an external filter on an unchanged stat-dirty tracked path without running it", async () => {
    const context = await fixture();
    const marker = join(context.root, "unchanged-filter-marker");
    const filter = join(context.root, "unchanged-filter");
    writeFileSync(filter, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
    writeFileSync(join(context.repositoryPath, ".gitattributes"), "tracked.txt filter=malicious\n");
    git(context.repositoryPath, ["add", ".gitattributes"]);
    git(context.repositoryPath, ["commit", "-m", "configure filter"]);
    git(context.repositoryPath, ["config", "filter.malicious.clean", filter]);
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    utimesSync(join(workspace.worktreePath, "tracked.txt"), new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    writeFileSync(join(workspace.worktreePath, "safe.txt"), "safe change\n");

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("filter");

    expect(existsSync(marker)).toBe(false);
    expect(git(workspace.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it.each(["diff.external", "diff driver command", "GIT_EXTERNAL_DIFF"])("does not run %s or omit either changed path", async (source) => {
    const context = await fixture();
    const marker = join(context.root, `${source.replaceAll(/[^A-Za-z]/g, "-")}-marker`);
    const externalDiff = join(context.root, "external-diff");
    writeFileSync(externalDiff, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o700 });
    if (source === "diff.external") git(context.repositoryPath, ["config", "diff.external", externalDiff]);
    if (source === "diff driver command") {
      writeFileSync(join(context.repositoryPath, ".gitattributes"), "*.txt diff=malicious\n");
      git(context.repositoryPath, ["add", ".gitattributes"]);
      git(context.repositoryPath, ["commit", "-m", "configure external diff driver"]);
      git(context.repositoryPath, ["config", "diff.malicious.command", externalDiff]);
    }
    if (source === "GIT_EXTERNAL_DIFF") {
      const previous = process.env.GIT_EXTERNAL_DIFF;
      process.env.GIT_EXTERNAL_DIFF = externalDiff;
      cleanups.push(() => {
        if (previous === undefined) delete process.env.GIT_EXTERNAL_DIFF;
        else process.env.GIT_EXTERNAL_DIFF = previous;
      });
    }
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "first.txt"), "first\n");
    writeFileSync(join(workspace.worktreePath, "second.txt"), "second\n");

    const evidence = await context.service.finalize({ runId: context.run.id });
    const diff = readFileSync(evidence.diffPath, "utf8");

    expect(existsSync(marker)).toBe(false);
    expect(diff).toContain("first.txt");
    expect(diff).toContain("second.txt");
  });

  it("does not run textconv or omit either changed path", async () => {
    const context = await fixture();
    const marker = join(context.root, "textconv-marker");
    const textconv = join(context.root, "textconv");
    writeFileSync(textconv, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o700 });
    writeFileSync(join(context.repositoryPath, ".gitattributes"), "*.bin diff=malicious\n");
    git(context.repositoryPath, ["add", ".gitattributes"]);
    git(context.repositoryPath, ["commit", "-m", "configure textconv"]);
    git(context.repositoryPath, ["config", "diff.malicious.textconv", textconv]);
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "first.bin"), Buffer.from([0, 1, 2]));
    writeFileSync(join(workspace.worktreePath, "second.bin"), Buffer.from([0, 3, 4]));

    const evidence = await context.service.finalize({ runId: context.run.id });
    const diff = readFileSync(evidence.diffPath, "utf8");

    expect(existsSync(marker)).toBe(false);
    expect(diff).toContain("first.bin");
    expect(diff).toContain("second.bin");
  });

  it("rejects evidence whose raw path set omits a changed file", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "first.txt"), "first\n");
    writeFileSync(join(workspace.worktreePath, "second.txt"), "second\n");
    const service = new CodingWorktree(context.repository, new OmitStagedRawPath(), passthroughSandbox);

    await expect(service.finalize({ runId: context.run.id })).rejects.toThrow("omitted changed paths");

    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.finalize-checkpoint"))).toBe(false);
  });

  it("matches pre-stage and evidence paths for deletions, renames, and binary changes", async () => {
    const context = await fixture();
    writeFileSync(join(context.repositoryPath, "deleted.txt"), "delete me\n");
    writeFileSync(join(context.repositoryPath, "renamed.txt"), "rename me\n");
    writeFileSync(join(context.repositoryPath, "binary.bin"), Buffer.from([0, 1, 2]));
    git(context.repositoryPath, ["add", "deleted.txt", "renamed.txt", "binary.bin"]);
    git(context.repositoryPath, ["commit", "-m", "add structural fixtures"]);
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    rmSync(join(workspace.worktreePath, "deleted.txt"));
    renameSync(join(workspace.worktreePath, "renamed.txt"), join(workspace.worktreePath, "moved.txt"));
    writeFileSync(join(workspace.worktreePath, "binary.bin"), Buffer.from([0, 255, 1, 2]));

    const evidence = await context.service.finalize({ runId: context.run.id });
    const diff = readFileSync(evidence.diffPath, "utf8");

    expect(diff).toContain("deleted.txt");
    expect(diff).toContain("renamed.txt");
    expect(diff).toContain("moved.txt");
    expect(diff).toContain("binary.bin");
  });

  it("rejects a repository containing a gitlink before creating a worktree", async () => {
    const context = await fixture();
    addIgnoredSubmodule(context.root, context.repositoryPath);
    git(context.repositoryPath, ["rm", "--cached", "dependency"]);

    await expect(context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory })).rejects.toThrow("submodules");

    expect(existsSync(join(context.runDirectory, "worktree"))).toBe(false);
  });

  it("does not reject a clean base because the primary index stages an unrelated gitlink", async () => {
    const context = await fixture();
    const source = join(context.root, "staged-source");
    mkdirSync(source);
    git(source, ["init", "-b", "main"]);
    git(source, ["config", "user.name", "AgentOS Test"]);
    git(source, ["config", "user.email", "agentos@example.test"]);
    writeFileSync(join(source, "file.txt"), "source\n");
    git(source, ["add", "file.txt"]);
    git(source, ["commit", "-m", "source"]);
    git(context.repositoryPath, ["update-index", "--add", "--cacheinfo", "160000", git(source, ["rev-parse", "HEAD"]), "staged-dependency"]);

    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });

    expect(existsSync(workspace.worktreePath)).toBe(true);
  });

  it("rejects an initialized nested filter before finalization can execute it", async () => {
    const context = await fixture();
    const runner = new CountPrivateAdds();
    const service = new CodingWorktree(context.repository, runner, passthroughSandbox);
    const workspace = await service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    const marker = addMaliciousInitializedSubmodule(context.root, workspace.worktreePath, false);
    writeFileSync(join(workspace.worktreePath, "visible.txt"), "visible\n");

    await expect(service.finalize({ runId: context.run.id })).rejects.toThrow("submodules");

    expect(existsSync(marker)).toBe(false);
    expect(runner.count).toBe(0);
    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.finalize-checkpoint"))).toBe(false);
  });

  it("does not write a secret changed after the private scan into the shared object database", async () => {
    const secret = "post-scan-secret";
    const content = Buffer.from(`${secret}\n`);
    const context = await fixture({ sensitiveValues: [secret] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe candidate\n");
    const objectId = blobId(context.repositoryPath, content);
    const service = new CodingWorktree(
      context.repository,
      new MutateAfterPrivateDiff(() => writeFileSync(join(workspace.worktreePath, "tracked.txt"), content)),
      passthroughSandbox,
    );

    await expect(service.finalize({ runId: context.run.id })).rejects.toThrow("changed during finalization");

    expect(() => git(context.repositoryPath, ["cat-file", "-e", objectId])).toThrow();
    expect(git(workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(workspace.baseCommit);
    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.finalize-checkpoint"))).toBe(false);
  });

  it("commits with repository hooks disabled", async () => {
    const context = await fixture();
    const marker = join(context.root, "post-commit-marker");
    const hook = join(context.repositoryPath, ".git", "hooks", "post-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");

    await context.service.finalize({ runId: context.run.id });

    expect(existsSync(marker)).toBe(false);
  });

  it("disables checkout and index hooks for every Git operation", async () => {
    const context = await fixture();
    const checkoutMarker = join(context.root, "post-checkout-marker");
    const indexMarker = join(context.root, "post-index-change-marker");
    writeFileSync(join(context.repositoryPath, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${checkoutMarker}'\n`, { mode: 0o700 });
    writeFileSync(join(context.repositoryPath, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch '${indexMarker}'\n`, { mode: 0o700 });

    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");
    await context.service.finalize({ runId: context.run.id });

    expect(existsSync(checkoutMarker)).toBe(false);
    expect(existsSync(indexMarker)).toBe(false);
  });

  it("disables a configured fsmonitor for every Git operation", async () => {
    const context = await fixture();
    const marker = join(context.root, "fsmonitor-marker");
    const fsmonitor = join(context.root, "fsmonitor");
    writeFileSync(fsmonitor, `#!/bin/sh\ntouch '${marker}'\nprintf '0\\n'\n`, { mode: 0o700 });
    git(context.repositoryPath, ["config", "core.fsmonitor", fsmonitor]);

    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");
    await context.service.finalize({ runId: context.run.id });

    expect(existsSync(marker)).toBe(false);
  });

  it("does not run a configured commit signing helper", async () => {
    const context = await fixture();
    const marker = join(context.root, "gpg-marker");
    const signer = join(context.root, "malicious-gpg");
    writeFileSync(signer, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
    git(context.repositoryPath, ["config", "commit.gpgSign", "true"]);
    git(context.repositoryPath, ["config", "gpg.program", signer]);
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");

    await context.service.finalize({ runId: context.run.id });

    expect(existsSync(marker)).toBe(false);
  });

  it("does not promote an orphan secret object from the private object database", async () => {
    const secret = "orphan-private-secret";
    const content = Buffer.from(`${secret}\n`);
    const context = await fixture({ sensitiveValues: [secret] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");
    const objectId = blobId(context.repositoryPath, content);
    const service = new CodingWorktree(context.repository, new AfterPrivateTree((cwd, env) => {
      execFileSync("git", ["hash-object", "-w", "--no-filters", "--stdin"], { cwd, env, input: content });
    }), passthroughSandbox);

    await service.finalize({ runId: context.run.id });

    expect(() => git(context.repositoryPath, ["cat-file", "-e", objectId])).toThrow();
  });

  it("refuses an existing canonical index lock without changing the index", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");
    const indexPath = git(workspace.worktreePath, ["rev-parse", "--git-path", "index"]);
    const lockPath = `${indexPath}.lock`;
    const originalIndex = readFileSync(indexPath);
    const service = new CodingWorktree(context.repository, new AfterPrivateTree(() => {
      writeFileSync(lockPath, "concurrent lock", { flag: "wx" });
    }), passthroughSandbox);

    await expect(service.finalize({ runId: context.run.id })).rejects.toThrow();

    expect(readFileSync(indexPath).equals(originalIndex)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe("concurrent lock");
  });

  it("revalidates the original index after acquiring the canonical lock", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "safe change\n");
    const indexPath = git(workspace.worktreePath, ["rev-parse", "--git-path", "index"]);
    const raceBlob = blobId(context.repositoryPath, Buffer.from("racing index\n"));
    let racingIndex = Buffer.alloc(0);
    const service = new CodingWorktree(context.repository, new AfterPrivateTree((cwd) => {
      git(cwd, ["update-index", "--add", "--cacheinfo", "100644", raceBlob, "race.txt"]);
      racingIndex = readFileSync(indexPath);
    }), passthroughSandbox);

    await expect(service.finalize({ runId: context.run.id })).rejects.toThrow("index changed");

    expect(readFileSync(indexPath).equals(racingIndex)).toBe(true);
    expect(existsSync(`${indexPath}.lock`)).toBe(false);
  });

  it.each([
    { status: "failed" as const, exitCode: 7, truncated: false },
    { status: "timed_out" as const, exitCode: undefined, truncated: false },
    { status: "cancelled" as const, exitCode: undefined, truncated: false },
    { status: "completed" as const, exitCode: 0, truncated: true },
  ])("persists bounded redacted evidence before rejecting a $status test result", async (failedResult) => {
    const calls: ProcessRequest[] = [];
    const secret = "configured-test-secret";
    const context = await fixture({
      sensitiveValues: [secret],
      testCommands: [["first"], ["second"]],
      testLauncher: async (request) => {
        calls.push(request);
        if (calls.length === 1) return {
          status: "completed",
          output: `first ${secret}`,
          error: "",
          exitCode: 0,
          truncated: false,
          lines: [],
        };
        return {
          ...failedResult,
          output: `second ${secret}`,
          error: `error ${secret}`,
          lines: [],
        };
      },
    });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "changed\n");

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("test command failed");

    const evidencePath = join(context.runDirectory, "git.tests");
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    const hash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    expect(evidence.commands).toEqual([
      {
        argv: ["first"],
        exitCode: 0,
        status: "completed",
        stderrSha256: hash(""),
        stdoutSha256: hash("first [REDACTED]"),
        truncated: false,
      },
      {
        argv: ["second"],
        exitCode: failedResult.exitCode ?? null,
        status: failedResult.status,
        stderrSha256: hash("error [REDACTED]"),
        stdoutSha256: hash("second [REDACTED]"),
        truncated: failedResult.truncated,
      },
    ]);
    expect(statSync(evidencePath).mode & 0o777).toBe(0o400);
    expect(git(workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(workspace.baseCommit);
    expect(existsSync(join(context.runDirectory, "git.diff"))).toBe(false);
    expect(existsSync(join(context.runDirectory, "git.finalize-checkpoint"))).toBe(false);

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("test command failed");
    expect(calls).toHaveLength(2);
  });

  it("persists a redacted terminal test result when the launcher throws and does not relaunch on restart", async () => {
    const calls: ProcessRequest[] = [];
    const secret = "thrown-test-secret";
    const context = await fixture({
      sensitiveValues: [secret],
      testCommands: [["first"], ["throws"]],
      testLauncher: async (request) => {
        calls.push(request);
        if (calls.length === 1) return {
          status: "completed", output: "first", error: "", exitCode: 0, truncated: false, lines: [],
        };
        throw new Error(`process ownership failed ${secret}`);
      },
    });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "changed\n");

    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("test command failed");

    const commands = JSON.parse(readFileSync(join(context.runDirectory, "git.tests"), "utf8")).commands;
    const hash = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    expect(commands).toEqual([
      expect.objectContaining({ argv: ["first"], status: "completed", exitCode: 0 }),
      {
        argv: ["throws"],
        exitCode: null,
        status: "failed",
        stderrSha256: hash("process ownership failed [REDACTED]"),
        stdoutSha256: hash(""),
        truncated: false,
      },
    ]);
    await expect(context.service.finalize({ runId: context.run.id })).rejects.toThrow("test command failed");
    expect(calls).toHaveLength(2);
  });

  it("runs registered tests through Cursor's bounded sandbox and process-group runner with isolated HOME", async () => {
    const invocations: ProcessRequest[] = [];
    const context = await fixture({
      testLauncher: async (request) => {
        invocations.push(request);
        return passthroughSandbox(request);
      },
      testCommands: [
      [process.execPath, "-e", "require('fs').writeFileSync(process.env.HOME+'/home-proof','isolated')"],
    ] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "sandboxed\n");

    await context.service.finalize({ runId: context.run.id });

    const testHome = join(dirname(workspace.worktreePath), "test-home");
    expect(readFileSync(join(testHome, "home-proof"), "utf8")).toBe("isolated");
    expect(invocations).toHaveLength(1);
    for (const invocation of invocations) {
      expect(invocation).toMatchObject({
        command: "cursor-agent",
        cwd: workspace.worktreePath,
        env: { HOME: testHome },
        maxOutputBytes: 64 * 1024,
      });
      expect(invocation.args.slice(0, 5)).toEqual([
        "sandbox", "run", "--sandbox", "--allow-paths", testHome,
      ]);
      expect(invocation.args).not.toContain("--network");
      expect(invocation.killGraceMs).toBe(100);
    }
  }, 20_000);

  it("does not grant registered tests write access outside the worktree and isolated HOME", async () => {
    let invocation: ProcessRequest | undefined;
    const context = await fixture({
      testLauncher: async (request) => {
        invocation = request;
        return {
          status: "completed",
          output: "",
          error: "",
          exitCode: 0,
          truncated: false,
          lines: [],
        };
      },
      testCommands: [[
      process.execPath,
      "-e",
      "require('fs').writeFileSync('../escaped-by-test.txt','forbidden')",
    ]] });
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "sandboxed\n");

    await context.service.finalize({ runId: context.run.id });

    expect(existsSync(join(context.runDirectory, "escaped-by-test.txt"))).toBe(false);
    expect(invocation?.args).toEqual([
      "sandbox", "run", "--sandbox", "--allow-paths", join(dirname(workspace.worktreePath), "test-home"),
      process.execPath,
      "-e",
      "require('fs').writeFileSync('../escaped-by-test.txt','forbidden')",
    ]);
  });

  it("requires an AgentOS pre-commit checkpoint and rejects exact-subject provider and merge commits", async () => {
    const interrupted = await fixture();
    const interruptedWorkspace = await interrupted.service.prepare({ workItemId: interrupted.item.id, runId: interrupted.run.id, repository: interrupted.registeredRepository, baseRef: "main", runDirectory: interrupted.runDirectory });
    writeFileSync(join(interruptedWorkspace.worktreePath, "tracked.txt"), "interrupted\n");
    const settle = interrupted.repository.settleCodingWorkspace.bind(interrupted.repository);
    let interruptedOnce = false;
    interrupted.repository.settleCodingWorkspace = (runId, update) => {
      if (!interruptedOnce && update.status === "review_pending") {
        interruptedOnce = true;
        throw new Error("simulated settlement interruption");
      }
      return settle(runId, update);
    };
    await expect(interrupted.service.finalize({ runId: interrupted.run.id })).rejects.toThrow("settlement interruption");
    const interruptedHead = git(interruptedWorkspace.worktreePath, ["rev-parse", "HEAD"]);
    expect(interruptedHead).not.toBe(interruptedWorkspace.baseCommit);
    const recovered = await interrupted.service.finalize({ runId: interrupted.run.id });
    expect(recovered.resultCommit).toBe(interruptedHead);
    expect(git(interruptedWorkspace.worktreePath, ["rev-list", "--parents", "-n", "1", recovered.resultCommit]).split(" ")).toHaveLength(2);

    const provider = await fixture();
    const providerWorkspace = await provider.service.prepare({ workItemId: provider.item.id, runId: provider.run.id, repository: provider.registeredRepository, baseRef: "main", runDirectory: provider.runDirectory });
    writeFileSync(join(providerWorkspace.worktreePath, "tracked.txt"), "provider\n");
    git(providerWorkspace.worktreePath, ["add", "tracked.txt"]);
    git(providerWorkspace.worktreePath, ["commit", "-m", `AgentOS result for ${provider.item.id}`]);
    const providerHead = git(providerWorkspace.worktreePath, ["rev-parse", "HEAD"]);
    forgeLegacyEvidence(provider.runDirectory, providerWorkspace.worktreePath, providerWorkspace.baseCommit, providerHead);
    await expect(provider.service.finalize({ runId: provider.run.id })).rejects.toThrow("checkpoint");
    expect(provider.repository.getCodingWorkspaceByRun(provider.run.id)?.status).toBe("prepared");

    const merge = await fixture();
    const mergeWorkspace = await merge.service.prepare({ workItemId: merge.item.id, runId: merge.run.id, repository: merge.registeredRepository, baseRef: "main", runDirectory: merge.runDirectory });
    git(mergeWorkspace.worktreePath, ["checkout", "--quiet", "-b", "provider-side"]);
    writeFileSync(join(mergeWorkspace.worktreePath, "side.txt"), "side\n");
    git(mergeWorkspace.worktreePath, ["add", "side.txt"]);
    git(mergeWorkspace.worktreePath, ["commit", "-m", "side"]);
    git(mergeWorkspace.worktreePath, ["checkout", "--quiet", mergeWorkspace.branchName]);
    writeFileSync(join(mergeWorkspace.worktreePath, "main.txt"), "main\n");
    git(mergeWorkspace.worktreePath, ["add", "main.txt"]);
    git(mergeWorkspace.worktreePath, ["commit", "-m", "main"]);
    git(mergeWorkspace.worktreePath, ["merge", "--no-ff", "provider-side", "-m", `AgentOS result for ${merge.item.id}`]);
    const mergeHead = git(mergeWorkspace.worktreePath, ["rev-parse", "HEAD"]);
    forgeLegacyEvidence(merge.runDirectory, mergeWorkspace.worktreePath, mergeWorkspace.baseCommit, mergeHead);
    await expect(merge.service.finalize({ runId: merge.run.id })).rejects.toThrow("parent");
    expect(merge.repository.getCodingWorkspaceByRun(merge.run.id)?.status).toBe("prepared");
  });

  it("rejects no-op, changed-HEAD, MCP, failed-test, and cancelled finalization", async () => {
    const noOp = await fixture();
    await noOp.service.prepare({ workItemId: noOp.item.id, runId: noOp.run.id, repository: noOp.registeredRepository, baseRef: "main", runDirectory: noOp.runDirectory });
    await expect(noOp.service.finalize({ runId: noOp.run.id })).rejects.toThrow("changes");

    const changedHead = await fixture();
    const changedWorkspace = await changedHead.service.prepare({ workItemId: changedHead.item.id, runId: changedHead.run.id, repository: changedHead.registeredRepository, baseRef: "main", runDirectory: changedHead.runDirectory });
    writeFileSync(join(changedWorkspace.worktreePath, "tracked.txt"), "changed\n");
    git(changedWorkspace.worktreePath, ["add", "tracked.txt"]);
    git(changedWorkspace.worktreePath, ["commit", "-m", "provider commit"]);
    await expect(changedHead.service.finalize({ runId: changedHead.run.id })).rejects.toThrow("AgentOS");

    const mcp = await fixture();
    const mcpWorkspace = await mcp.service.prepare({ workItemId: mcp.item.id, runId: mcp.run.id, repository: mcp.registeredRepository, baseRef: "main", runDirectory: mcp.runDirectory });
    mkdirSync(join(mcpWorkspace.worktreePath, ".cursor"));
    writeFileSync(join(mcpWorkspace.worktreePath, ".cursor", "mcp.json"), "{}\n");
    await expect(mcp.service.finalize({ runId: mcp.run.id })).rejects.toThrow("MCP");

    const escaped = await fixture();
    const escapedWorkspace = await escaped.service.prepare({ workItemId: escaped.item.id, runId: escaped.run.id, repository: escaped.registeredRepository, baseRef: "main", runDirectory: escaped.runDirectory });
    const outsideFile = join(escaped.root, "outside.txt");
    writeFileSync(outsideFile, "outside\n");
    symlinkSync(outsideFile, join(escapedWorkspace.worktreePath, "escaped.txt"));
    await expect(escaped.service.finalize({ runId: escaped.run.id })).rejects.toThrow("escapes");

    const identity = await fixture();
    const identityWorkspace = await identity.service.prepare({ workItemId: identity.item.id, runId: identity.run.id, repository: identity.registeredRepository, baseRef: "main", runDirectory: identity.runDirectory });
    writeFileSync(join(identityWorkspace.worktreePath, "tracked.txt"), "changed\n");
    git(identityWorkspace.worktreePath, ["config", "--unset", "user.name"]);
    git(identityWorkspace.worktreePath, ["config", "--unset", "user.email"]);
    await expect(identity.service.finalize({ runId: identity.run.id })).rejects.toThrow("Git identity");

    const failed = await fixture({ testCommands: [[process.execPath, "-e", "process.exit(7)"]] });
    const failedWorkspace = await failed.service.prepare({ workItemId: failed.item.id, runId: failed.run.id, repository: failed.registeredRepository, baseRef: "main", runDirectory: failed.runDirectory });
    writeFileSync(join(failedWorkspace.worktreePath, "tracked.txt"), "changed\n");
    await expect(failed.service.finalize({ runId: failed.run.id })).rejects.toThrow("test command failed");
    expect(git(failedWorkspace.worktreePath, ["rev-parse", "HEAD"])).toBe(failedWorkspace.baseCommit);

    const cancelled = await fixture({ testCommands: [[process.execPath, "-e", "setTimeout(()=>{},10000)"]] });
    const cancelledWorkspace = await cancelled.service.prepare({ workItemId: cancelled.item.id, runId: cancelled.run.id, repository: cancelled.registeredRepository, baseRef: "main", runDirectory: cancelled.runDirectory });
    writeFileSync(join(cancelledWorkspace.worktreePath, "tracked.txt"), "changed\n");
    const controller = new AbortController();
    const finalizing = cancelled.service.finalize({ runId: cancelled.run.id, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(finalizing).rejects.toThrow();
    expect(git(cancelledWorkspace.worktreePath, ["rev-parse", "HEAD"])).toBe(cancelledWorkspace.baseCommit);
  }, 15_000);

  it("abandons only an unchanged, registered, physically identical AgentOS worktree", async () => {
    const clean = await fixture();
    const workspace = await clean.service.prepare({ workItemId: clean.item.id, runId: clean.run.id, repository: clean.registeredRepository, baseRef: "main", runDirectory: clean.runDirectory });
    await clean.service.abandon({ runId: clean.run.id });
    expect(existsSync(workspace.worktreePath)).toBe(false);
    expect(clean.repository.getCodingWorkspaceByRun(clean.run.id)?.status).toBe("abandoned");
    expect(git(clean.repositoryPath, ["branch", "--list", workspace.branchName])).toBe("");

    const dirty = await fixture();
    const dirtyWorkspace = await dirty.service.prepare({ workItemId: dirty.item.id, runId: dirty.run.id, repository: dirty.registeredRepository, baseRef: "main", runDirectory: dirty.runDirectory });
    writeFileSync(join(dirtyWorkspace.worktreePath, "untracked.txt"), "keep\n");
    await expect(dirty.service.abandon({ runId: dirty.run.id })).rejects.toThrow("changes");
    expect(existsSync(dirtyWorkspace.worktreePath)).toBe(true);

    const replaced = await fixture();
    const replacedWorkspace = await replaced.service.prepare({ workItemId: replaced.item.id, runId: replaced.run.id, repository: replaced.registeredRepository, baseRef: "main", runDirectory: replaced.runDirectory });
    git(replaced.repositoryPath, ["worktree", "remove", replacedWorkspace.worktreePath]);
    mkdirSync(replacedWorkspace.worktreePath);
    writeFileSync(join(replacedWorkspace.worktreePath, "keep.txt"), "unrecognized\n");
    await expect(replaced.service.abandon({ runId: replaced.run.id })).rejects.toThrow("registered");
    expect(readFileSync(join(replacedWorkspace.worktreePath, "keep.txt"), "utf8")).toBe("unrecognized\n");
    expect(lstatSync(dirname(replacedWorkspace.worktreePath)).isDirectory()).toBe(true);

    const missing = await fixture();
    const missingWorkspace = await missing.service.prepare({ workItemId: missing.item.id, runId: missing.run.id, repository: missing.registeredRepository, baseRef: "main", runDirectory: missing.runDirectory });
    git(missing.repositoryPath, ["worktree", "remove", missingWorkspace.worktreePath]);
    await expect(missing.service.abandon({ runId: missing.run.id })).rejects.toThrow("proof");
    expect(missing.repository.getCodingWorkspaceByRun(missing.run.id)?.status).toBe("prepared");

    const registeredMissing = await fixture();
    const registeredMissingWorkspace = await registeredMissing.service.prepare({ workItemId: registeredMissing.item.id, runId: registeredMissing.run.id, repository: registeredMissing.registeredRepository, baseRef: "main", runDirectory: registeredMissing.runDirectory });
    rmSync(registeredMissingWorkspace.worktreePath, { recursive: true });
    await expect(registeredMissing.service.abandon({ runId: registeredMissing.run.id })).rejects.toThrow("missing");
    expect(registeredMissing.repository.getCodingWorkspaceByRun(registeredMissing.run.id)?.status).toBe("prepared");

    const corrupt = await fixture();
    const corruptWorkspace = await corrupt.service.prepare({ workItemId: corrupt.item.id, runId: corrupt.run.id, repository: corrupt.registeredRepository, baseRef: "main", runDirectory: corrupt.runDirectory });
    git(corrupt.repositoryPath, ["worktree", "remove", corruptWorkspace.worktreePath]);
    const corruptIntent = join(dirname(corruptWorkspace.worktreePath), "git.abandon-checkpoint");
    writeFileSync(corruptIntent, "{}\n", { mode: 0o400 });
    chmodSync(corruptIntent, 0o400);
    await expect(corrupt.service.abandon({ runId: corrupt.run.id })).rejects.toThrow("match");
    expect(git(corrupt.repositoryPath, ["branch", "--list", corruptWorkspace.branchName])).not.toBe("");
  });

  it("rejects an initialized nested filter before abandonment can execute it", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    const marker = addMaliciousInitializedSubmodule(context.root, workspace.worktreePath, true);

    await expect(context.service.abandon({ runId: context.run.id })).rejects.toThrow("submodules");

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(workspace.worktreePath)).toBe(true);
    expect(git(context.repositoryPath, ["branch", "--list", workspace.branchName])).not.toBe("");
    expect(existsSync(join(context.runDirectory, "git.abandon-checkpoint"))).toBe(false);
  });

  it("abandons a workspace by run ID through the CLI and prints the settled record", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({
      workItemId: context.item.id,
      runId: context.run.id,
      repository: context.registeredRepository,
      baseRef: "main",
      runDirectory: context.runDirectory,
    });

    expect(() => execFileSync(process.execPath, [
      "--import", "tsx", "src/cli.ts", "workspace", "abandon", context.run.id, workspace.worktreePath,
    ], {
      cwd: process.cwd(),
      env: { ...process.env, AGENTOS_DATA_DIR: context.root },
      stdio: "pipe",
    })).toThrow();
    expect(existsSync(workspace.worktreePath)).toBe(true);

    const output = execFileSync(process.execPath, [
      "--import", "tsx", "src/cli.ts", "workspace", "abandon", context.run.id,
    ], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, AGENTOS_DATA_DIR: context.root },
    });

    expect(JSON.parse(output)).toMatchObject({ runId: context.run.id, status: "abandoned" });
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("abandoned");
    expect(existsSync(workspace.worktreePath)).toBe(false);
  });

  it("resumes abandonment after removal interrupts before branch deletion and settlement", async () => {
    const context = await fixture();
    const service = new CodingWorktree(context.repository, new ThrowAfterWorktreeRemove(), passthroughSandbox);
    const workspace = await service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });

    await expect(service.abandon({ runId: context.run.id })).rejects.toThrow("post-removal interruption");
    expect(existsSync(workspace.worktreePath)).toBe(false);
    expect(git(context.repositoryPath, ["branch", "--list", workspace.branchName])).not.toBe("");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("prepared");

    await service.abandon({ runId: context.run.id });
    expect(git(context.repositoryPath, ["branch", "--list", workspace.branchName])).toBe("");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)?.status).toBe("abandoned");
  });

  it("retires an applied worktree without changing its result provenance", async () => {
    const context = await fixture();
    const workspace = await context.service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "applied\n");
    const evidence = await context.service.finalize({ runId: context.run.id });
    context.repository.settleCodingWorkspace(context.run.id, { status: "applied" });

    await context.service.retireApplied({ runId: context.run.id });

    expect(existsSync(workspace.worktreePath)).toBe(false);
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toMatchObject({
      status: "applied",
      resultCommit: evidence.resultCommit,
    });

    const missing = await fixture();
    const missingWorkspace = await missing.service.prepare({ workItemId: missing.item.id, runId: missing.run.id, repository: missing.registeredRepository, baseRef: "main", runDirectory: missing.runDirectory });
    writeFileSync(join(missingWorkspace.worktreePath, "tracked.txt"), "missing\n");
    await missing.service.finalize({ runId: missing.run.id });
    missing.repository.settleCodingWorkspace(missing.run.id, { status: "applied" });
    git(missing.repositoryPath, ["worktree", "remove", missingWorkspace.worktreePath]);

    await expect(missing.service.retireApplied({ runId: missing.run.id })).rejects.toThrow("proof");
    expect(git(missing.repositoryPath, ["branch", "--list", missingWorkspace.branchName])).not.toBe("");
  });

  it("resumes applied-worktree retirement after removal interrupts before branch deletion", async () => {
    const context = await fixture();
    const service = new CodingWorktree(context.repository, new ThrowAfterWorktreeRemove(), passthroughSandbox);
    const workspace = await service.prepare({ workItemId: context.item.id, runId: context.run.id, repository: context.registeredRepository, baseRef: "main", runDirectory: context.runDirectory });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "applied\n");
    const evidence = await service.finalize({ runId: context.run.id });
    context.repository.settleCodingWorkspace(context.run.id, { status: "applied" });

    await expect(service.retireApplied({ runId: context.run.id })).rejects.toThrow("post-removal interruption");
    expect(existsSync(workspace.worktreePath)).toBe(false);
    expect(git(context.repositoryPath, ["branch", "--list", workspace.branchName])).not.toBe("");

    await service.retireApplied({ runId: context.run.id });
    expect(git(context.repositoryPath, ["branch", "--list", workspace.branchName])).toBe("");
    expect(context.repository.getCodingWorkspaceByRun(context.run.id)).toMatchObject({
      status: "applied",
      resultCommit: evidence.resultCommit,
    });
  });
});
