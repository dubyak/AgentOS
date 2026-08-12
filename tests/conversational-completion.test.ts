import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type { AgentAdapter, AgentResult } from "../src/runner/adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { Worker } from "../src/runner/worker.js";

class RecordingFakeAdapter extends FakeAdapter {
  readonly prompts: string[] = [];

  constructor(results: readonly AgentResult[]) {
    super(results);
  }

  override async start(
    request: Parameters<AgentAdapter["start"]>[0],
    signal: Parameters<AgentAdapter["start"]>[1],
  ): Promise<AgentResult> {
    this.prompts.push(request.prompt);
    return super.start(request, signal);
  }
}

describe("conversational completion acceptance", () => {
  it("continues one Research run from persisted clarification through approved output", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-conversational-completion-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database);
      const item = repository.ingest({
        source: "test",
        source_event_id: "research-conversational-completion",
        title: "Compare agent harnesses",
        workflow: "research",
        mode: "direct",
        payload: { instructions: "Compare this harness with other agent orchestration systems." },
        requested_engine: "fake",
        classification: "internal",
        project: "AgentOS",
      });
      repository.transition(item.id, "ready");
      const citedOutput = JSON.stringify({
        title: "AgentOS comparison",
        markdown: "AgentOS uses durable workflow checkpoints. [source:s1]",
        sources: [{ id: "s1", url: "https://example.com/agentos", title: "AgentOS evidence" }],
      });
      const adapter = new RecordingFakeAdapter([
        {
          status: "needs_input",
          questions: [{ id: "project", prompt: "Which harness do you mean?" }],
          reason: "The target project changes the research scope.",
          suggestedAssumptions: ["Assume AgentOS"],
        },
        {
          status: "completed",
          output: citedOutput,
          artifacts: [],
          exitCode: 0,
        },
      ]);

      expect(await new Worker(repository, { adapters: [adapter], runtimeDirectory }).tick())
        .toBe(true);

      const waitingRun = repository.listRuns(item.id)[0]!;
      const waitingToken = waitingRun.attemptToken;
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
      expect(repository.listRuns(item.id)).toEqual([
        expect.objectContaining({
          id: waitingRun.id,
          attemptNumber: 1,
          status: "running",
          leaseExpiresAt: undefined,
          processId: undefined,
          processGroupId: undefined,
          processStartedAt: undefined,
          processOwnershipToken: undefined,
        }),
      ]);
      expect(repository.listHumanGates(item.id)).toEqual([
        expect.objectContaining({
          runId: waitingRun.id,
          kind: "input",
          status: "pending",
          round: 1,
          limitSnapshot: 3,
          requestHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          request: {
            questions: [{ id: "project", prompt: "Which harness do you mean?" }],
            reason: "The target project changes the research scope.",
            suggestedAssumptions: ["Assume AgentOS"],
          },
        }),
      ]);
      expect(repository.listReviews(item.id)).toEqual([]);
      expect(repository.listArtifacts(item.id)).toEqual([]);

      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database);
      const pendingGate = repository.listHumanGates(item.id)[0]!;
      expect(() => repository.respondToInputGate(
        pendingGate.id,
        `sha256:${"0".repeat(64)}`,
        "AgentOS",
        "acceptance-user",
      )).toThrow("Input gate request hash mismatch");
      expect(repository.listHumanGates(item.id)[0]?.status).toBe("pending");
      repository.respondToInputGate(
        pendingGate.id,
        pendingGate.requestHash,
        "AgentOS",
        "acceptance-user",
      );
      expect(repository.getWorkItem(item.id)?.state).toBe("ready");

      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database);
      expect(await new Worker(repository, { adapters: [adapter], runtimeDirectory }).tick())
        .toBe(true);

      const completedRun = repository.listRuns(item.id)[0]!;
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listRuns(item.id)).toHaveLength(1);
      expect(completedRun).toMatchObject({
        id: waitingRun.id,
        attemptNumber: 1,
        status: "completed",
        output: citedOutput,
        leaseExpiresAt: undefined,
      });
      expect(completedRun.attemptToken).not.toBe(waitingToken);
      expect(repository.listRunStages(completedRun.id)).toEqual([
        expect.objectContaining({ stageKey: "prepare", kind: "deterministic", status: "passed" }),
        expect.objectContaining({ stageKey: "plan", kind: "agent", status: "skipped" }),
        expect.objectContaining({ stageKey: "synthesis", kind: "agent", status: "skipped" }),
        expect.objectContaining({ stageKey: "plan_review", kind: "human_gate", status: "skipped" }),
        expect.objectContaining({ stageKey: "execute", kind: "agent", status: "passed" }),
        expect.objectContaining({ stageKey: "review", kind: "human_gate", status: "waiting_for_human" }),
      ]);
      expect(adapter.prompts).toHaveLength(2);
      expect(adapter.prompts[1]).toContain(
        "Compare this harness with other agent orchestration systems.",
      );
      expect(adapter.prompts[1]).toContain("Selected project: AgentOS");
      expect(adapter.prompts[1]).toContain("Question project: Which harness do you mean?");
      expect(adapter.prompts[1]).toContain("Response: AgentOS");
      expect(adapter.prompts[1]).toContain("## Required result envelope");
      expect(adapter.prompts[1]).toContain(
        "Return exactly one JSON object and no surrounding prose.",
      );
      expect(adapter.prompts[1]?.match(/### Clarification/g)).toHaveLength(1);
      expect(Buffer.byteLength(adapter.prompts[1]!, "utf8")).toBeLessThanOrEqual(160_000);

      const reviews = repository.listReviews(item.id);
      const artifacts = repository.listArtifacts(item.id);
      expect(reviews).toEqual([
        expect.objectContaining({
          runId: completedRun.id,
          action: "agent.output",
          status: "pending",
          payload: expect.objectContaining({
            execution_invocation_id: expect.any(String),
            report_artifact_id: expect.any(String),
            report_artifact_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            sources_artifact_id: expect.any(String),
            sources_artifact_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        }),
      ]);
      expect(artifacts.map(({ kind }) => kind).sort()).toEqual(["research.report", "research.sources"]);
      const reportArtifact = artifacts.find(({ kind }) => kind === "research.report")!;
      expect(readFileSync(reportArtifact.path, "utf8")).toBe(
        "# AgentOS comparison\n\nAgentOS uses durable workflow checkpoints. [source:s1]\n",
      );
      for (const artifact of artifacts) expect(statSync(artifact.path).mode & 0o777).toBe(0o400);

      repository.approveReview(
        reviews[0]!.id,
        reviews[0]!.payloadHash,
        "acceptance-user",
      );
      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database);

      expect(repository.getWorkItem(item.id)?.state).toBe("completed");
      expect(repository.listRuns(item.id)).toEqual([
        expect.objectContaining({ id: waitingRun.id, attemptNumber: 1, status: "completed" }),
      ]);
      expect(repository.listHumanGates(item.id)).toEqual([
        expect.objectContaining({
          id: pendingGate.id,
          status: "responded",
          response: { response: "AgentOS" },
          resolvedBy: "acceptance-user",
        }),
      ]);
      expect(repository.listReviews(item.id)).toEqual([
        expect.objectContaining({ id: reviews[0]!.id, status: "approved" }),
      ]);
      expect(repository.listArtifacts(item.id)).toHaveLength(2);
      expect(repository.events(item.id).map(({ type }) => type)).toEqual([
        "work.ingested",
        "work.transitioned",
        "run.claimed",
        "stage.transitioned",
        "stage.transitioned",
        "stage.transitioned",
        "stage.transitioned",
        "gate.requested",
        "work.transitioned",
        "gate.responded",
        "work.transitioned",
        "run.continued",
        "stage.transitioned",
        "stage.transitioned",
        "stage.transitioned",
        "run.finished",
        "artifact.created",
        "artifact.created",
        "review.requested",
        "stage.transitioned",
        "review.approved",
        "work.transitioned",
      ]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });
});
