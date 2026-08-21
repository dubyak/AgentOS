import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import {
  AgentRepository,
  RunAttemptNotActiveError,
  type AgentInvocationRecord,
} from "../src/db/repository.js";
import { startAgentOS, type RunningAgentOS } from "../src/main.js";
import type { AgentAdapter, AgentRequest, AgentResult } from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { ClaudeAdapter } from "../src/runner/claude-adapter.js";
import { CodexAdapter } from "../src/runner/codex-adapter.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { OpenRouterFixtureAdapter } from "../src/runner/openrouter-fixture-adapter.js";
import { prepareResearchContext } from "../src/research/context-pack.js";
import { executePlanningStages } from "../src/runner/planning-executor.js";
import { AGENT_PROFILES, parseAgentProfile, profileHash } from "../src/runner/profile.js";
import {
  defaultProfileRegistry,
  ProfileRegistry,
  ProfileSelectionError,
} from "../src/runner/profile-registry.js";
import { Worker } from "../src/runner/worker.js";
import {
  GENERAL_WORKFLOW_V2,
  GENERAL_WORKFLOW_V3,
  RESEARCH_WORKFLOW_V1,
} from "../src/workflows/definition.js";

const processFixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");

function completed(output: string): AgentResult {
  return { status: "completed", output, artifacts: [], exitCode: 0 };
}

function citedResearchResult(markdown: string): AgentResult {
  return completed(JSON.stringify({
    title: "Research result",
    markdown: `${markdown} [source:s1]`,
    sources: [{ id: "s1", url: "https://example.com/evidence", title: "Evidence" }],
  }));
}

function serializedCompleted(output: string): string {
  return JSON.stringify({ status: "completed", output, artifacts: [], exitCode: 0 });
}

function provenance(invocation: AgentInvocationRecord) {
  return {
    role: invocation.role,
    profileId: invocation.profileId,
    profileVersion: invocation.profileVersion,
    profileHash: invocation.profileHash,
    adapter: invocation.adapter,
    providerFamily: invocation.providerFamily,
    modelId: invocation.modelId,
    executionLocation: invocation.executionLocation,
  };
}

function persistedRows(database: ReturnType<typeof openDatabase>): string {
  return JSON.stringify({
    workItems: database.prepare("SELECT * FROM work_items").all(),
    runs: database.prepare("SELECT * FROM runs").all(),
    stages: database.prepare("SELECT * FROM run_stages").all(),
    invocations: database.prepare("SELECT * FROM agent_invocations").all(),
    gates: database.prepare("SELECT * FROM human_gates").all(),
    reviews: database.prepare("SELECT * FROM reviews").all(),
    artifacts: database.prepare("SELECT * FROM artifacts").all(),
    events: database.prepare("SELECT * FROM events").all(),
  });
}

class CountingAdapter implements AgentAdapter {
  readonly id: AgentAdapter["id"];
  readonly name: AgentAdapter["name"];
  starts = 0;

  constructor(private readonly delegate: AgentAdapter) {
    this.id = delegate.id;
    this.name = delegate.name;
  }

  availability(profile?: Parameters<AgentAdapter["availability"]>[0]) {
    return this.delegate.availability(profile);
  }

  start(
    request: AgentRequest,
    signal: AbortSignal,
    profile?: Parameters<AgentAdapter["start"]>[2],
  ) {
    this.starts += 1;
    return this.delegate.start(request, signal, profile);
  }
}

class ScriptedProviderAdapter implements AgentAdapter {
  readonly starts: string[] = [];
  available = true;
  beforeStart?: () => void;
  private nextResult = 0;

  constructor(
    readonly id: AgentAdapter["id"],
    readonly name: AgentAdapter["name"],
    private readonly results: readonly AgentResult[],
  ) {}

  async availability() {
    return this.available
      ? { status: "ready" as const }
      : { status: "unavailable" as const, reason: "fixture unavailable after checkpoint" };
  }

  async start(
    _request: AgentRequest,
    _signal: AbortSignal,
    profile?: Parameters<AgentAdapter["start"]>[2],
  ): Promise<AgentResult> {
    if (!profile) throw new Error("Scripted provider start requires a resolved profile");
    this.beforeStart?.();
    this.starts.push(profile.profile.id);
    const result = this.results[this.nextResult];
    if (!result) throw new Error(`No scripted result for ${profile.profile.id}`);
    this.nextResult += 1;
    return result;
  }
}

function deliberateProfiles(): ProfileRegistry {
  return new ProfileRegistry([
    parseAgentProfile({
      id: "codex_planner",
      version: "4.0.0",
      adapter: "codex_cli",
      providerFamily: "openai",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["planning"],
      classifications: ["internal"],
      modelId: "codex-planner-fixture",
      fixtureOnly: false,
    }),
    parseAgentProfile({
      id: "claude_planner",
      version: "4.0.0",
      adapter: "claude_code_cli",
      providerFamily: "anthropic",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["planning"],
      classifications: ["internal"],
      modelId: "claude-planner-fixture",
      fixtureOnly: false,
    }),
    parseAgentProfile({
      id: "codex_synthesizer",
      version: "4.0.0",
      adapter: "codex_cli",
      providerFamily: "openai",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["synthesis"],
      classifications: ["internal"],
      modelId: "codex-synthesizer-fixture",
      fixtureOnly: false,
    }),
    parseAgentProfile({
      id: "claude_executor",
      version: "4.0.0",
      adapter: "claude_code_cli",
      providerFamily: "anthropic",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["execution"],
      classifications: ["internal"],
      modelId: "claude-executor-fixture",
      fixtureOnly: false,
    }),
  ]);
}

function researchDeliberateProfiles(): ProfileRegistry {
  return new ProfileRegistry(deliberateProfiles().profiles.map((profile) => (
    profile.id === "claude_executor"
      ? parseAgentProfile({
          ...profile,
          capabilities: ["execution", "research", "public_web_read"],
        })
      : profile
  )));
}

function plannedResult(plan: string): AgentResult {
  return completed(JSON.stringify({ decision: "plan", plan }));
}

function profileStartCount(adapter: ScriptedProviderAdapter, profileId: string): number {
  return adapter.starts.filter((id) => id === profileId).length;
}

