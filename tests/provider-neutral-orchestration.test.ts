import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type AgentInvocationRecord } from "../src/db/repository.js";
import { startAgentOS, type RunningAgentOS } from "../src/main.js";
import type { AgentAdapter, AgentRequest, AgentResult } from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { ClaudeAdapter } from "../src/runner/claude-adapter.js";
import { CodexAdapter } from "../src/runner/codex-adapter.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { OpenRouterFixtureAdapter } from "../src/runner/openrouter-fixture-adapter.js";
import { AGENT_PROFILES, parseAgentProfile, profileHash } from "../src/runner/profile.js";
import {
  defaultProfileRegistry,
  ProfileRegistry,
  ProfileSelectionError,
} from "../src/runner/profile-registry.js";
import { Worker } from "../src/runner/worker.js";
import { GENERAL_WORKFLOW_V2, GENERAL_WORKFLOW_V3 } from "../src/workflows/definition.js";

const processFixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");

function completed(output: string): AgentResult {
  return { status: "completed", output, artifacts: [], exitCode: 0 };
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
});
