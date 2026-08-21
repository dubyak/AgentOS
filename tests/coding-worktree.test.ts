import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CodingWorktree } from "../src/git/coding-worktree.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function fixture(options: { testCommands?: string[][] } = {}) {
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

  const database = openDatabase(join(root, "agentos.sqlite"));
  cleanups.push(() => database.close());
  const repository = new AgentRepository(database);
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
    targetBranch: "main",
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
    service: new CodingWorktree(repository),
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

    const divergent = await fixture();
    git(divergent.repositoryPath, ["branch", "feature"]);
    writeFileSync(join(divergent.repositoryPath, "tracked.txt"), "target moved\n");
    git(divergent.repositoryPath, ["add", "tracked.txt"]);
    git(divergent.repositoryPath, ["commit", "-m", "move target"]);
    git(divergent.repositoryPath, ["checkout", "--quiet", "feature"]);
    const entry = { ...divergent.registeredRepository, allowedBaseBranches: ["feature"] };
    await expect(divergent.service.prepare({
      workItemId: divergent.item.id,
      runId: divergent.run.id,
      repository: entry,
      baseRef: "feature",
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
  });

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
  });
});
