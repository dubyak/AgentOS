import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository, RunAttemptNotActiveError } from "../src/db/repository.js";
import type { AgentAdapter, AgentResult } from "../src/runner/adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { Worker } from "../src/runner/worker.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture(sensitiveValues: readonly string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-research-result-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  const repository = new AgentRepository(database, { sensitiveValues });
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { database, directory, repository };
}

function enqueue(repository: AgentRepository, sourceEventId: string, yolo = false) {
  const item = repository.ingest({
    source: "test",
    source_event_id: sourceEventId,
    title: "Research durable workflows",
    workflow: "research",
    mode: "direct",
    yolo,
    requested_engine: "fake",
    classification: "internal",
    payload: {
      instructions: "Compare the evidence.",
      sources: [{ url: "https://example.com/seed", title: "Seed" }],
    },
  });
  return repository.transition(item.id, "ready");
}

function citedOutput(): string {
  return JSON.stringify({
    title: "Durable workflows",
    markdown: "Atomic checkpoints preserve progress. [source:s1]",
    sources: [{ id: "s1", url: "https://example.com/checkpoints", title: "Checkpoints" }],
  });
}

class CountingResearchAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly name = "fake";
  calls = 0;

  constructor(
    private readonly result: AgentResult,
    private readonly beforeReturn?: () => void,
  ) {}

  async availability() {
    return { status: "ready" as const };
  }

  async start(): Promise<AgentResult> {
    this.calls += 1;
    this.beforeReturn?.();
    return this.result;
  }
}

