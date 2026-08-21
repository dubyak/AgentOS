import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CodingWorktree } from "../src/git/coding-worktree.js";
import { GitCommandRunner, type GitCommandOptions } from "../src/git/command.js";
import { GitApplyAction } from "../src/git/git-apply.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";
import type { AgentAdapter, AgentRequest, AgentResult } from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";
import type { ProcessRequest, ProcessResult } from "../src/runner/process.js";
import { Worker } from "../src/runner/worker.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

class RecordingGitRunner extends GitCommandRunner {
  readonly commands: string[][] = [];

  override async run(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    this.commands.push([...args]);
    return super.run(cwd, args, options);
  }

  override async runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}) {
    this.commands.push([...args]);
    return super.runBuffer(cwd, args, options);
  }
}

function runRegisteredTest(request: ProcessRequest): Promise<ProcessResult> {
  expect(request.command).toBe("cursor-agent");
  expect(request.args.slice(0, 5)).toEqual([
    "sandbox", "run", "--sandbox", "--allow-paths", expect.any(String),
  ]);
  expect(request.args).not.toContain("--network");
  const command = request.args[5]!;
  const result = spawnSync(command, request.args.slice(6), {
    cwd: request.cwd,
    env: request.env,
    input: request.stdin,
    encoding: "utf8",
  });
  return Promise.resolve({
    status: result.status === 0 ? "completed" : "failed",
    output: result.stdout,
    error: result.stderr,
    exitCode: result.status ?? undefined,
    truncated: false,
    lines: [],
  });
}

