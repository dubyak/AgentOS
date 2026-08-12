import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type { AgentAdapter, AgentResult } from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { parseAgentProfile } from "../src/runner/profile.js";
import { ProfileRegistry } from "../src/runner/profile-registry.js";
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

class RecordingProviderAdapter implements AgentAdapter {
  readonly prompts: string[] = [];
  private nextResult = 0;

  constructor(
    readonly id: AgentAdapter["id"],
    readonly name: AgentAdapter["name"],
    private readonly results: readonly AgentResult[],
  ) {}

  async availability() {
    return { status: "ready" as const };
  }

  async start(
    request: Parameters<AgentAdapter["start"]>[0],
  ): Promise<AgentResult> {
    this.prompts.push(request.prompt);
    const result = this.results[this.nextResult];
    if (!result) throw new Error(`No scripted result for ${this.id}`);
    this.nextResult += 1;
    return result;
  }
}

function planningResult(plan: string): AgentResult {
  return {
    status: "completed",
    output: JSON.stringify({ decision: "plan", plan }),
    artifacts: [],
    exitCode: 0,
  };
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

  it("recovers versioned Research clarification from its snapshot and complete interaction history", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-research-clarification-recovery-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "openai_planner",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning", "synthesis"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "anthropic_planner",
        version: "1.0.0",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "research_executor",
        version: "1.0.0",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["research", "public_web_read"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
    ]);
    const codex = new RecordingProviderAdapter("codex_cli", "codex", [
      planningResult("# OpenAI candidate"),
      planningResult("# Synthesized plan"),
    ]);
    const claude = new RecordingProviderAdapter("claude_code_cli", "claude", [
      planningResult("# Anthropic candidate"),
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      },
      {
        status: "needs_input",
        questions: [{ id: "period", prompt: "Which period?" }],
        reason: "The time period is required.",
        suggestedAssumptions: ["Use one year"],
      },
      {
        status: "completed",
        output: JSON.stringify({
          title: "Clarified Research",
          markdown: "Recovered both answers. [source:s1]",
          sources: [{ id: "s1", url: "https://example.com/evidence", title: "Evidence" }],
        }),
        artifacts: [],
        exitCode: 0,
      },
    ]);
    const adapters = new AdapterRegistry([codex, claude]);
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Clarify versioned Research",
        workflow: "research",
        classification: "internal",
        payload: {
          instructions: "Compare the supplied evidence.",
          project_files: [{ path: "notes.md", content: "original-snapshot-bytes" }],
          sources: [{
            url: "https://example.com/original",
            title: "Original source",
            excerpt: "original-source-excerpt",
          }],
        },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: adapters,
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
        heartbeatMs: 60_000,
        recoverProcess: async () => "not_running",
      });
      const reopen = (): void => {
        database.close();
        database = openDatabase(databasePath);
        repository = new AgentRepository(database, { profileRegistry: profiles });
      };

      expect(await worker().tick()).toBe(true);
      const planReview = repository.listReviews(item.id)[0]!;
      repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
      reopen();
      expect(await worker().tick()).toBe(true);
      const firstGate = repository.listHumanGates(item.id)[0]!;
      repository.respondToInputGate(
        firstGate.id,
        firstGate.requestHash,
        "all projects",
        "acceptance-user",
      );
      database.prepare("UPDATE work_items SET payload_json = ? WHERE id = ?").run(JSON.stringify({
        instructions: "Compare the supplied evidence.",
        project_files: [{ path: "notes.md", content: "changed-intake-bytes" }],
        sources: [{
          url: "https://example.com/changed",
          title: "Changed source",
          excerpt: "changed-source-excerpt",
        }],
      }), item.id);
      reopen();

      const originalPause = repository.pauseRunForInput.bind(repository);
      let crashed = false;
      repository.pauseRunForInput = (...arguments_) => {
        const inputGates = repository.listHumanGates(item.id);
        if (!crashed && inputGates.length === 1) {
          crashed = true;
          database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
            .run("2000-01-01T00:00:00.000Z", arguments_[0]);
        }
        return originalPause(...arguments_);
      };
      expect(await worker().tick()).toBe(true);
      expect(crashed).toBe(true);
      expect(repository.listHumanGates(item.id)).toHaveLength(1);
      expect(claude.prompts).toHaveLength(3);
      reopen();

      expect(await worker().tick()).toBe(true);
      expect(claude.prompts).toHaveLength(3);
      const secondGate = repository.listHumanGates(item.id)[1]!;
      repository.respondToInputGate(
        secondGate.id,
        secondGate.requestHash,
        "the last year",
        "acceptance-user",
      );
      reopen();
      expect(await worker().tick()).toBe(true);

      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listRuns(item.id)).toHaveLength(1);
      expect(repository.listHumanGates(item.id).map(({ round, status }) => ({ round, status })))
        .toEqual([
          { round: 1, status: "responded" },
          { round: 2, status: "responded" },
        ]);
      expect(claude.prompts).toHaveLength(4);
      expect(claude.prompts[3]).toContain("Question scope: Which scope?");
      expect(claude.prompts[3]).toContain("Response: all projects");
      expect(claude.prompts[3]).toContain("Question period: Which period?");
      expect(claude.prompts[3]).toContain("Response: the last year");
      for (const prompt of claude.prompts.slice(1)) {
        expect(prompt.match(/original-snapshot-bytes/g)).toHaveLength(1);
        expect(prompt.match(/original-source-excerpt/g)).toHaveLength(1);
        expect(prompt).not.toContain("changed-intake-bytes");
        expect(prompt).not.toContain("changed-source-excerpt");
      }
      expect(repository.listAgentInvocations(item.id).filter(({ role }) => role === "executor")
        .map(({ sequence, resultStatus }) => ({ sequence, resultStatus }))).toEqual([
          { sequence: 1, resultStatus: "needs_input" },
          { sequence: 2, resultStatus: "needs_input" },
          { sequence: 3, resultStatus: "completed" },
        ]);
      expect(repository.listArtifacts(item.id).filter(({ kind }) => kind.startsWith("research.")))
        .toHaveLength(2);
      expect(repository.listReviews(item.id).filter(({ action }) => action === "agent.output"))
        .toHaveLength(1);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });
});