describe("Research cited result persistence", () => {
  it("binds a finished execution to two immutable hashed artifacts and one output review", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-cited-success");
    const output = citedOutput();

    await new Worker(repository, {
      adapters: [new FakeAdapter([{ status: "completed", output, artifacts: [], exitCode: 0 }])],
      runtimeDirectory: directory,
    }).tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    const invocation = repository.listAgentInvocations(item.id)[0]!;
    expect(invocation).toMatchObject({ stageKey: "execute", role: "executor", resultStatus: "completed" });
    const artifacts = repository.listArtifacts(item.id);
    expect(artifacts).toHaveLength(2);
    const report = artifacts.find(({ kind }) => kind === "research.report")!;
    const sources = artifacts.find(({ kind }) => kind === "research.sources")!;
    expect(report.path).toBe(join(directory, "runs", invocation.runId, "research-report.md"));
    expect(sources.path).toBe(join(directory, "runs", invocation.runId, "research-sources.json"));
    expect(readFileSync(report.path, "utf8")).toBe(
      "# Durable workflows\n\nAtomic checkpoints preserve progress. [source:s1]\n",
    );
    expect(readFileSync(sources.path, "utf8")).toBe(`{
  "sources": [
    {
      "id": "s1",
      "url": "https://example.com/checkpoints",
      "title": "Checkpoints"
    }
  ]
}\n`);
    for (const artifact of [report, sources]) {
      const content = readFileSync(artifact.path);
      expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
      expect(artifact.metadata).toMatchObject({
        bytes: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
        execution_invocation_id: invocation.id,
      });
    }
    const review = repository.listReviews(item.id)[0]!;
    expect(repository.listReviews(item.id)).toHaveLength(1);
    expect(review).toMatchObject({ action: "agent.output", runId: invocation.runId, status: "pending" });
    expect(review.payload).toEqual({
      execution_invocation_id: invocation.id,
      report_artifact_id: report.id,
      report_artifact_sha256: (report.metadata as { sha256: string }).sha256,
      sources_artifact_id: sources.id,
      sources_artifact_sha256: (sources.metadata as { sha256: string }).sha256,
    });

    repository.approveReview(review.id, review.payloadHash, "reviewer");
    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
  });

  it("validates and persists both Research artifacts under YOLO without creating an output review", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-cited-yolo", true);
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output: citedOutput(),
      artifacts: [],
      exitCode: 0,
    });

    await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
    expect(adapter.calls).toBe(1);
    expect(repository.listReviews(item.id)).toEqual([]);
    const artifacts = repository.listArtifacts(item.id);
    expect(artifacts.map(({ kind }) => kind).sort()).toEqual(["research.report", "research.sources"]);
    for (const artifact of artifacts) {
      expect(repository.verifyResearchArtifact(artifact.id)).toEqual(artifact);
      expect(artifact.metadata).toMatchObject({
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        execution_invocation_id: repository.listAgentInvocations(item.id)[0]!.id,
      });
    }
  });

  it("fsyncs the receiving directory after publishing each Research result link", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-result-directory-fsync");
    let directorySyncs = 0;
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output: citedOutput(),
      artifacts: [],
      exitCode: 0,
    }, () => { directorySyncs = 0; });
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = (descriptor) => {
      if (fs.fstatSync(descriptor).isDirectory()) directorySyncs += 1;
      return originalFsync(descriptor);
    };
    syncBuiltinESMExports();
    try {
      await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick();
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
    }

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(directorySyncs).toBe(2);
  });

  it("fsyncs newly created run-directory ancestry before provider launch", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-run-directory-fsync");
    let directorySyncs = 0;
    let directorySyncsAtLaunch = 0;
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output: citedOutput(),
      artifacts: [],
      exitCode: 0,
    }, () => { directorySyncsAtLaunch = directorySyncs; });
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = (descriptor) => {
      if (fs.fstatSync(descriptor).isDirectory()) directorySyncs += 1;
      return originalFsync(descriptor);
    };
    syncBuiltinESMExports();
    try {
      await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick();
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
    }

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(directorySyncsAtLaunch).toBeGreaterThanOrEqual(3);
  });

  it("fsyncs a verified existing result before recovery reaches the SQLite checkpoint", async () => {
    const { database, directory, repository } = fixture();
    const item = enqueue(repository, "research-existing-result-directory-fsync");
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output: citedOutput(),
      artifacts: [],
      exitCode: 0,
    });
    const originalFsync = fs.fsyncSync;
    let crashed = false;
    fs.fsyncSync = (descriptor) => {
      const run = repository.listRuns(item.id)[0];
      if (run !== undefined && fs.fstatSync(descriptor).isDirectory()) {
        const runDirectory = join(directory, "runs", run.id);
        if (
          !crashed
          && existsSync(join(runDirectory, "research-report.md"))
          && !existsSync(join(runDirectory, "research-sources.json"))
        ) {
          crashed = true;
          database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
            .run("2000-01-01T00:00:00.000Z", run.id);
          throw new RunAttemptNotActiveError();
        }
      }
      return originalFsync(descriptor);
    };
    syncBuiltinESMExports();
    try {
      expect(await new Worker(repository, {
        adapters: [adapter],
        runtimeDirectory: directory,
        heartbeatMs: 60_000,
      }).tick()).toBe(true);
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
    }

    const run = repository.listRuns(item.id)[0]!;
    const runDirectory = join(directory, "runs", run.id);
    expect(crashed).toBe(true);
    expect(existsSync(join(runDirectory, "research-report.md"))).toBe(true);
    expect(existsSync(join(runDirectory, "research-sources.json"))).toBe(false);
    expect(repository.listArtifacts(item.id)).toEqual([]);

    const events: string[] = [];
    const originalFinish = repository.finishResearchRun.bind(repository);
    repository.finishResearchRun = (...args) => {
      events.push("sqlite_checkpoint");
      return originalFinish(...args);
    };
    fs.fsyncSync = (descriptor) => {
      if (fs.fstatSync(descriptor).isDirectory()) {
        const reportExists = existsSync(join(runDirectory, "research-report.md"));
        const sourcesExist = existsSync(join(runDirectory, "research-sources.json"));
        if (reportExists && !sourcesExist) events.push("verified_report_directory");
        if (reportExists && sourcesExist) events.push("published_sources_directory");
      }
      return originalFsync(descriptor);
    };
    syncBuiltinESMExports();
    try {
      expect(await new Worker(repository, {
        adapters: [adapter],
        runtimeDirectory: directory,
        heartbeatMs: 60_000,
        recoverProcess: async () => "not_running",
      }).tick()).toBe(true);
    } finally {
      fs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
      repository.finishResearchRun = originalFinish;
    }

    expect(events).toContain("verified_report_directory");
    expect(events).toContain("published_sources_directory");
    expect(events.indexOf("verified_report_directory"))
      .toBeLessThan(events.indexOf("published_sources_directory"));
    expect(events.indexOf("published_sources_directory"))
      .toBeLessThan(events.indexOf("sqlite_checkpoint"));
    expect(adapter.calls).toBe(1);
    expect(repository.listArtifacts(item.id)).toHaveLength(2);
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it.each([
    "after_first_publication",
    "after_both_publications",
    "before_sqlite_checkpoint",
    "after_sqlite_checkpoint",
  ] as const)("recovers a finished execution crash %s without duplication", async (crashPoint) => {
    const { database, directory, repository } = fixture();
    const item = enqueue(repository, `research-crash-${crashPoint}`);
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output: citedOutput(),
      artifacts: [],
      exitCode: 0,
    });
    const originalAssert = repository.assertRunAttemptActive.bind(repository);
    const originalFinish = repository.finishResearchRun.bind(repository);
    let crashed = false;
    let bothPublishedAssertions = 0;
    repository.assertRunAttemptActive = (...args) => {
      const run = originalAssert(...args);
      const runDirectory = join(directory, "runs", run.id);
      const reportExists = existsSync(join(runDirectory, "research-report.md"));
      const sourcesExists = existsSync(join(runDirectory, "research-sources.json"));
      let inject = false;
      if (!crashed && reportExists && !sourcesExists && crashPoint === "after_first_publication") {
        inject = true;
      }
      if (!crashed && reportExists && sourcesExists) {
        bothPublishedAssertions += 1;
        inject = crashPoint === "after_both_publications" && bothPublishedAssertions === 1
          || crashPoint === "before_sqlite_checkpoint" && bothPublishedAssertions === 2;
      }
      if (inject) {
        crashed = true;
        database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
          .run("2000-01-01T00:00:00.000Z", run.id);
        throw new RunAttemptNotActiveError();
      }
      return run;
    };
    if (crashPoint === "after_sqlite_checkpoint") {
      repository.finishResearchRun = (...args) => {
        const completed = originalFinish(...args);
        if (!crashed) {
          crashed = true;
          throw new RunAttemptNotActiveError();
        }
        return completed;
      };
    }

    expect(await new Worker(repository, {
      adapters: [adapter],
      runtimeDirectory: directory,
      heartbeatMs: 60_000,
    }).tick()).toBe(true);
    expect(crashed).toBe(true);
    expect(adapter.calls).toBe(1);
    const run = repository.listRuns(item.id)[0]!;
    const runDirectory = join(directory, "runs", run.id);
    if (crashPoint === "after_first_publication") {
      expect(existsSync(join(runDirectory, "research-report.md"))).toBe(true);
      expect(existsSync(join(runDirectory, "research-sources.json"))).toBe(false);
    } else {
      expect(existsSync(join(runDirectory, "research-report.md"))).toBe(true);
      expect(existsSync(join(runDirectory, "research-sources.json"))).toBe(true);
    }
    expect(repository.listArtifacts(item.id)).toHaveLength(
      crashPoint === "after_sqlite_checkpoint" ? 2 : 0,
    );
    expect(repository.listReviews(item.id)).toHaveLength(
      crashPoint === "after_sqlite_checkpoint" ? 1 : 0,
    );

    repository.assertRunAttemptActive = originalAssert;
    repository.finishResearchRun = originalFinish;
    const restarted = new Worker(repository, {
      adapters: [adapter],
      runtimeDirectory: directory,
      heartbeatMs: 60_000,
      recoverProcess: async () => "not_running",
    });
    expect(await restarted.tick()).toBe(crashPoint !== "after_sqlite_checkpoint");
    expect(adapter.calls).toBe(1);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listArtifacts(item.id)).toHaveLength(2);
    expect(repository.listReviews(item.id)).toHaveLength(1);
    expect(repository.listAgentInvocations(item.id)).toHaveLength(1);
    for (const artifact of repository.listArtifacts(item.id)) {
      expect(repository.verifyResearchArtifact(artifact.id)).toEqual(artifact);
    }
  });

  it("keeps only a pending protected-action review after Research YOLO materialization", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-yolo-protected-review", true);
    const protectedPayload = { repository: "AgentOS", branch: "main", commit: "abc123" };
    const protectedReview = repository.createReview(item.id, {
      action: "github.push",
      payload: protectedPayload,
      payloadHash: repository.reviewPayloadHash(protectedPayload),
    });
    const output = citedOutput();
    const adapter = new CountingResearchAdapter({
      status: "completed",
      output,
      artifacts: [],
      exitCode: 0,
    });

    await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick();

    const run = repository.listRuns(item.id)[0]!;
    const invocation = repository.listAgentInvocations(item.id)[0]!;
    const artifacts = repository.listArtifacts(item.id);
    const report = artifacts.find(({ kind }) => kind === "research.report")!;
    const sources = artifacts.find(({ kind }) => kind === "research.sources")!;
    const reportContent = readFileSync(report.path);
    const sourcesContent = readFileSync(sources.path);
    expect(repository.finishResearchRun(run.id, run.attemptToken, {
      executionInvocationId: invocation.id,
      output,
      exitCode: 0,
      report: {
        path: report.path,
        bytes: reportContent.byteLength,
        sha256: createHash("sha256").update(reportContent).digest("hex"),
      },
      sources: {
        path: sources.path,
        bytes: sourcesContent.byteLength,
        sha256: createHash("sha256").update(sourcesContent).digest("hex"),
      },
    }).state).toBe("needs_review");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(item.id)).toEqual([protectedReview]);
    expect(repository.getReview(protectedReview.id)?.status).toBe("pending");
    expect(repository.listArtifacts(item.id).map(({ kind }) => kind).sort()).toEqual([
      "research.report",
      "research.sources",
    ]);
    expect(adapter.calls).toBe(1);
  });

  it.each(["reject", "cancel"] as const)(
    "%s preserves cited artifacts and does not turn output feedback into plan revision",
    async (decision) => {
      const { directory, repository } = fixture();
      const item = enqueue(repository, `research-output-${decision}`);
      const adapter = new CountingResearchAdapter({
        status: "completed",
        output: citedOutput(),
        artifacts: [],
        exitCode: 0,
      });
      const worker = new Worker(repository, { adapters: [adapter], runtimeDirectory: directory });
      await worker.tick();
      const review = repository.listReviews(item.id)[0]!;
      const artifacts = repository.listArtifacts(item.id);

      expect(() => repository.requestPlanRevision(
        review.id,
        review.payloadHash,
        "Revise the conclusion.",
        "reviewer",
      )).toThrow("Review is not a plan review");
      if (decision === "reject") {
        repository.rejectReview(
          review.id,
          review.payloadHash,
          "reviewer",
          "The evidence does not support the conclusion.",
        );
        expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
        expect(repository.getReview(review.id)).toMatchObject({
          status: "rejected",
          decisionNote: "The evidence does not support the conclusion.",
        });
      } else {
        expect(await worker.cancel(item.id)).toBe(true);
        expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
        expect(repository.getReview(review.id)).toMatchObject({
          status: "rejected",
          decisionNote: "Cancellation requested",
        });
      }

      expect(repository.listArtifacts(item.id)).toEqual(artifacts);
      expect(repository.listReviews(item.id)).toHaveLength(1);
      expect(adapter.calls).toBe(1);
      expect(await worker.tick()).toBe(false);
    },
  );

  it.each(["missing", "corrupt"] as const)(
    "fails safely after restart when a checkpointed Research artifact is %s",
    async (damage) => {
      const { directory, repository } = fixture();
      const item = enqueue(repository, `research-checkpoint-${damage}`);
      const adapter = new CountingResearchAdapter({
        status: "completed",
        output: citedOutput(),
        artifacts: [],
        exitCode: 0,
      });
      await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick();
      const report = repository.listArtifacts(item.id)
        .find(({ kind }) => kind === "research.report")!;
      if (damage === "missing") {
        unlinkSync(report.path);
      } else {
        chmodSync(report.path, 0o600);
        writeFileSync(report.path, "# Corrupt\n", "utf8");
        chmodSync(report.path, 0o400);
      }

      expect(await new Worker(repository, { adapters: [adapter], runtimeDirectory: directory }).tick())
        .toBe(false);
      expect(adapter.calls).toBe(1);
      expect(() => repository.verifyResearchArtifact(report.id)).toThrow("Research artifact");
      const review = repository.listReviews(item.id)[0]!;
      expect(() => repository.approveReview(review.id, review.payloadHash, "reviewer"))
        .toThrow("Research artifact");
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listArtifacts(item.id)).toHaveLength(2);
      expect(repository.listReviews(item.id)).toHaveLength(1);
    },
  );

  it("fails malformed completed output visibly without review or result artifacts", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-cited-malformed");

    await new Worker(repository, {
      adapters: [new FakeAdapter([{
        status: "completed",
        output: JSON.stringify({ title: "No sources", markdown: "Uncited", sources: [] }),
        artifacts: [],
      }])],
      runtimeDirectory: directory,
    }).tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
    expect(repository.listRuns(item.id)[0]?.errorSummary).toContain("Research result protocol error");
    expect(repository.listReviews(item.id)).toEqual([]);
    expect(repository.listArtifacts(item.id).filter(({ kind }) => kind.startsWith("research."))).toEqual([]);
  });

  it("rejects redacted credential-bearing results and never stores the credential", async () => {
    const { database, directory, repository } = fixture(["installation-secret"]);
    const item = enqueue(repository, "research-cited-sensitive");
    const output = JSON.stringify({
      title: "Credential leak",
      markdown: "The token is installation-secret. [source:s1]",
      sources: [{ id: "s1", url: "https://example.com", title: "Source" }],
    });

    await new Worker(repository, {
      adapters: [new FakeAdapter([{ status: "completed", output, artifacts: [] }])],
      runtimeDirectory: directory,
    }).tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
    expect(repository.listReviews(item.id)).toEqual([]);
    expect(repository.listArtifacts(item.id)).toEqual([]);
    expect(JSON.stringify({
      runs: database.prepare("SELECT * FROM runs").all(),
      invocations: database.prepare("SELECT * FROM agent_invocations").all(),
      reviews: database.prepare("SELECT * FROM reviews").all(),
      artifacts: database.prepare("SELECT * FROM artifacts").all(),
      events: database.prepare("SELECT * FROM events").all(),
    })).not.toContain("installation-secret");
  });
});