describe("Cursor local subscription acceptance", () => {
  it.each([
    "planning", "synthesis", "coding", "execution", "research", "public_web_read",
    "slack_draft", "meeting_followup", "presentation", "strategy",
    "article_writing", "obsidian_manifest",
  ])("selects cursor_local for %s", (capability) => {
    expect(defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: [capability],
      classification: "internal",
      requestedEngine: "cursor",
    }, { cursor_local: { status: "ready" } }).profile.id).toBe("cursor_local");
  });

  it("runs Strategy in a disposable Cursor workspace without write escalation", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-cursor-general-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const database = openDatabase(join(root, "agentos.sqlite"));
    cleanups.push(() => database.close());
    const repository = new AgentRepository(database);
    const requests: AgentRequest[] = [];
    const adapter: AgentAdapter = {
      id: "cursor_agent_cli",
      name: "cursor",
      availability: async () => ({ status: "ready" }),
      start: async (request): Promise<AgentResult> => {
        requests.push(request);
        expect(readdirSync(request.cwd)).toEqual(["agentos-context.json"]);
        writeFileSync(join(request.cwd, "cursor-note.md"), "Local draft only.\n");
        return {
          status: "completed",
          output: JSON.stringify({
            recommendation: "Use the smallest reversible launch.",
            options: [{ name: "Phased launch", tradeoffs: ["Takes one extra review."] }],
            assumptions: ["The pilot can remain local."],
            next_steps: ["Review the pilot result."],
          }),
          artifacts: [],
          exitCode: 0,
          providerMetadata: { cliVersion: "Cursor Agent fixture 1.0", model: "fixture-model" },
        };
      },
    };
    const item = repository.ingest({
      source: "acceptance",
      source_event_id: "cursor-general-lane",
      title: "Draft a local strategy",
      workflow: "strategy",
      mode: "direct",
      classification: "internal",
      requested_engine: "cursor",
      payload: {
        instructions: "Recommend a reversible local pilot.",
        work_item: "Choose a launch approach.",
        objectives: ["Learn quickly."],
        constraints: ["Do not publish externally."],
        evidence: ["The harness is not yet in use."],
      },
    });
    repository.transition(item.id, "ready");

    expect(await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([adapter]),
      profileRegistry: defaultProfileRegistry,
      profiles: defaultProfileRegistry.profiles,
      runtimeDirectory: root,
    }).tick()).toBe(true);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.cwd).not.toBe(root);
    expect(requests[0]!.cwd).toContain(join(root, "runs"));
    expect(requests[0]!.allowWorkspaceWrites).toBeUndefined();
    const run = repository.listRuns(item.id)[0]!;
    const invocation = repository.listAgentInvocations(item.id)[0]!;
    expect(invocation.result).toMatchObject({
      status: "completed",
      providerMetadata: { cliVersion: "Cursor Agent fixture 1.0", model: "fixture-model" },
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listArtifacts(item.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "agent.invocation_package", runId: run.id }),
      expect.objectContaining({ kind: "agent.workspace_file", metadata: expect.objectContaining({ relative_path: "cursor-note.md" }) }),
      expect.objectContaining({ kind: "strategy.memo", runId: run.id }),
    ]));
    expect(repository.listReviews(item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
  });

  it("keeps Cursor coding in worktrees and applies only an approved AgentOS commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-cursor-coding-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const primaryPath = join(root, "repository");
    const runtimeDirectory = join(root, "runtime");
    mkdirSync(primaryPath);
    mkdirSync(runtimeDirectory);
    git(primaryPath, ["init", "-b", "main"]);
    git(primaryPath, ["config", "user.name", "AgentOS Acceptance"]);
    git(primaryPath, ["config", "user.email", "agentos@example.test"]);
    writeFileSync(join(primaryPath, "tracked.txt"), "base\n");
    git(primaryPath, ["add", "tracked.txt"]);
    git(primaryPath, ["commit", "-m", "initial"]);
    expect(git(primaryPath, ["remote"])).toBe("");

    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    cleanups.push(() => database.close());
    const repository = new AgentRepository(database);
    const registered = await new RepositoryInspector().inspectRegistration({
      id: "acceptance-repository",
      canonicalPath: primaryPath,
      allowedBaseBranches: ["main"],
      targetBranch: "main",
      testCommands: [[
        process.execPath,
        "-e",
        "const fs=require('fs');if(!fs.readFileSync('tracked.txt','utf8').startsWith('cursor-'))process.exit(2)",
      ]],
    });
    repository.registerRepository(registered);
    const gitRunner = new RecordingGitRunner();
    const codingWorktree = new CodingWorktree(repository, gitRunner, runRegisteredTest);
    const requests: AgentRequest[] = [];
    let execution = 0;
    const adapter: AgentAdapter = {
      id: "cursor_agent_cli",
      name: "cursor",
      availability: async () => ({ status: "ready" }),
      start: async (request) => {
        requests.push(request);
        execution += 1;
        writeFileSync(join(request.cwd, "tracked.txt"), `cursor-${execution}\n`);
        return {
          status: "completed",
          artifacts: [],
          output: JSON.stringify({
            summary: "Changed the fixture.",
            changes: [{ path: "tracked.txt", purpose: "Exercise reviewed application." }],
            verification: ["registered test passed"],
          }),
          exitCode: 0,
        };
      },
    };
    const runCodingItem = async (sourceEventId: string) => {
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: sourceEventId,
        title: "Change the temporary repository",
        workflow: "coding",
        mode: "direct",
        classification: "internal",
        requested_engine: "cursor",
        payload: {
          instructions: "Change tracked.txt and stop.",
          repository_id: registered.id,
          base_ref: "main",
          repository: "temporary local repository",
          relevant_specs: [],
        },
      });
      repository.transition(item.id, "ready");
      const worker = new Worker(repository, {
        adapterRegistry: new AdapterRegistry([adapter]),
        profileRegistry: defaultProfileRegistry,
        profiles: defaultProfileRegistry.profiles,
        runtimeDirectory,
        codingWorktree,
      });
      expect(await worker.tick()).toBe(true);
      if (repository.listReviews(item.id).length === 0) expect(await worker.tick()).toBe(true);
      return { item, run: repository.listRuns(item.id)[0]!, review: repository.listReviews(item.id)[0]! };
    };

    const approved = await runCodingItem("cursor-coding-approved");
    const approvedPayload = approved.review.payload as {
      base_commit: string;
      result_commit: string;
      worktree_path: string;
    };
    expect(requests[0]).toMatchObject({ cwd: approvedPayload.worktree_path, allowWorkspaceWrites: true });
    expect(requests[0]!.cwd).not.toBe(primaryPath);
    expect(readFileSync(join(primaryPath, "tracked.txt"), "utf8")).toBe("base\n");
    expect(readFileSync(join(approvedPayload.worktree_path, "tracked.txt"), "utf8")).toBe("cursor-1\n");
    expect(git(primaryPath, ["rev-list", "--count", `${approvedPayload.base_commit}..${approvedPayload.result_commit}`])).toBe("1");
    expect(git(primaryPath, ["show", "-s", "--format=%s", approvedPayload.result_commit]))
      .toBe(`AgentOS result for ${approved.item.id}`);
    expect(repository.reviewPayloadHash(approved.review.payload)).toBe(approved.review.payloadHash);
    const tests = JSON.parse(readFileSync(join(runtimeDirectory, "runs", approved.run.id, "git.tests"), "utf8"));
    expect(tests.commands).toEqual([expect.objectContaining({ exitCode: 0 })]);

    await new GitApplyAction(repository, codingWorktree, gitRunner).approve(
      approved.review.id,
      approved.review.payloadHash,
      "acceptance-reviewer",
    );
    expect(git(primaryPath, ["rev-parse", "HEAD"])).toBe(approvedPayload.result_commit);
    expect(readFileSync(join(primaryPath, "tracked.txt"), "utf8")).toBe("cursor-1\n");

    const rejected = await runCodingItem("cursor-coding-rejected");
    const rejectedPayload = rejected.review.payload as { base_commit: string; worktree_path: string };
    repository.rejectReview(rejected.review.id, rejected.review.payloadHash, "acceptance-reviewer");
    expect(git(primaryPath, ["rev-parse", "HEAD"])).toBe(rejectedPayload.base_commit);
    expect(existsSync(rejectedPayload.worktree_path)).toBe(true);
    expect(repository.getCodingWorkspaceByRun(rejected.run.id)?.status).toBe("review_pending");
    expect(git(primaryPath, ["remote"])).toBe("");
    const gitArguments = gitRunner.commands.flatMap((args) => args);
    for (const networkMutation of ["push", "pull", "fetch"]) {
      expect(gitArguments).not.toContain(networkMutation);
    }
  }, 30_000);
});
