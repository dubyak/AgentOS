import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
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

function enqueue(repository: AgentRepository, sourceEventId: string) {
  const item = repository.ingest({
    source: "test",
    source_event_id: sourceEventId,
    title: "Research durable workflows",
    workflow: "research",
    mode: "direct",
    yolo: false,
    requested_engine: "fake",
    classification: "internal",
    payload: {
      instructions: "Compare the evidence.",
      sources: [{ url: "https://example.com/seed", title: "Seed" }],
    },
  });
  return repository.transition(item.id, "ready");
}

describe("Research cited result persistence", () => {
  it("binds a finished execution to two immutable hashed artifacts and one output review", async () => {
    const { directory, repository } = fixture();
    const item = enqueue(repository, "research-cited-success");
    const output = JSON.stringify({
      title: "Durable workflows",
      markdown: "Atomic checkpoints preserve progress. [source:s1]",
      sources: [{ id: "s1", url: "https://example.com/checkpoints", title: "Checkpoints" }],
    });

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