describe("provider-neutral orchestration acceptance", () => {
  it("selects ready planner profiles from distinct provider families deterministically", () => {
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "openai_planner_fixture",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "anthropic_planner_fixture",
        version: "1.0.0",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
    ]);
    const request = {
      role: "planner",
      requiredCapabilities: ["planning"],
      classification: "internal" as const,
    };
    const availability = {
      openai_planner_fixture: { status: "ready" as const },
      anthropic_planner_fixture: { status: "ready" as const },
    };

    expect(profiles.resolveDiverse(request, availability, 2).map(({ profile }) => profile.providerFamily))
      .toEqual(["openai", "anthropic"]);
  });

  it("rejects one-family planner selection before an adapter can launch", () => {
    const profiles = new ProfileRegistry([parseAgentProfile({
      id: "only_openai_planner",
      version: "1.0.0",
      adapter: "codex_cli",
      providerFamily: "openai",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["planning"],
      classifications: ["internal"],
      fixtureOnly: false,
    })]);

    expect(() => profiles.resolveDiverse({
      role: "planner",
      requiredCapabilities: ["planning"],
      classification: "internal",
    }, { only_openai_planner: { status: "ready" } }, 2)).toThrow(
      expect.objectContaining({ code: "insufficient_provider_diversity" } satisfies Partial<ProfileSelectionError>),
    );
  });

  it("honors a pinned planner and reports typed diversity insufficiency", () => {
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "codex_local",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "subscription",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "anthropic_planner",
        version: "1.0.0",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "subscription",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
    ]);
    const request = {
      role: "planner",
      requiredCapabilities: ["planning"],
      classification: "internal" as const,
      requestedEngine: "codex",
    };
    const availability = {
      codex_local: { status: "ready" as const },
      anthropic_planner: { status: "ready" as const },
    };

    expect(profiles.resolveDiverse(request, availability, 1).map(({ profile }) => profile.id))
      .toEqual(["codex_local"]);
    expect(() => profiles.resolveDiverse(request, availability, 2)).toThrow(
      expect.objectContaining({ code: "insufficient_provider_diversity" } satisfies Partial<ProfileSelectionError>),
    );
    expect(() => profiles.resolveDiverse({ ...request, requestedEngine: "unknown" }, availability, 1)).toThrow(
      expect.objectContaining({ code: "unknown_requested_engine" } satisfies Partial<ProfileSelectionError>),
    );
    expect(() => profiles.resolveDiverse(request, {
      ...availability,
      codex_local: { status: "unavailable", reason: "fixture offline" },
    }, 1)).toThrow(
      expect.objectContaining({ code: "requested_engine_unavailable" } satisfies Partial<ProfileSelectionError>),
    );
    expect(() => profiles.resolveDiverse({
      ...request,
      requiredCapabilities: ["synthesis"],
    }, availability, 1)).toThrow(
      expect.objectContaining({ code: "requested_engine_incompatible" } satisfies Partial<ProfileSelectionError>),
    );
  });

  it("freezes an explicit deliberate intake on the deliberate workflow definition", () => {
    const database = openDatabase(":memory:");
    try {
      const repository = new AgentRepository(database);
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "deliberate-definition-selection",
        title: "Deliberate using distinct planners",
        workflow: "general",
        mode: "deliberate",
        classification: "internal",
        payload: { prompt: "Select the deliberate policy." },
      });
      repository.transition(item.id, "ready");

      const claim = repository.claimNext();

      expect(claim?.run).toMatchObject({
        workflowId: "general",
        workflowVersion: "3.0.0",
        selectedMode: "deliberate",
        resolvedMode: "deliberate",
        reducedDeliberation: false,
      });
      expect(repository.getRunWorkflowDefinition(claim!.run.id)).toEqual(GENERAL_WORKFLOW_V3);
    } finally {
      database.close();
    }
  });

  it("freezes ordinary Research intake on the deliberate public-web workflow", () => {
    const database = openDatabase(":memory:");
    try {
      const repository = new AgentRepository(database);
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "research-definition-selection",
        title: "Research with public web reading",
        workflow: "research",
        classification: "internal",
        payload: { prompt: "Research the requested topic." },
      });
      repository.transition(item.id, "ready");

      const claim = repository.claimNext();
      const availability = {
        fake: { status: "ready" as const },
        codex_local: { status: "ready" as const },
        claude_local: { status: "ready" as const },
        cursor_fixture: { status: "ready" as const },
        openrouter_fixture: { status: "ready" as const },
      };
      const planners = defaultProfileRegistry.resolveDiverse({
        role: "planner",
        requiredCapabilities: ["planning"],
        classification: "internal",
      }, availability, 2);
      const synthesizer = defaultProfileRegistry.resolve({
        role: "synthesizer",
        requiredCapabilities: ["synthesis"],
        classification: "internal",
      }, availability);
      const executor = defaultProfileRegistry.resolve({
        role: "executor",
        requiredCapabilities: ["research", "public_web_read"],
        classification: "internal",
      }, availability);

      expect(claim?.run).toMatchObject({
        workflowId: "research",
        workflowVersion: "1.0.0",
        selectedMode: "workflow_default",
        resolvedMode: "deliberate",
        reducedDeliberation: false,
      });
      expect(repository.getRunWorkflowDefinition(claim!.run.id)).toEqual(RESEARCH_WORKFLOW_V1);
      expect(repository.listRunStages(claim!.run.id).map(({ stageKey }) => stageKey)).toEqual([
        "prepare",
        "plan",
        "synthesis",
        "plan_review",
        "execute",
        "review",
      ]);
      expect(planners.map(({ profile }) => profile.providerFamily)).toEqual(["openai", "anthropic"]);
      expect(synthesizer.profile.id).toBe("codex_local");
      expect(executor.profile.id).toBe("codex_local");
    } finally {
      database.close();
    }
  });

  it.each([
    {
      label: "direct",
      mode: "direct" as const,
      yolo: false,
      expectedState: "needs_review",
      expectedStages: [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "skipped" },
        { stageKey: "synthesis", status: "skipped" },
        { stageKey: "plan_review", status: "skipped" },
        { stageKey: "execute", status: "passed" },
        { stageKey: "review", status: "waiting_for_human" },
      ],
    },
    {
      label: "YOLO",
      mode: "deliberate" as const,
      yolo: true,
      expectedState: "completed",
      expectedStages: [
        { stageKey: "prepare", status: "passed" },
        { stageKey: "plan", status: "skipped" },
        { stageKey: "synthesis", status: "skipped" },
        { stageKey: "plan_review", status: "skipped" },
        { stageKey: "execute", status: "passed" },
        { stageKey: "review", status: "skipped" },
      ],
    },
  ])("runs versioned Research $label without leaving synthesis pending", async ({
    mode,
    yolo,
    expectedState,
    expectedStages,
  }) => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-research-direct-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    const profiles = new ProfileRegistry([parseAgentProfile({
      id: "research_executor",
      version: "1.0.0",
      adapter: "codex_cli",
      providerFamily: "openai",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["research", "public_web_read"],
      classifications: ["internal"],
      fixtureOnly: false,
    })]);
    const adapter = new ScriptedProviderAdapter("codex_cli", "codex", [citedResearchResult("Research complete")]);
    try {
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: `research-${mode}-${yolo}`,
        title: "Run Research directly",
        workflow: "research",
        mode,
        yolo,
        classification: "internal",
        payload: { prompt: "Research the requested topic." },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([adapter]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);

      expect(repository.getWorkItem(item.id)?.state).toBe(expectedState);
      expect(repository.listRunStages(repository.listRuns(item.id)[0]!.id).map(({ stageKey, status }) => ({
        stageKey,
        status,
      }))).toEqual(expectedStages);
      expect(repository.listAgentInvocations(item.id)).toEqual([
        expect.objectContaining({ role: "executor", profileId: "research_executor", resultStatus: "completed" }),
      ]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("derives default deliberate Research roles from the frozen public-web policy", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-research-deliberate-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "openai_research_planner",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "anthropic_research_planner",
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
        id: "research_synthesizer",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["synthesis"],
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
    const codex = new ScriptedProviderAdapter("codex_cli", "codex", [
      plannedResult("# OpenAI research candidate"),
      plannedResult("# Synthesized research plan"),
    ]);
    const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [
      plannedResult("# Anthropic research candidate"),
      citedResearchResult("Research execution complete"),
    ]);
    try {
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "research-default-worker-roles",
        title: "Research with frozen role requirements",
        workflow: "research",
        classification: "internal",
        payload: { prompt: "Compare the available evidence." },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: new AdapterRegistry([codex, claude]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      });

      expect(await worker().tick()).toBe(true);
      const planReview = repository.listReviews(item.id)[0]!;
      expect(planReview.action).toBe("agent.plan");
      expect(repository.listAgentInvocations(item.id).map(({ role, profileId }) => ({ role, profileId }))).toEqual([
        { role: "planner", profileId: "openai_research_planner" },
        { role: "planner", profileId: "anthropic_research_planner" },
        { role: "synthesizer", profileId: "research_synthesizer" },
      ]);

      repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
      expect(await worker().tick()).toBe(true);
      expect(repository.listAgentInvocations(item.id).map(({ role, profileId }) => ({ role, profileId }))).toEqual([
        { role: "planner", profileId: "openai_research_planner" },
        { role: "planner", profileId: "anthropic_research_planner" },
        { role: "synthesizer", profileId: "research_synthesizer" },
        { role: "executor", profileId: "research_executor" },
      ]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it.each([
    "context",
    "planner 1",
    "planner 2",
    "synthesis",
    "approval",
    "execution",
    "report file",
    "source file",
    "artifact linkage",
    "pending review",
  ] as const)(
    "reopens ordinary Research after the %s checkpoint without duplicate provider starts",
    async (checkpoint) => {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-research-acceptance-restart-"));
      const databasePath = join(runtimeDirectory, "agentos.sqlite");
      const profiles = researchDeliberateProfiles();
      const codex = new ScriptedProviderAdapter("codex_cli", "codex", [
        plannedResult("# OpenAI Research candidate"),
        plannedResult("# Synthesized Research plan"),
      ]);
      const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [
        plannedResult("# Anthropic Research candidate"),
        citedResearchResult("Recovered cited execution"),
      ]);
      const adapters = new AdapterRegistry([codex, claude]);
      let database = openDatabase(databasePath);

      try {
        let repository = new AgentRepository(database, {
          profileRegistry: profiles,
          sensitiveValues: ["research-acceptance-secret"],
        });
        const item = repository.ingest({
          source: "acceptance",
          source_event_id: crypto.randomUUID(),
          title: "Restart ordinary Research",
          workflow: "research",
          classification: "internal",
          payload: {
            instructions: "Compare the supplied evidence research-acceptance-secret.",
            project_files: [{ path: "notes.md", content: "immutable-research-context" }],
            sources: [{
              url: "https://example.com/seed",
              title: "Seed",
              excerpt: "durable seed excerpt",
            }],
          },
        });
        repository.transition(item.id, "ready");
        let crashed = false;
        if (checkpoint === "context") {
          const originalTransition = repository.transitionRunStage.bind(repository);
          repository.transitionRunStage = (...arguments_) => {
            if (!crashed && arguments_[2] === "prepare" && arguments_[3] === "passed") {
              crashed = true;
              database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
                .run("2000-01-01T00:00:00.000Z", arguments_[0]);
              throw new RunAttemptNotActiveError();
            }
            return originalTransition(...arguments_);
          };
        } else if (
          checkpoint === "planner 1"
          || checkpoint === "planner 2"
          || checkpoint === "synthesis"
          || checkpoint === "execution"
        ) {
          const originalFinish = repository.finishAgentInvocation.bind(repository);
          repository.finishAgentInvocation = (...arguments_) => {
            const invocation = originalFinish(...arguments_);
            const matches = checkpoint === "planner 1"
              ? invocation.role === "planner" && invocation.profileId === "codex_planner"
              : checkpoint === "planner 2"
                ? invocation.role === "planner" && invocation.profileId === "claude_planner"
                : checkpoint === "synthesis"
                  ? invocation.role === "synthesizer"
                  : invocation.role === "executor";
            if (!crashed && matches) {
              crashed = true;
              database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
                .run("2000-01-01T00:00:00.000Z", invocation.runId);
              throw new RunAttemptNotActiveError();
            }
            return invocation;
          };
        } else if (checkpoint === "report file" || checkpoint === "source file") {
          const originalAssert = repository.assertRunAttemptActive.bind(repository);
          repository.assertRunAttemptActive = (...arguments_) => {
            const run = originalAssert(...arguments_);
            const resultDirectory = join(runtimeDirectory, "runs", run.id);
            const reportExists = existsSync(join(resultDirectory, "research-report.md"));
            const sourcesExist = existsSync(join(resultDirectory, "research-sources.json"));
            if (
              !crashed
              && (
                checkpoint === "report file"
                  ? reportExists && !sourcesExist
                  : reportExists && sourcesExist
              )
            ) {
              crashed = true;
              database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
                .run("2000-01-01T00:00:00.000Z", run.id);
              throw new RunAttemptNotActiveError();
            }
            return run;
          };
        } else if (checkpoint === "artifact linkage") {
          const originalFinish = repository.finishResearchRun.bind(repository);
          repository.finishResearchRun = (...arguments_) => {
            const finished = originalFinish(...arguments_);
            if (!crashed) {
              crashed = true;
              throw new RunAttemptNotActiveError();
            }
            return finished;
          };
        }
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
          repository = new AgentRepository(database, {
            profileRegistry: profiles,
            sensitiveValues: ["research-acceptance-secret"],
          });
        };

        expect(await worker().tick()).toBe(true);
        if (checkpoint === "approval") {
          const planReview = repository.listReviews(item.id)[0]!;
          repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
          reopen();
        } else if (
          checkpoint === "execution"
          || checkpoint === "report file"
          || checkpoint === "source file"
          || checkpoint === "artifact linkage"
          || checkpoint === "pending review"
        ) {
          const planReview = repository.listReviews(item.id)[0]!;
          repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
          expect(await worker().tick()).toBe(true);
          expect(crashed).toBe(checkpoint !== "pending review");
          reopen();
        } else {
          expect(crashed).toBe(true);
          reopen();
          expect(await worker().tick()).toBe(true);
          const planReview = repository.listReviews(item.id).at(-1)!;
          expect(planReview.action).toBe("agent.plan");
          repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
          reopen();
        }

        expect(await worker().tick()).toBe(
          checkpoint !== "artifact linkage" && checkpoint !== "pending review",
        );
        expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
        expect(codex.starts).toEqual(["codex_planner", "codex_synthesizer"]);
        expect(claude.starts).toEqual(["claude_planner", "claude_executor"]);
        expect(repository.listAgentInvocations(item.id).map(({ role, resultStatus }) => ({
          role,
          resultStatus,
        }))).toEqual([
          { role: "planner", resultStatus: "completed" },
          { role: "planner", resultStatus: "completed" },
          { role: "synthesizer", resultStatus: "completed" },
          { role: "executor", resultStatus: "completed" },
        ]);
        expect(repository.listArtifacts(item.id).map(({ kind }) => kind).sort()).toEqual([
          "agent.plan",
          "agent.plan_candidate",
          "agent.plan_candidate",
          "research.report",
          "research.sources",
        ]);
        expect(repository.listReviews(item.id).map(({ action, status }) => ({ action, status })))
          .toEqual([
            { action: "agent.plan", status: "approved" },
            { action: "agent.output", status: "pending" },
          ]);
        expect(persistedRows(database)).not.toContain("research-acceptance-secret");

        reopen();
        expect(await worker().tick()).toBe(false);
        expect(repository.listAgentInvocations(item.id)).toHaveLength(4);
        expect(repository.listArtifacts(item.id)).toHaveLength(5);
        expect(repository.listReviews(item.id)).toHaveLength(2);
        const outputReview = repository.listReviews(item.id).at(-1)!;
        repository.approveReview(outputReview.id, outputReview.payloadHash, "acceptance-reviewer");
        expect(repository.getWorkItem(item.id)?.state).toBe("completed");
      } finally {
        database.close();
        rmSync(runtimeDirectory, { recursive: true, force: true });
      }
    },
  );

  it("revises ordinary Research planning in the same run before cited execution", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-research-plan-revision-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const profiles = researchDeliberateProfiles();
    const codex = new ScriptedProviderAdapter("codex_cli", "codex", [
      plannedResult("# OpenAI candidate round 1"),
      plannedResult("# Synthesis round 1"),
      plannedResult("# OpenAI candidate round 2"),
      plannedResult("# Synthesis round 2"),
    ]);
    const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [
      plannedResult("# Anthropic candidate round 1"),
      plannedResult("# Anthropic candidate round 2"),
      citedResearchResult("Revised Research execution"),
    ]);
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Revise ordinary Research",
        workflow: "research",
        classification: "internal",
        payload: {
          instructions: "Compare the evidence.",
          project_files: [{ path: "notes.md", content: "revision-context" }],
        },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: new AdapterRegistry([codex, claude]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      });

      expect(await worker().tick()).toBe(true);
      const firstReview = repository.listReviews(item.id)[0]!;
      repository.requestPlanRevision(
        firstReview.id,
        firstReview.payloadHash,
        "Address the contradictory source.",
        "acceptance-reviewer",
      );
      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { profileRegistry: profiles });

      expect(await worker().tick()).toBe(true);
      const secondReview = repository.listReviews(item.id).at(-1)!;
      expect(secondReview.action).toBe("agent.plan");
      repository.approvePlanReview(secondReview.id, secondReview.payloadHash, "acceptance-reviewer");
      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { profileRegistry: profiles });

      expect(await worker().tick()).toBe(true);
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listRuns(item.id)).toHaveLength(1);
      expect(repository.listPlanHistory(item.id, repository.listRuns(item.id)[0]!.id)
        .map(({ round, revisionNotes, review }) => ({
          round,
          revisionNotes,
          status: review.status,
        }))).toEqual([
          { round: 1, revisionNotes: "Address the contradictory source.", status: "rejected" },
          { round: 2, revisionNotes: undefined, status: "approved" },
        ]);
      expect(repository.listDeliberationCandidates(item.id, repository.listRuns(item.id)[0]!.id)
        .map(({ round, plannerOrdinal }) => ({ round, plannerOrdinal }))).toEqual([
          { round: 1, plannerOrdinal: 1 },
          { round: 1, plannerOrdinal: 2 },
          { round: 2, plannerOrdinal: 1 },
          { round: 2, plannerOrdinal: 2 },
        ]);
      expect(codex.starts).toEqual([
        "codex_planner",
        "codex_synthesizer",
        "codex_planner",
        "codex_synthesizer",
      ]);
      expect(claude.starts).toEqual([
        "claude_planner",
        "claude_planner",
        "claude_executor",
      ]);
      expect(repository.listArtifacts(item.id).filter(({ kind }) => kind === "research.report"))
        .toHaveLength(1);
      expect(repository.listArtifacts(item.id).filter(({ kind }) => kind === "research.sources"))
        .toHaveLength(1);
      expect(repository.listReviews(item.id).filter(({ action }) => action === "agent.output"))
        .toHaveLength(1);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("threads one custom profile registry through service startup, persistence, and execution", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-provider-neutral-startup-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const secret = "provider-neutral-startup-secret";
    const profiles = new ProfileRegistry([parseAgentProfile({
      id: "custom_fake",
      version: "4.2.0",
      adapter: "fake",
      providerFamily: "custom-test",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["execution"],
      classifications: ["internal"],
      fixtureOnly: true,
    })]);
    let running: RunningAgentOS | undefined;
    let database: ReturnType<typeof openDatabase> | undefined;

    try {
      ensureRuntime({ runtimeDirectory, secret });
      database = openDatabase(databasePath);
      const seedRepository = new AgentRepository(database);
      const item = seedRepository.ingest({
        source: "acceptance",
        source_event_id: "provider-neutral-custom-startup",
        title: "Use the configured runtime profile",
        workflow: "general",
        mode: "direct",
        classification: "internal",
        payload: { prompt: "Run with the custom fixture profile." },
        requested_engine: "custom_fake",
      });
      seedRepository.transition(item.id, "ready");
      database.close();
      database = undefined;

      running = await startAgentOS({
        runtimeDirectory,
        secret,
        worker: {
          profileRegistry: profiles,
          adapterRegistry: new AdapterRegistry([new FakeAdapter([completed("custom result")])]),
          pollMs: 10,
        },
      });
      database = openDatabase(databasePath);
      const repository = new AgentRepository(database, { profileRegistry: profiles });

      await expect.poll(() => repository.getWorkItem(item.id)?.state, { timeout: 2_000 })
        .toBe("needs_review");
      expect(repository.listAgentInvocations(item.id)).toEqual([
        expect.objectContaining({
          profileId: "custom_fake",
          profileVersion: "4.2.0",
          resultStatus: "completed",
        }),
      ]);
    } finally {
      database?.close();
      await running?.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("runs one persisted Direct General definition unchanged across five profiles and legacy aliases", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-provider-neutral-direct-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const secrets = [
      "fake-checkpoint-secret",
      "cursor-checkpoint-secret",
      "openrouter-checkpoint-secret",
      "codex-acceptance-api-key",
      "claude-acceptance-api-key",
    ];
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database, { sensitiveValues: secrets });
      const fake = new FakeAdapter([
        {
          status: "needs_input",
          questions: [{ id: "scope", prompt: "Confirm fake-checkpoint-secret scope" }],
          reason: "fake-checkpoint-secret requires confirmation",
          suggestedAssumptions: ["Use fake-checkpoint-secret"],
        },
        completed("fake result fake-checkpoint-secret"),
      ]);
      const adapters = new AdapterRegistry([
        fake,
        new CodexAdapter({
          command: process.execPath,
          commandPrefix: [processFixture, "probe-codex-secret-output"],
          apiKey: "codex-acceptance-api-key",
        }),
        new ClaudeAdapter({
          command: process.execPath,
          commandPrefix: [processFixture, "probe-claude-secret-output"],
          apiKey: "claude-acceptance-api-key",
        }),
        new CursorFixtureAdapter([
          serializedCompleted("cursor result cursor-checkpoint-secret"),
        ]),
        new OpenRouterFixtureAdapter([
          serializedCompleted("openrouter result openrouter-checkpoint-secret"),
        ]),
      ]);
      const cases = [
        { requestedEngine: "fake", profileId: "fake", output: "fake result [REDACTED]" },
        { requestedEngine: "codex", profileId: "codex_local", output: "[REDACTED]" },
        { requestedEngine: "claude", profileId: "claude_local", output: "[REDACTED]" },
        {
          requestedEngine: "cursor_fixture",
          profileId: "cursor_fixture",
          output: "cursor result [REDACTED]",
        },
        {
          requestedEngine: "openrouter_fixture",
          profileId: "openrouter_fixture",
          output: "openrouter result [REDACTED]",
        },
      ] as const;
      const itemIds: string[] = [];

      for (const [index, testCase] of cases.entries()) {
        const item = repository.ingest({
          source: "acceptance",
          source_event_id: `provider-neutral-direct-${testCase.profileId}`,
          title: "Run the same General workflow",
          workflow: "general",
          mode: "direct",
          yolo: false,
          classification: "internal",
          payload: { prompt: "Produce the provider-neutral acceptance result." },
          requested_engine: testCase.requestedEngine,
        });
        itemIds.push(item.id);
        repository.transition(item.id, "ready");

        expect(await new Worker(repository, {
          adapterRegistry: adapters,
          profileRegistry: defaultProfileRegistry,
          profiles: AGENT_PROFILES,
          runtimeDirectory,
        }).tick()).toBe(true);

        if (index === 0) {
          const waitingInvocation = repository.listAgentInvocations(item.id)[0]!;
          expect(waitingInvocation).toMatchObject({
            stageKey: "execute",
            role: "executor",
            sequence: 1,
            status: "finished",
            resultStatus: "needs_input",
            result: {
              status: "needs_input",
              questions: [{ id: "scope", prompt: "Confirm [REDACTED] scope" }],
              reason: "[REDACTED] requires confirmation",
              suggestedAssumptions: ["Use [REDACTED]"],
            },
          });
          const gate = repository.listHumanGates(item.id)[0]!;
          expect(gate.request).toEqual({
            questions: [{ id: "scope", prompt: "Confirm [REDACTED] scope" }],
            reason: "[REDACTED] requires confirmation",
            suggestedAssumptions: ["Use [REDACTED]"],
          });

          database.close();
          database = openDatabase(databasePath);
          repository = new AgentRepository(database, { sensitiveValues: secrets });
          expect(repository.listAgentInvocations(item.id)[0]).toEqual(waitingInvocation);
          repository.respondToInputGate(gate.id, gate.requestHash, "Continue", "acceptance-user");

          database.close();
          database = openDatabase(databasePath);
          repository = new AgentRepository(database, { sensitiveValues: secrets });
          expect(await new Worker(repository, {
            adapterRegistry: adapters,
            profileRegistry: defaultProfileRegistry,
            profiles: AGENT_PROFILES,
            runtimeDirectory,
          }).tick()).toBe(true);
        }

        const run = repository.listRuns(item.id)[0]!;
        const profile = AGENT_PROFILES.find(({ id }) => id === testCase.profileId)!;
        const invocations = repository.listAgentInvocations(item.id);
        expect(repository.getWorkItem(item.id)).toMatchObject({
          requested_engine: testCase.requestedEngine,
          state: "needs_review",
        });
        expect(run).toMatchObject({
          workflowId: "general",
          workflowVersion: "2.0.0",
          selectedMode: "direct",
          resolvedMode: "direct",
          output: testCase.output,
        });
        expect(repository.getRunWorkflowDefinition(run.id)).toEqual(GENERAL_WORKFLOW_V2);
        expect(invocations.map(({ sequence }) => sequence)).toEqual(
          index === 0 ? [1, 2] : [1],
        );
        for (const invocation of invocations) {
          expect(provenance(invocation)).toEqual({
            role: "executor",
            profileId: profile.id,
            profileVersion: profile.version,
            profileHash: profileHash(profile),
            adapter: profile.adapter,
            providerFamily: profile.providerFamily,
            modelId: profile.modelId,
            executionLocation: "local",
          });
          expect(Object.keys(invocation).sort()).toEqual([
            "adapter",
            "endedAt",
            "errorSummary",
            "executionLocation",
            "id",
            "modelId",
            "profileHash",
            "profileId",
            "profileSnapshot",
            "profileVersion",
            "providerFamily",
            "result",
            "resultStatus",
            "role",
            "runId",
            "sequence",
            "stageKey",
            "startedAt",
            "status",
            "workItemId",
          ]);
        }
        expect(invocations.at(-1)?.result).toEqual({
          status: "completed",
          output: testCase.output,
          artifacts: [],
          exitCode: 0,
          ...(testCase.profileId === "codex_local" || testCase.profileId === "claude_local"
            ? { diagnostics: [] }
            : {}),
        });
        expect(repository.listRunStages(run.id).map(({ stageKey, status }) => ({
          stageKey,
          status,
        }))).toEqual([
          { stageKey: "prepare", status: "passed" },
          { stageKey: "plan", status: "skipped" },
          { stageKey: "plan_review", status: "skipped" },
          { stageKey: "execute", status: "passed" },
          { stageKey: "review", status: "waiting_for_human" },
        ]);
        const review = repository.listReviews(item.id)[0]!;
        expect(review.payload).toEqual({ output: testCase.output, exit_code: 0 });
        const artifact = repository.listArtifacts(item.id)[0]!;
        expect(readFileSync(artifact.path, "utf8")).toBe(testCase.output);
        expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
        repository.approveReview(review.id, review.payloadHash, "acceptance-user");
      }

      const definitions = database.prepare(`
        SELECT workflow_id, version, definition_json, definition_hash
        FROM workflow_versions
        WHERE workflow_id = 'general' AND version = '2.0.0'
      `).all();
      const definitionJson = JSON.stringify(GENERAL_WORKFLOW_V2);
      expect(definitions).toEqual([{
        workflow_id: "general",
        version: "2.0.0",
        definition_json: definitionJson,
        definition_hash: `sha256:${createHash("sha256").update(definitionJson).digest("hex")}`,
      }]);
      expect(itemIds.map((itemId) => repository.getWorkItem(itemId)?.state))
        .toEqual(["completed", "completed", "completed", "completed", "completed"]);

      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { sensitiveValues: secrets });
      expect(itemIds.flatMap((itemId) => repository.listAgentInvocations(itemId)).map((entry) => ({
        sequence: entry.sequence,
        profileId: entry.profileId,
        status: entry.resultStatus,
      }))).toEqual([
        { sequence: 1, profileId: "fake", status: "needs_input" },
        { sequence: 2, profileId: "fake", status: "completed" },
        { sequence: 1, profileId: "codex_local", status: "completed" },
        { sequence: 1, profileId: "claude_local", status: "completed" },
        { sequence: 1, profileId: "cursor_fixture", status: "completed" },
        { sequence: 1, profileId: "openrouter_fixture", status: "completed" },
      ]);
      const persisted = persistedRows(database);
      for (const secret of [
        ...secrets,
        "ghp_codex-provider-secret",
        "ghp_claude-provider-secret",
      ]) {
        expect(persisted).not.toContain(secret);
      }
      expect(persisted).not.toMatch(
        /OPENAI_API_KEY|ANTHROPIC_API_KEY|CODEX_HOME|CLAUDE_CONFIG_DIR|SSH_AUTH_SOCK|session_id|raw_env/i,
      );
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("selects planner and executor profiles independently and preserves accepted planner provenance across restart", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-provider-neutral-plan-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const codexKey = "planner-acceptance-api-key";
    const claudeKey = "executor-acceptance-api-key";
    const codexLaunchPath = join(runtimeDirectory, "codex-launch.json");
    const claudeLaunchPath = join(runtimeDirectory, "claude-launch.json");
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "codex_planner",
        version: "3.1.4",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "subscription",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        modelId: "codex-planner-fixture-model",
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "claude_executor",
        version: "2.7.1",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "subscription",
        executionLocation: "local",
        capabilities: ["execution"],
        classifications: ["internal"],
        modelId: "claude-executor-fixture-model",
        fixtureOnly: false,
      }),
    ]);
    const plannerAdapter = new CountingAdapter(new CodexAdapter({
      command: process.execPath,
      commandPrefix: [processFixture, "probe-codex-planning", codexLaunchPath],
      apiKey: codexKey,
    }));
    const executorAdapter = new CountingAdapter(new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [processFixture, "probe-claude", claudeLaunchPath],
      apiKey: claudeKey,
    }));
    const adapters = new AdapterRegistry([plannerAdapter, executorAdapter]);
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database, {
        profileRegistry: profiles,
        sensitiveValues: [codexKey, claudeKey],
      });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "provider-neutral-plan-restart",
        title: "Plan and execute with independent capabilities",
        workflow: "general",
        mode: "plan",
        yolo: false,
        classification: "internal",
        payload: { prompt: "Plan once, restart, and execute." },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: adapters,
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);
      expect(plannerAdapter.starts).toBe(1);
      expect(executorAdapter.starts).toBe(0);
      const codexLaunch = JSON.parse(readFileSync(codexLaunchPath, "utf8"));
      const codexModelIndex = codexLaunch.args.indexOf("--model");
      expect(codexLaunch.args.slice(codexModelIndex, codexModelIndex + 2)).toEqual([
        "--model",
        "codex-planner-fixture-model",
      ]);
      expect(codexLaunch.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(JSON.parse(readFileSync(`${codexLaunchPath}.availability.json`, "utf8")))
        .not.toHaveProperty("OPENAI_API_KEY");
      expect(JSON.parse(readFileSync(`${claudeLaunchPath}.availability.json`, "utf8")))
        .not.toHaveProperty("ANTHROPIC_API_KEY");

      const planReview = repository.listReviews(item.id)[0]!;
      const acceptedPlanner = repository.listAgentInvocations(item.id)[0]!;
      expect(provenance(acceptedPlanner)).toEqual({
        role: "planner",
        profileId: "codex_planner",
        profileVersion: "3.1.4",
        profileHash: profileHash(profiles.profiles[0]!),
        adapter: "codex_cli",
        providerFamily: "openai",
        modelId: "codex-planner-fixture-model",
        executionLocation: "local",
      });
      expect(acceptedPlanner).toMatchObject({
        stageKey: "plan",
        sequence: 1,
        status: "finished",
        resultStatus: "completed",
      });
      repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-user");
      expect(repository.listAgentInvocations(item.id)[0]).toEqual(acceptedPlanner);

      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, {
        profileRegistry: profiles,
        sensitiveValues: [codexKey, claudeKey],
      });
      expect(repository.listAgentInvocations(item.id)[0]).toEqual(acceptedPlanner);

      expect(await new Worker(repository, {
        adapterRegistry: adapters,
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);
      expect(plannerAdapter.starts).toBe(1);
      expect(executorAdapter.starts).toBe(1);
      const claudeLaunch = JSON.parse(readFileSync(claudeLaunchPath, "utf8"));
      const claudeModelIndex = claudeLaunch.args.indexOf("--model");
      expect(claudeLaunch.args.slice(claudeModelIndex, claudeModelIndex + 2)).toEqual([
        "--model",
        "claude-executor-fixture-model",
      ]);
      expect(claudeLaunch.env).not.toHaveProperty("ANTHROPIC_API_KEY");

      const invocations = repository.listAgentInvocations(item.id);
      expect(invocations[0]).toEqual(acceptedPlanner);
      expect(invocations.map(({ stageKey, role, sequence, profileId, resultStatus }) => ({
        stageKey,
        role,
        sequence,
        profileId,
        resultStatus,
      }))).toEqual([
        {
          stageKey: "plan",
          role: "planner",
          sequence: 1,
          profileId: "codex_planner",
          resultStatus: "completed",
        },
        {
          stageKey: "execute",
          role: "executor",
          sequence: 1,
          profileId: "claude_executor",
          resultStatus: "completed",
        },
      ]);
      expect(provenance(invocations[1]!)).toEqual({
        role: "executor",
        profileId: "claude_executor",
        profileVersion: "2.7.1",
        profileHash: profileHash(profiles.profiles[1]!),
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        modelId: "claude-executor-fixture-model",
        executionLocation: "local",
      });
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      const outputReview = repository.listReviews(item.id).at(-1)!;
      repository.approveReview(outputReview.id, outputReview.payloadHash, "acceptance-user");
      expect(repository.getWorkItem(item.id)?.state).toBe("completed");
      expect(repository.listAgentInvocations(item.id)[0]).toEqual(acceptedPlanner);

      const persisted = persistedRows(database);
      expect(persisted).not.toContain(codexKey);
      expect(persisted).not.toContain(claudeKey);
      expect(persisted).not.toMatch(
        /OPENAI_API_KEY|ANTHROPIC_API_KEY|CODEX_HOME|CLAUDE_CONFIG_DIR|SSH_AUTH_SOCK|session_id|raw_env/i,
      );
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    "planner 1",
    "planner 2",
    "synthesis pending",
    "synthesis",
    "synthesis record",
    "approval",
  ] as const)(
    "resumes deliberate orchestration after the %s checkpoint without repeating completed starts",
    async (checkpoint) => {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-deliberate-recovery-"));
      const databasePath = join(runtimeDirectory, "agentos.sqlite");
      const profiles = deliberateProfiles();
      const codex = new ScriptedProviderAdapter("codex_cli", "codex", [
        plannedResult("# OpenAI candidate"),
        plannedResult("# Synthesized plan"),
      ]);
      const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [
        plannedResult("# Anthropic candidate"),
        completed("Executed approved synthesis"),
      ]);
      const adapters = new AdapterRegistry([codex, claude]);
      let database = openDatabase(databasePath);

      try {
        let repository = new AgentRepository(database, { profileRegistry: profiles });
        const item = repository.ingest({
          source: "acceptance",
          source_event_id: crypto.randomUUID(),
          title: "Recover deliberate checkpoints",
          workflow: "general",
          mode: "deliberate",
          classification: "internal",
          payload: { prompt: "Compare independent plans, synthesize, and execute." },
        });
        repository.transition(item.id, "ready");
        const claim = repository.claimNext({ leaseMs: 60_000 })!;
        const runDirectory = join(runtimeDirectory, "runs", claim.run.id);
        const homeDirectory = join(runDirectory, "home");
        mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });

        const preselectProfiles = async (spec: {
          role: "planner" | "synthesizer";
          requiredCapabilities: readonly string[];
          count: number;
        }) => {
          const availability = await adapters.availabilitySnapshot(profiles.profiles);
          const request = {
            role: spec.role,
            requiredCapabilities: spec.requiredCapabilities,
            classification: "internal" as const,
          };
          return spec.count === 1
            ? [profiles.resolve(request, availability)]
            : profiles.resolveDiverse(request, availability, spec.count);
        };
        const startInvocation = async (spec: {
          stageKey: string;
          role: string;
          requiredCapabilities: readonly string[];
          resolvedProfile?: ReturnType<ProfileRegistry["resolve"]>;
        }) => {
          if (
            checkpoint === "planner 1"
            && spec.resolvedProfile?.profile.id === "claude_planner"
          ) {
            throw new Error("simulated restart after planner 1");
          }
          if (
            (checkpoint === "planner 2" || checkpoint === "synthesis pending")
            && spec.role === "synthesizer"
          ) {
            throw new Error(`simulated restart after ${checkpoint}`);
          }
          if (!spec.resolvedProfile) throw new Error("Expected preselected profile");
          const invocation = repository.startAgentInvocation(
            claim.run.id,
            claim.run.attemptToken,
            {
              workItemId: item.id,
              stageKey: spec.stageKey,
              role: spec.role,
              resolvedProfile: spec.resolvedProfile,
            },
          );
          return { profile: spec.resolvedProfile, invocation };
        };
        const invoke = async (
          prompt: string,
          profile: ReturnType<ProfileRegistry["resolve"]> | undefined,
          invocation: AgentInvocationRecord | undefined,
        ) => {
          if (!profile || !invocation) throw new Error("Expected materialized invocation");
          const result = await adapters.resolve(profile.profile).start({
            prompt,
            cwd: runDirectory,
            homeDirectory,
            onProcessStarted: () => {},
            onProcessFinished: () => {},
          }, new AbortController().signal, profile);
          repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
            status: result.status,
            result,
          });
          return result;
        };

        const originalPauseRunForPlanReview = repository.pauseRunForPlanReview
          .bind(repository);
        if (checkpoint === "synthesis record") {
          repository.pauseRunForPlanReview = () => {
            throw new Error("simulated restart after synthesis record");
          };
        }
        const planning = executePlanningStages(repository, claim, {
          runDirectory,
          prepare: () => {},
          preselectProfiles,
          startInvocation,
          plan: invoke,
          synthesize: async (prompt, profile, invocation) => {
            const result = await invoke(prompt, profile, invocation);
            if (checkpoint === "synthesis") {
              throw new Error("simulated restart after synthesis");
            }
            return result;
          },
          execute: invoke,
        });
        if (checkpoint === "approval") {
          await expect(planning).resolves.toEqual({ kind: "waiting_for_plan_review" });
          const review = repository.listReviews(item.id)[0]!;
          repository.approvePlanReview(review.id, review.payloadHash, "acceptance-reviewer");
        } else {
          await expect(planning).rejects.toThrow(`simulated restart after ${checkpoint}`);
          repository.pauseRunForPlanReview = originalPauseRunForPlanReview;
          if (checkpoint === "synthesis pending") {
            database.prepare(`
              UPDATE run_stages SET status = 'pending', attempt_count = 0, started_at = NULL
              WHERE run_id = ? AND stage_key = 'synthesis'
            `).run(claim.run.id);
          }
          if (checkpoint === "synthesis" || checkpoint === "synthesis record") {
            codex.available = false;
          }
          database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
            .run(new Date(Date.now() - 1_000).toISOString(), claim.run.id);
        }

        const checkpointInvocations = repository.listAgentInvocations(item.id, claim.run.id);
        const completedProfileStarts = new Map(checkpointInvocations.map((invocation) => [
          invocation.profileId,
          invocation.adapter === "codex_cli"
            ? profileStartCount(codex, invocation.profileId)
            : profileStartCount(claude, invocation.profileId),
        ]));
        database.close();
        database = openDatabase(databasePath);
        repository = new AgentRepository(database, { profileRegistry: profiles });

        const worker = () => new Worker(repository, {
          adapterRegistry: adapters,
          profileRegistry: profiles,
          profiles: profiles.profiles,
          runtimeDirectory,
          recoverProcess: async () => "not_running",
        });
        expect(await worker().tick()).toBe(true);
        for (const [profileId, starts] of completedProfileStarts) {
          const adapter = profileId.startsWith("codex") ? codex : claude;
          expect(profileStartCount(adapter, profileId)).toBe(starts);
        }
        expect(repository.listAgentInvocations(item.id, claim.run.id)
          .slice(0, checkpointInvocations.length)).toEqual(checkpointInvocations);

        if (checkpoint !== "approval") {
          expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
          const review = repository.listReviews(item.id).at(-1)!;
          expect(review.action).toBe("agent.plan");
          repository.approvePlanReview(review.id, review.payloadHash, "acceptance-reviewer");
          database.close();
          database = openDatabase(databasePath);
          repository = new AgentRepository(database, { profileRegistry: profiles });
          expect(await worker().tick()).toBe(true);
        }

        expect(codex.starts).toEqual(["codex_planner", "codex_synthesizer"]);
        expect(claude.starts).toEqual(["claude_planner", "claude_executor"]);
        const invocations = repository.listAgentInvocations(item.id, claim.run.id);
        expect(invocations.map(({ role, profileId, providerFamily, modelId }) => ({
          role,
          profileId,
          providerFamily,
          modelId,
        }))).toEqual([
          {
            role: "planner",
            profileId: "codex_planner",
            providerFamily: "openai",
            modelId: "codex-planner-fixture",
          },
          {
            role: "planner",
            profileId: "claude_planner",
            providerFamily: "anthropic",
            modelId: "claude-planner-fixture",
          },
          {
            role: "synthesizer",
            profileId: "codex_synthesizer",
            providerFamily: "openai",
            modelId: "codex-synthesizer-fixture",
          },
          {
            role: "executor",
            profileId: "claude_executor",
            providerFamily: "anthropic",
            modelId: "claude-executor-fixture",
          },
        ]);
        expect(new Set(invocations.map((invocation) => JSON.stringify(provenance(invocation)))).size)
          .toBe(4);
        expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(2);
        expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeDefined();
        expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(false);
        const outputReview = repository.listReviews(item.id).at(-1)!;
        expect(outputReview.action).toBe("agent.output");
        repository.approveReview(outputReview.id, outputReview.payloadHash, "acceptance-reviewer");
        expect(repository.getWorkItem(item.id)?.state).toBe("completed");
      } finally {
        database.close();
        rmSync(runtimeDirectory, { recursive: true, force: true });
      }
    },
  );

  it("does not write an immutable candidate after the planning lease is lost", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-deliberate-fenced-file-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profiles = deliberateProfiles();
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Fence candidate persistence",
        workflow: "general",
        mode: "deliberate",
        classification: "internal",
        payload: { prompt: "Do not persist after lease loss." },
      });
      repository.transition(item.id, "ready");
      const claim = repository.claimNext({ leaseMs: 60_000 })!;
      const runDirectory = join(runtimeDirectory, "runs", claim.run.id);
      mkdirSync(join(runDirectory, "home"), { recursive: true, mode: 0o700 });
      const codexPlanner = profiles.resolve({
        role: "planner",
        requiredCapabilities: ["planning"],
        classification: "internal",
        requestedEngine: "codex_planner",
      }, { codex_planner: { status: "ready" } });
      const claudePlanner = profiles.resolve({
        role: "planner",
        requiredCapabilities: ["planning"],
        classification: "internal",
        requestedEngine: "claude_planner",
      }, { claude_planner: { status: "ready" } });
      const synthesizer = profiles.resolve({
        role: "synthesizer",
        requiredCapabilities: ["synthesis"],
        classification: "internal",
        requestedEngine: "codex_synthesizer",
      }, { codex_synthesizer: { status: "ready" } });

      await expect(executePlanningStages(repository, claim, {
        runDirectory,
        prepare: () => {},
        preselectProfiles: async (spec) => spec.role === "planner"
          ? [codexPlanner, claudePlanner]
          : [synthesizer],
        startInvocation: async (spec) => {
          const invocation = repository.startAgentInvocation(
            claim.run.id,
            claim.run.attemptToken,
            {
              workItemId: item.id,
              stageKey: spec.stageKey,
              role: spec.role,
              resolvedProfile: spec.resolvedProfile!,
            },
          );
          return { profile: spec.resolvedProfile!, invocation };
        },
        plan: async (_prompt, _profile, invocation) => {
          const result = plannedResult("# Must not persist");
          repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
            status: result.status,
            result,
          });
          database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
            .run(new Date(Date.now() - 1_000).toISOString(), claim.run.id);
          return result;
        },
        synthesize: async () => plannedResult("# Must not synthesize"),
        execute: async () => completed("must not execute"),
      })).rejects.toThrow();

      expect(existsSync(join(runDirectory, "plans", "round-1", "candidate-1.md"))).toBe(false);
      expect(repository.listArtifacts(item.id)).toEqual([]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("reduces Research after a durable planner checkpoint when the remaining provider family disappears", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-deliberate-family-loss-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "codex_all",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning", "synthesis", "execution", "research", "public_web_read"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "claude_planner",
        version: "1.0.0",
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning"],
        classifications: ["internal"],
        fixtureOnly: false,
      }),
    ]);
    const codex = new ScriptedProviderAdapter("codex_cli", "codex", [
      plannedResult("# Durable OpenAI candidate"),
      plannedResult("# Reduced synthesis"),
      citedResearchResult("Executed reduced synthesis"),
    ]);
    const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [
      plannedResult("# Must not launch Anthropic candidate"),
    ]);
    const adapters = new AdapterRegistry([codex, claude]);
    let database = openDatabase(databasePath);

    try {
      let repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Recover with one durable provider family",
        workflow: "research",
        mode: "deliberate",
        classification: "internal",
        payload: {
          prompt: "Keep the durable candidate if another provider disappears.",
          project_files: [{ path: "notes.md", content: "reduced Research context" }],
        },
      });
      repository.transition(item.id, "ready");
      const claim = repository.claimNext({ leaseMs: 60_000 })!;
      const runDirectory = join(runtimeDirectory, "runs", claim.run.id);
      const homeDirectory = join(runDirectory, "home");
      mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });

      await expect(executePlanningStages(repository, claim, {
        runDirectory,
        prepare: () => {
          prepareResearchContext(
            item,
            runDirectory,
            repository,
            claim.run.attemptToken,
          );
        },
        preselectProfiles: async (spec) => {
          const availability = await adapters.availabilitySnapshot(profiles.profiles);
          const request = {
            role: spec.role,
            requiredCapabilities: spec.requiredCapabilities,
            classification: "internal" as const,
          };
          return spec.count === 1
            ? [profiles.resolve(request, availability)]
            : profiles.resolveDiverse(request, availability, spec.count);
        },
        startInvocation: async (spec) => {
          if (spec.resolvedProfile?.profile.id === "claude_planner") {
            throw new Error("simulated restart before planner 2");
          }
          if (!spec.resolvedProfile) throw new Error("Expected preselected profile");
          const invocation = repository.startAgentInvocation(
            claim.run.id,
            claim.run.attemptToken,
            {
              workItemId: item.id,
              stageKey: spec.stageKey,
              role: spec.role,
              resolvedProfile: spec.resolvedProfile,
            },
          );
          return { profile: spec.resolvedProfile, invocation };
        },
        plan: async (prompt, profile, invocation) => {
          if (!profile || !invocation) throw new Error("Expected durable planner invocation");
          const result = await adapters.resolve(profile.profile).start({
            prompt,
            cwd: runDirectory,
            homeDirectory,
            onProcessStarted: () => {},
            onProcessFinished: () => {},
          }, new AbortController().signal, profile);
          repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
            status: result.status,
            result,
          });
          return result;
        },
        synthesize: async () => plannedResult("# Must not synthesize before restart"),
        execute: async () => completed("Must not execute before approval"),
      })).rejects.toThrow("simulated restart before planner 2");

      expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(1);
      expect(profileStartCount(codex, "codex_all")).toBe(1);
      expect(claude.starts).toEqual([]);
      database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), claim.run.id);
      database.close();

      claude.available = false;
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { profileRegistry: profiles });
      const worker = () => new Worker(repository, {
        adapterRegistry: adapters,
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
        recoverProcess: async () => "not_running",
      });

      expect(await worker().tick()).toBe(true);
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
      expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(1);
      expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeDefined();
      expect(profileStartCount(codex, "codex_all")).toBe(2);
      expect(claude.starts).toEqual([]);
      expect(repository.events(item.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "agent.profile_selection_failed",
          data: expect.objectContaining({ code: "insufficient_provider_diversity" }),
        }),
      ]));

      const planReview = repository.listReviews(item.id).at(-1)!;
      expect(planReview.action).toBe("agent.plan");
      repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
      expect(await worker().tick()).toBe(true);

      expect(profileStartCount(codex, "codex_all")).toBe(3);
      expect(repository.listAgentInvocations(item.id, claim.run.id)
        .filter(({ role }) => role === "planner")).toHaveLength(1);
      expect(repository.listReviews(item.id).at(-1)?.action).toBe("agent.output");
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("persists one-family fallback before starting one candidate and synthesis", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-deliberate-reduced-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profile = parseAgentProfile({
        id: "solo_provider",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning", "synthesis", "execution"],
        classifications: ["internal"],
        fixtureOnly: false,
      });
      const profiles = new ProfileRegistry([profile]);
      const adapter = new ScriptedProviderAdapter("codex_cli", "codex", [
        plannedResult("# Solo candidate"),
        plannedResult("# Solo synthesis"),
      ]);
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Use one-family fallback",
        workflow: "general",
        mode: "deliberate",
        classification: "internal",
        payload: { prompt: "Use the permitted reduced deliberation." },
      });
      repository.transition(item.id, "ready");
      const claim = repository.claimNext({ leaseMs: 60_000 })!;
      let launchCount = 0;
      adapter.beforeStart = () => {
        launchCount += 1;
        if (launchCount === 1) {
          expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
        }
      };
      database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), claim.run.id);
      mkdirSync(join(runtimeDirectory, "runs", claim.run.id, "home"), {
        recursive: true,
        mode: 0o700,
      });

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([adapter]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
        recoverProcess: async () => "not_running",
      }).tick()).toBe(true);

      expect(adapter.starts).toEqual(["solo_provider", "solo_provider"]);
      expect(launchCount).toBe(2);
      expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
      expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(1);
      expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeDefined();
      expect(repository.listReviews(item.id).at(-1)?.action).toBe("agent.plan");
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("blocks strict one-family deliberation with sanitized diagnostics and zero starts", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-deliberate-strict-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profile = parseAgentProfile({
        id: "only_openai",
        version: "1.0.0",
        adapter: "codex_cli",
        providerFamily: "openai",
        authMode: "fixture",
        executionLocation: "local",
        capabilities: ["planning", "synthesis", "execution"],
        classifications: ["internal"],
        fixtureOnly: false,
      });
      const profiles = new ProfileRegistry([profile]);
      profiles.resolveDiverse = () => {
        throw new ProfileSelectionError(
          "insufficient_provider_diversity",
          "Need two provider families selection-secret",
        );
      };
      const adapter = new ScriptedProviderAdapter("codex_cli", "codex", [
        completed("must not start selection-secret"),
      ]);
      const repository = new AgentRepository(database, {
        profileRegistry: profiles,
        sensitiveValues: ["selection-secret"],
      });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: crypto.randomUUID(),
        title: "Enforce strict provider diversity",
        workflow: "coding",
        mode: "deliberate",
        classification: "internal",
        payload: {
          instructions: "Require two provider families.",
          repository_id: "agentos-service",
          base_ref: "main",
          repository: "agentos/service",
          relevant_specs: ["docs/workflows.md"],
        },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([adapter]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);

      expect(adapter.starts).toEqual([]);
      expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
      expect(repository.listRuns(item.id)[0]).toMatchObject({
        workflowId: "coding",
        workflowVersion: "4.0.0",
        reducedDeliberation: false,
        errorSummary: "Need two provider families [REDACTED]",
      });
      expect(repository.events(item.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "agent.profile_selection_failed",
          data: {
            stage_key: "plan",
            role: "planner",
            code: "insufficient_provider_diversity",
            requested_engine: null,
          },
        }),
      ]));
      expect(persistedRows(database)).not.toContain("selection-secret");
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("blocks missing, unavailable, and incompatible explicit profiles before adapter launch", async () => {
    const cases = [
      {
        name: "missing",
        requestedEngine: "missing_profile",
        expectedCode: "unknown_requested_engine",
        profile: parseAgentProfile({
          id: "fake",
          version: "1.0.0",
          adapter: "fake",
          providerFamily: "test",
          authMode: "none",
          executionLocation: "local",
          capabilities: ["execution"],
          classifications: ["internal"],
          fixtureOnly: true,
        }),
        adapter: new FakeAdapter(),
      },
      {
        name: "unavailable",
        requestedEngine: "codex",
        expectedCode: "requested_engine_unavailable",
        profile: parseAgentProfile({
          id: "codex_local",
          version: "1.0.0",
          adapter: "codex_cli",
          providerFamily: "openai",
          authMode: "subscription",
          executionLocation: "local",
          capabilities: ["execution"],
          classifications: ["internal"],
          fixtureOnly: false,
        }),
        adapter: {
          id: "codex_cli" as const,
          name: "codex" as const,
          availability: async () => ({ status: "unavailable" as const, reason: "fixture offline" }),
          start: async () => completed("must not launch"),
        },
      },
      {
        name: "incompatible",
        requestedEngine: "claude",
        expectedCode: "requested_engine_incompatible",
        profile: parseAgentProfile({
          id: "claude_local",
          version: "1.0.0",
          adapter: "claude_code_cli",
          providerFamily: "anthropic",
          authMode: "subscription",
          executionLocation: "local",
          capabilities: ["planning"],
          classifications: ["internal"],
          fixtureOnly: false,
        }),
        adapter: {
          id: "claude_code_cli" as const,
          name: "claude" as const,
          availability: async () => ({ status: "ready" as const }),
          start: async () => completed("must not launch"),
        },
      },
    ] as const;

    for (const testCase of cases) {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), `agentos-profile-${testCase.name}-`));
      const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
      try {
        const profiles = new ProfileRegistry([testCase.profile]);
        const adapter = new CountingAdapter(testCase.adapter);
        const repository = new AgentRepository(database, { profileRegistry: profiles });
        const item = repository.ingest({
          source: "acceptance",
          source_event_id: `strict-selection-${testCase.name}`,
          title: "Do not fall back",
          workflow: "general",
          mode: "direct",
          yolo: false,
          classification: "internal",
          requested_engine: testCase.requestedEngine,
          payload: { prompt: "Block before launch." },
        });
        repository.transition(item.id, "ready");

        expect(await new Worker(repository, {
          adapterRegistry: new AdapterRegistry([adapter]),
          profileRegistry: profiles,
          profiles: profiles.profiles,
          runtimeDirectory,
        }).tick()).toBe(true);

        expect(adapter.starts).toBe(0);
        expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
        expect(repository.listAgentInvocations(item.id)).toEqual([]);
        expect(repository.events(item.id)).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: "agent.profile_selection_failed",
            data: {
              stage_key: "execute",
              role: "executor",
              code: testCase.expectedCode,
              requested_engine: testCase.requestedEngine,
            },
          }),
        ]));
      } finally {
        database.close();
        rmSync(runtimeDirectory, { recursive: true, force: true });
      }
    }
  });

  it.each(["direct", "plan", "deliberate"] as const)(
    "runs provider-neutral %s orchestration with cursor_local",
    async (mode) => {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), `agentos-cursor-${mode}-`));
      const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
      try {
        const profiles = new ProfileRegistry([
          parseAgentProfile({
            id: "cursor_local",
            version: "1.0.0",
            adapter: "cursor_agent_cli",
            providerFamily: "cursor",
            authMode: "subscription",
            executionLocation: "local",
            capabilities: ["planning", "synthesis", "execution"],
            classifications: ["internal"],
            fixtureOnly: false,
          }),
          ...mode === "deliberate" ? [parseAgentProfile({
            id: "alternate_planner",
            version: "1.0.0",
            adapter: "codex_cli",
            providerFamily: "alternate",
            authMode: "fixture",
            executionLocation: "local",
            capabilities: ["planning"],
            classifications: ["internal"],
            fixtureOnly: false,
          })] : [],
        ]);
        const cursorResults = mode === "direct"
          ? [completed("Cursor direct result")]
          : mode === "plan"
            ? [plannedResult("# Cursor plan"), completed("Cursor planned result")]
            : [
                plannedResult("# Cursor candidate"),
                plannedResult("# Cursor synthesis"),
                completed("Cursor deliberate result"),
              ];
        const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", cursorResults);
        const alternate = new ScriptedProviderAdapter("codex_cli", "codex", [
          plannedResult("# Alternate candidate"),
        ]);
        const repository = new AgentRepository(database, { profileRegistry: profiles });
        const item = repository.ingest({
          source: "acceptance",
          source_event_id: `cursor-${mode}`,
          title: `Run Cursor ${mode}`,
          workflow: "general",
          mode,
          classification: "internal",
          ...mode === "deliberate" ? {} : { requested_engine: "cursor" },
          payload: { prompt: `Exercise ${mode} without provider-specific workflow logic.` },
        });
        repository.transition(item.id, "ready");
        const worker = () => new Worker(repository, {
          adapterRegistry: new AdapterRegistry([cursor, alternate]),
          profileRegistry: profiles,
          profiles: profiles.profiles,
          runtimeDirectory,
        });

        expect(await worker().tick()).toBe(true);
        if (mode !== "direct") {
          const planReview = repository.listReviews(item.id)[0]!;
          expect(planReview.action).toBe("agent.plan");
          repository.approvePlanReview(planReview.id, planReview.payloadHash, "acceptance-reviewer");
          expect(await worker().tick()).toBe(true);
        }

        expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
        expect(repository.listReviews(item.id).at(-1)?.action).toBe("agent.output");
        expect(repository.listAgentInvocations(item.id).at(-1)).toMatchObject({
          role: "executor",
          profileId: "cursor_local",
          resultStatus: "completed",
        });
        expect(cursor.starts).toEqual(mode === "direct"
          ? ["cursor_local"]
          : mode === "plan"
            ? ["cursor_local", "cursor_local"]
            : ["cursor_local", "cursor_local", "cursor_local"]);
        expect(alternate.starts).toEqual(mode === "deliberate" ? ["alternate_planner"] : []);
      } finally {
        database.close();
        rmSync(runtimeDirectory, { recursive: true, force: true });
      }
    },
  );

  it("falls back to another provider after unpinned Cursor usage exhaustion", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-cursor-fallback-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profiles = new ProfileRegistry([
        parseAgentProfile({
          id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
          providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
          capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
        }),
        parseAgentProfile({
          id: "fallback_executor", version: "1.0.0", adapter: "codex_cli",
          providerFamily: "fallback", authMode: "fixture", executionLocation: "local",
          capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
        }),
      ]);
      const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", [{
        status: "unsupported",
        output: "",
        error: "Cursor usage limit exhausted",
        transient: false,
      }]);
      const fallback = new ScriptedProviderAdapter("codex_cli", "codex", [completed("Fallback result")]);
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "cursor-usage-fallback",
        title: "Fallback after Cursor exhaustion",
        workflow: "general",
        mode: "direct",
        classification: "internal",
        payload: { prompt: "Complete with another provider if the first is exhausted." },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([cursor, fallback]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);

      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listAgentInvocations(item.id).map(({ profileId, resultStatus }) => ({
        profileId,
        resultStatus,
      }))).toEqual([
        { profileId: "cursor_local", resultStatus: "unsupported" },
        { profileId: "fallback_executor", resultStatus: "completed" },
      ]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("does not fall back for unpinned Coding from a non-Cursor provider", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-coding-no-fallback-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profiles = new ProfileRegistry([
        parseAgentProfile({
          id: "codex_coding", version: "1.0.0", adapter: "codex_cli",
          providerFamily: "openai", authMode: "fixture", executionLocation: "local",
          capabilities: ["coding"], classifications: ["internal"], fixtureOnly: false,
        }),
        parseAgentProfile({
          id: "claude_coding", version: "1.0.0", adapter: "claude_code_cli",
          providerFamily: "anthropic", authMode: "fixture", executionLocation: "local",
          capabilities: ["coding"], classifications: ["internal"], fixtureOnly: false,
        }),
      ]);
      const codex = new ScriptedProviderAdapter("codex_cli", "codex", [{
        status: "unsupported", output: "", error: "Codex usage limit exhausted", transient: false,
      }]);
      const claude = new ScriptedProviderAdapter("claude_code_cli", "claude", [completed("Must not run")]);
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "coding-usage-no-fallback",
        title: "Do not fall back Coding",
        workflow: "coding",
        mode: "direct",
        classification: "internal",
        payload: {
          instructions: "Keep coding bound to one provider.",
          repository_id: "unused-repository",
          base_ref: "main",
          repository: "unused/repository",
          relevant_specs: [],
        },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([codex, claude]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);

      expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
      expect(repository.listAgentInvocations(item.id).map(({ profileId }) => profileId))
        .toEqual(["codex_coding"]);
      expect(claude.starts).toEqual([]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("does not fall back when Cursor is explicitly pinned", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-pinned-cursor-no-fallback-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profiles = new ProfileRegistry([
        parseAgentProfile({
          id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
          providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
          capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
        }),
        parseAgentProfile({
          id: "fallback_executor", version: "1.0.0", adapter: "codex_cli",
          providerFamily: "fallback", authMode: "fixture", executionLocation: "local",
          capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
        }),
      ]);
      const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", [{
        status: "unsupported", output: "", error: "Cursor usage limit exhausted", transient: false,
      }]);
      const fallback = new ScriptedProviderAdapter("codex_cli", "codex", [completed("Must not run")]);
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "pinned-cursor-usage-no-fallback",
        title: "Keep pinned Cursor",
        workflow: "general",
        mode: "direct",
        requested_engine: "cursor",
        classification: "internal",
        payload: { prompt: "Remain pinned if usage is exhausted." },
      });
      repository.transition(item.id, "ready");

      expect(await new Worker(repository, {
        adapterRegistry: new AdapterRegistry([cursor, fallback]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      }).tick()).toBe(true);

      expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
      expect(repository.listAgentInvocations(item.id).map(({ profileId }) => profileId))
        .toEqual(["cursor_local"]);
      expect(fallback.starts).toEqual([]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("allows only one usage-exhaustion fallback across restart", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-single-fallback-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    let database = openDatabase(databasePath);
    const profiles = new ProfileRegistry([
      parseAgentProfile({
        id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
        providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
        capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "fallback_one", version: "1.0.0", adapter: "codex_cli",
        providerFamily: "fallback-one", authMode: "fixture", executionLocation: "local",
        capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
      }),
      parseAgentProfile({
        id: "fallback_two", version: "1.0.0", adapter: "claude_code_cli",
        providerFamily: "fallback-two", authMode: "fixture", executionLocation: "local",
        capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
      }),
    ]);
    const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", [{
      status: "unsupported", output: "", error: "Cursor usage limit exhausted", transient: false,
    }]);
    const fallbackOne = new ScriptedProviderAdapter("codex_cli", "codex", [{
      status: "unsupported", output: "", error: "Codex quota exhausted", transient: false,
    }]);
    const fallbackTwo = new ScriptedProviderAdapter("claude_code_cli", "claude", [completed("Must not run")]);
    try {
      let repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "single-usage-fallback",
        title: "Stop after one fallback",
        workflow: "general",
        mode: "direct",
        classification: "internal",
        payload: { prompt: "Try at most one other provider family." },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: new AdapterRegistry([cursor, fallbackOne, fallbackTwo]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      });

      expect(await worker().tick()).toBe(true);
      expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
      expect(repository.listAgentInvocations(item.id).map(({ profileId }) => profileId))
        .toEqual(["cursor_local", "fallback_one"]);
      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { profileRegistry: profiles });

      expect(await worker().tick()).toBe(false);
      expect(repository.listAgentInvocations(item.id).map(({ profileId }) => profileId))
        .toEqual(["cursor_local", "fallback_one"]);
      expect(fallbackTwo.starts).toEqual([]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("restarts a Cursor clarification without repeating the completed checkpoint", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-cursor-clarification-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const profiles = new ProfileRegistry([parseAgentProfile({
      id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
      providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
      capabilities: ["execution"], classifications: ["internal"], fixtureOnly: false,
    })]);
    const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", [{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "Scope is required.",
      suggestedAssumptions: [],
    }, completed("Clarified Cursor result")]);
    let database = openDatabase(databasePath);
    try {
      let repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "cursor-clarification-restart",
        title: "Restart Cursor clarification",
        workflow: "general",
        mode: "direct",
        requested_engine: "cursor",
        classification: "internal",
        payload: { prompt: "Ask if scope is missing." },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: new AdapterRegistry([cursor]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      });
      expect(await worker().tick()).toBe(true);
      const gate = repository.listHumanGates(item.id)[0]!;
      database.close();
      database = openDatabase(databasePath);
      repository = new AgentRepository(database, { profileRegistry: profiles });
      repository.respondToInputGate(gate.id, gate.requestHash, "Use the local fixture.", "acceptance-reviewer");

      expect(await worker().tick()).toBe(true);
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listAgentInvocations(item.id).map(({ sequence, profileId, resultStatus }) => ({
        sequence, profileId, resultStatus,
      }))).toEqual([
        { sequence: 1, profileId: "cursor_local", resultStatus: "needs_input" },
        { sequence: 2, profileId: "cursor_local", resultStatus: "completed" },
      ]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("revises a Cursor plan before executing the approved revision", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-cursor-revision-"));
    const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
    try {
      const profiles = new ProfileRegistry([parseAgentProfile({
        id: "cursor_local", version: "1.0.0", adapter: "cursor_agent_cli",
        providerFamily: "cursor", authMode: "subscription", executionLocation: "local",
        capabilities: ["planning", "execution"], classifications: ["internal"], fixtureOnly: false,
      })]);
      const cursor = new ScriptedProviderAdapter("cursor_agent_cli", "cursor", [
        plannedResult("# Cursor plan round 1"),
        plannedResult("# Cursor plan round 2"),
        completed("Revised Cursor result"),
      ]);
      const repository = new AgentRepository(database, { profileRegistry: profiles });
      const item = repository.ingest({
        source: "acceptance",
        source_event_id: "cursor-plan-revision",
        title: "Revise a Cursor plan",
        workflow: "general",
        mode: "plan",
        requested_engine: "cursor",
        classification: "internal",
        payload: { prompt: "Plan, revise once, then execute." },
      });
      repository.transition(item.id, "ready");
      const worker = () => new Worker(repository, {
        adapterRegistry: new AdapterRegistry([cursor]),
        profileRegistry: profiles,
        profiles: profiles.profiles,
        runtimeDirectory,
      });

      expect(await worker().tick()).toBe(true);
      const first = repository.listReviews(item.id)[0]!;
      repository.requestPlanRevision(first.id, first.payloadHash, "Add rollback steps.", "acceptance-reviewer");
      expect(await worker().tick()).toBe(true);
      const second = repository.listReviews(item.id).at(-1)!;
      repository.approvePlanReview(second.id, second.payloadHash, "acceptance-reviewer");
      expect(await worker().tick()).toBe(true);

      const run = repository.listRuns(item.id)[0]!;
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
      expect(repository.listPlanHistory(item.id, run.id).map(({ round, revisionNotes, review }) => ({
        round, revisionNotes, status: review.status,
      }))).toEqual([
        { round: 1, revisionNotes: "Add rollback steps.", status: "rejected" },
        { round: 2, revisionNotes: undefined, status: "approved" },
      ]);
      expect(cursor.starts).toEqual(["cursor_local", "cursor_local", "cursor_local"]);
    } finally {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });
});
