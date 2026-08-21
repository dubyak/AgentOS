import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { articlePayloadSchema } from "../src/article/context-pack.js";
import {
  ARTICLE_RESULT_CONTRACT_DESCRIPTOR,
  ARTICLE_RESULT_CONTRACT_VERSION,
  parseArticleAgentOutputForContract,
} from "../src/article/manifest.js";
import { workItemSchema } from "../src/core/schema.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { parseWorkflowPackResult } from "../src/workflows/pack-result.js";
import {
  classifyWorkflowPackPayload,
  loadWorkflowPackContext,
  prepareWorkflowPackContext,
} from "../src/workflows/pack-context.js";
import {
  ARTICLE_WORKFLOW_PACK,
  CODING_WORKFLOW_PACK,
  CODING_WORKFLOW_PACK_V3,
  MEETING_FOLLOWUP_WORKFLOW_PACK,
  MEETING_FOLLOWUP_RESULT_SHAPE,
  MEETING_RESULT_CONTRACT_DESCRIPTOR,
  PRESENTATION_WORKFLOW_PACK,
  PRESENTATION_RESULT_SHAPE,
  resultContractFingerprint,
  SLACK_TASK_WORKFLOW_PACK,
  STRATEGY_WORKFLOW_PACK,
  STRATEGY_RESULT_SHAPE,
  workflowPack,
  workflowPackContractHash,
  workflowPackForDefinition,
  workflowPackSchema,
} from "../src/workflows/pack.js";
import {
  ARTICLE_WORKFLOW_V1,
  CODING_WORKFLOW_V1,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  CODING_WORKFLOW_V4,
  MEETING_FOLLOWUP_WORKFLOW_V1,
  PRESENTATION_WORKFLOW_V1,
  SLACK_TASK_WORKFLOW_V1,
  STRATEGY_WORKFLOW_V1,
  type WorkflowDefinition,
} from "../src/workflows/definition.js";
import { assertWorkflowPackDefinitionContract } from "../src/workflows/registry.js";
import { buildExecutionPrompt, buildPlanningPrompt, buildSynthesisPrompt } from "../src/runner/planning.js";
import { AGENT_PROFILES } from "../src/runner/profile.js";

const secret = "Bearer integration-secret";
const payload = {
  instructions: "Implement the approved change.",
  repository_id: "agentos",
  base_ref: "main",
  repository: "agentos/services/greeting Authorization: Bearer integration-secret",
  relevant_specs: ["docs/api.md Authorization: Bearer integration-secret"],
};

const slackToken = "xoxb-slack-pack-secret";
const slackFixture = JSON.parse(readFileSync(
  new URL("./fixtures/workflow-packs/slack.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;
const { result: fixtureSlackResult, ...slackPayload } = slackFixture;
const meetingFixture = JSON.parse(readFileSync(
  new URL("./fixtures/workflow-packs/meeting.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;
const { result: rawMeetingResult, ...meetingPayload } = meetingFixture;
const fixtureMeetingResult = rawMeetingResult as Record<string, unknown>;
const presentationFixture = JSON.parse(readFileSync(
  new URL("./fixtures/workflow-packs/presentation.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;
const { result: rawPresentationResult, ...presentationPayload } = presentationFixture;
const fixturePresentationResult = rawPresentationResult as Record<string, unknown>;
const strategyFixture = JSON.parse(readFileSync(
  new URL("./fixtures/workflow-packs/strategy.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;
const { result: rawStrategyResult, ...strategyPayload } = strategyFixture;
const fixtureStrategyResult = rawStrategyResult as Record<string, unknown>;
const articleFixture = JSON.parse(readFileSync(
  new URL("./fixtures/workflow-packs/article.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;
const legacySlackEnvelope = JSON.parse(readFileSync(
  new URL("./fixtures/intake/slack.json", import.meta.url),
  "utf8",
)) as { payload: Record<string, unknown> };
const legacyMeetingEnvelope = JSON.parse(readFileSync(
  new URL("./fixtures/intake/meeting.json", import.meta.url),
  "utf8",
)) as { payload: Record<string, unknown> };

function slackWorkItem() {
  return workItemSchema.parse({
    id: "slack-pack-item",
    source: "test",
    source_event_id: "slack-pack-1",
    title: "Draft launch Slack response",
    workflow: "slack_task",
    payload: {
      ...slackPayload,
      slack_thread: [{
        ts: "1723420800.000100",
        author: "Maya",
        text: `Can we share the rollout timing? ${slackToken}`,
      }],
    },
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

function codingWorkItem() {
  return workItemSchema.parse({
    id: "coding-pack-item",
    source: "test",
    source_event_id: "coding-pack-1",
    title: "Implement greeting",
    workflow: "coding",
    payload,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

function meetingWorkItem() {
  return workItemSchema.parse({
    id: "meeting-pack-item",
    source: "test",
    source_event_id: "meeting-pack-1",
    title: "Follow up on launch readiness meeting",
    workflow: "meeting_followup",
    payload: meetingPayload,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

function presentationWorkItem() {
  return workItemSchema.parse({
    id: "presentation-pack-item",
    source: "test",
    source_event_id: "presentation-pack-1",
    title: "Create launch strategy presentation",
    workflow: "presentation",
    payload: presentationPayload,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

function strategyWorkItem() {
  return workItemSchema.parse({
    id: "strategy-pack-item",
    source: "test",
    source_event_id: "strategy-pack-1",
    title: "Recommend a launch strategy",
    workflow: "strategy",
    payload: strategyPayload,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

function articleWorkItem() {
  return workItemSchema.parse({
    id: "article-pack-item",
    source: "test",
    source_event_id: "url:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    title: "Agent Harnesses at Anthropic",
    workflow: "article",
    payload: articleFixture,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

describe("Article workflow pack", () => {
  it("registers an immutable direct Article pack with protected Obsidian publication", () => {
    const item = articleWorkItem();

    expect(workflowPack("article")).toBe(ARTICLE_WORKFLOW_PACK);
    expect(ARTICLE_WORKFLOW_PACK).toMatchObject({
      definitionVersion: "1.0.0",
      contextSources: ["captured_article", "selected_wiki_pages", "publication_policy"],
      executorCapabilities: ["article_writing", "obsidian_manifest"],
      protectedActions: ["obsidian.publish"],
      gates: { plan: "not_required", output: "required", protectedActions: "required" },
    });
    expect(workflowPackForDefinition("article", ARTICLE_WORKFLOW_V1.version))
      .toBe(ARTICLE_WORKFLOW_PACK);
    expect(Object.isFrozen(ARTICLE_WORKFLOW_PACK)).toBe(true);
    expect(item.workflow).toBe("article");
  });

  it("rejects undeclared Article payload fields", () => {
    expect(articlePayloadSchema.safeParse(articleFixture).success).toBe(true);
    expect(articlePayloadSchema.safeParse({ ...articleFixture, authorization: "secret" }).success)
      .toBe(false);
  });
});

describe("workflow pack contract hashing", () => {
  it.each([
    CODING_WORKFLOW_PACK,
    PRESENTATION_WORKFLOW_PACK,
    workflowPack("strategy")!,
    ARTICLE_WORKFLOW_PACK,
  ])("binds $workflowId runtime schema into the frozen contract hash", (pack) => {
    const { contractHash, resultSchema: _resultSchema, resultContractFingerprint, ...declaration } = pack;
    const expected = workflowPackContractHash(declaration, resultContractFingerprint);

    expect(contractHash).toBe(expected);
  });

  it("binds Meeting refinements and Article manifest grammar into semantic contract hashes", () => {
    const changedMeetingFingerprint = resultContractFingerprint({
      ...MEETING_RESULT_CONTRACT_DESCRIPTOR,
      refinements: [],
    });
    const changedArticleFingerprint = resultContractFingerprint({
      ...ARTICLE_RESULT_CONTRACT_DESCRIPTOR,
      grammar: {
        ...ARTICLE_RESULT_CONTRACT_DESCRIPTOR.grammar,
        endDelimiter: "</changed-publication-manifest>",
      },
    });
    const {
      contractHash: _meetingHash,
      resultSchema: _meetingSchema,
      resultContractFingerprint: _meetingFingerprint,
      ...meetingDeclaration
    } = MEETING_FOLLOWUP_WORKFLOW_PACK;
    const {
      contractHash: _articleHash,
      resultSchema: _articleSchema,
      resultContractFingerprint: _articleFingerprint,
      ...articleDeclaration
    } = ARTICLE_WORKFLOW_PACK;

    expect(changedMeetingFingerprint).not.toBe(MEETING_FOLLOWUP_WORKFLOW_PACK.resultContractFingerprint);
    expect(workflowPackContractHash(meetingDeclaration, changedMeetingFingerprint))
      .not.toBe(MEETING_FOLLOWUP_WORKFLOW_PACK.contractHash);
    expect(changedArticleFingerprint).not.toBe(ARTICLE_WORKFLOW_PACK.resultContractFingerprint);
    expect(workflowPackContractHash(articleDeclaration, changedArticleFingerprint))
      .not.toBe(ARTICLE_WORKFLOW_PACK.contractHash);
  });

  it("selects only the runtime parser registered for the frozen semantic contract", () => {
    expect(() => parseWorkflowPackResult({
      ...MEETING_FOLLOWUP_WORKFLOW_PACK,
      resultContractFingerprint: "0".repeat(64),
    }, JSON.stringify(fixtureMeetingResult))).toThrow(/semantic result contract/i);
    expect(() => parseArticleAgentOutputForContract(
      ARTICLE_RESULT_CONTRACT_VERSION,
      "0".repeat(64),
      "output",
      `url:${"a".repeat(64)}`,
      "wiki/sources/article.md",
    )).toThrow(/semantic result contract/i);
    expect(ARTICLE_WORKFLOW_PACK.resultContractVersion).toBe(ARTICLE_RESULT_CONTRACT_VERSION);
  });

  it("rejects workflow-specific capability, gate, and protected-action declarations", () => {
    const { contractHash: _contractHash, resultSchema: _resultSchema, ...articleContract } = ARTICLE_WORKFLOW_PACK;

    expect(workflowPackSchema.safeParse({
      ...articleContract,
      executorCapabilities: ["article_writing"],
    }).success).toBe(false);
    expect(workflowPackSchema.safeParse({
      ...articleContract,
      protectedActions: [],
    }).success).toBe(false);
    expect(workflowPackSchema.safeParse({
      ...articleContract,
      gates: { ...articleContract.gates, plan: "required" },
    }).success).toBe(false);
  });

  it.each([
    {
      label: "gates",
      definition: {
        ...ARTICLE_WORKFLOW_V1,
        policy: {
          ...ARTICLE_WORKFLOW_V1.policy!,
          gates: { ...ARTICLE_WORKFLOW_V1.policy!.gates, output: "not_required" as const },
        },
      },
    },
    {
      label: "limits",
      definition: {
        ...ARTICLE_WORKFLOW_V1,
        policy: {
          ...ARTICLE_WORKFLOW_V1.policy!,
          limits: { ...ARTICLE_WORKFLOW_V1.policy!.limits, outputRevisions: 3 },
        },
      },
    },
    {
      label: "executor capabilities",
      definition: {
        ...ARTICLE_WORKFLOW_V1,
        policy: {
          ...ARTICLE_WORKFLOW_V1.policy!,
          roles: { executor: { selectors: [{ capability: "article_writing" }] } },
        },
      },
    },
    {
      label: "default topology",
      definition: {
        ...ARTICLE_WORKFLOW_V1,
        policy: { ...ARTICLE_WORKFLOW_V1.policy!, defaultMode: "deliberate" as const },
      },
    },
  ])("rejects a pack declaration that disagrees with definition $label", ({ definition }) => {
    expect(() => assertWorkflowPackDefinitionContract(
      ARTICLE_WORKFLOW_PACK,
      definition as WorkflowDefinition,
    )).toThrow(/workflow pack declaration/i);
  });

  it.each([
    [PRESENTATION_WORKFLOW_PACK, PRESENTATION_WORKFLOW_V1],
    [STRATEGY_WORKFLOW_PACK, STRATEGY_WORKFLOW_V1],
  ] as const)("rejects $workflowId planning and ordered stage topology drift", (pack, definition) => {
    const policy = definition.policy!;
    const mutations: WorkflowDefinition[] = [
      {
        ...definition,
        policy: {
          ...policy,
          planning: { ...policy.planning, selectors: [{ capability: "changed-planning" }] },
        },
      },
      {
        ...definition,
        policy: { ...policy, planning: { ...policy.planning, count: 1 } },
      },
      {
        ...definition,
        policy: {
          ...policy,
          planning: { count: policy.planning.count, selectors: policy.planning.selectors },
        },
      },
      {
        ...definition,
        policy: {
          ...policy,
          roles: {
            ...policy.roles,
            synthesizer: { selectors: [{ capability: "changed-synthesis" }] },
          },
        },
      },
      {
        ...definition,
        policy: { ...policy, roles: { executor: policy.roles.executor } },
      },
      {
        ...definition,
        stages: [definition.stages[1]!, definition.stages[0]!, ...definition.stages.slice(2)],
      },
      {
        ...definition,
        stages: definition.stages.map((stage) => (
          stage.key === "execute" ? { ...stage, kind: "deterministic" as const } : stage
        )),
      },
    ];

    for (const mutation of mutations) {
      expect(() => assertWorkflowPackDefinitionContract(pack, mutation))
        .toThrow(/workflow pack declaration/i);
    }

    expect(pack).toMatchObject({
      planning: {
        count: 2,
        selectorCapabilities: ["planning"],
        diversityGroup: "provider_family",
        synthesizerCapabilities: ["synthesis"],
      },
      stages: [
        { key: "prepare", kind: "deterministic" },
        { key: "plan", kind: "agent" },
        { key: "synthesis", kind: "agent" },
        { key: "plan_review", kind: "human_gate" },
        { key: "execute", kind: "agent" },
        { key: "review", kind: "human_gate" },
      ],
      completionGate: "review",
    });
    const {
      contractHash: _contractHash,
      resultSchema: _resultSchema,
      resultContractFingerprint: semanticFingerprint,
      ...declaration
    } = pack;
    expect(workflowPackContractHash({
      ...declaration,
      planning: { ...declaration.planning, count: 1 },
    }, semanticFingerprint)).not.toBe(pack.contractHash);
  });
});

describe("workflow pack payload discrimination", () => {
  it.each([
    ["coding", payload],
    ["slack_task", slackPayload],
    ["meeting_followup", meetingPayload],
    ["presentation", presentationPayload],
    ["strategy", strategyPayload],
    ["article", articleFixture],
  ] as const)("classifies a valid %s pack payload with an unknown field as invalid", (workflow, packPayload) => {
    expect(classifyWorkflowPackPayload(workflow, { ...packPayload, unknown_field: true }))
      .toBe("invalid");
  });

  it.each(["instructions", "prompt", "text"] as const)(
    "keeps an exact Coding %s payload unversioned and rejects an extra field",
    (key) => {
      const directory = mkdtempSync(join(tmpdir(), "agentos-legacy-coding-"));
      const database = openDatabase(join(directory, "agentos.sqlite"));
      const repository = new AgentRepository(database);
      const legacyPayload = { [key]: "Legacy coding request" };
      try {
        expect(classifyWorkflowPackPayload("coding", legacyPayload)).toBe("legacy");
        expect(classifyWorkflowPackPayload("coding", { ...legacyPayload, unknown_field: true }))
          .toBe("invalid");
        const item = repository.ingest({
          source: "test",
          source_event_id: `legacy-coding-${key}`,
          title: "Legacy Coding request",
          workflow: "coding",
          payload: legacyPayload,
          requested_engine: "fake",
        });
        repository.transition(item.id, "ready");
        expect(repository.claimNext({ engine: "fake" })?.run).toMatchObject({
          workflowId: undefined,
          workflowVersion: undefined,
        });
      } finally {
        database.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("keeps the exact legacy Slack payload on the legacy path", () => {
    expect(classifyWorkflowPackPayload("slack_task", { channel: "C123", text: "Legacy Slack request" }))
      .toBe("legacy");
  });

  it.each([
    ["slack_task", legacySlackEnvelope.payload],
    ["meeting_followup", legacyMeetingEnvelope.payload],
  ] as const)("keeps the exact historical %s intake fixture unversioned and rejects extras", (workflow, legacyPayload) => {
    const directory = mkdtempSync(join(tmpdir(), `agentos-legacy-${workflow}-`));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const repository = new AgentRepository(database);
    try {
      expect(classifyWorkflowPackPayload(workflow, legacyPayload)).toBe("legacy");
      expect(classifyWorkflowPackPayload(workflow, { ...legacyPayload, unknown_field: true }))
        .toBe("invalid");
      const item = repository.ingest({
        source: "test",
        source_event_id: `legacy-${workflow}`,
        title: `Legacy ${workflow} request`,
        workflow,
        payload: legacyPayload,
        requested_engine: "fake",
      });
      repository.transition(item.id, "ready");
      expect(repository.claimNext({ engine: "fake" })?.run).toMatchObject({
        workflowId: undefined,
        workflowVersion: undefined,
      });
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["slack_task", legacySlackEnvelope.payload],
    ["meeting_followup", legacyMeetingEnvelope.payload],
  ] as const)("blocks a historical %s payload with an extra field and advances FIFO", (workflow, legacyPayload) => {
    const directory = mkdtempSync(join(tmpdir(), `agentos-invalid-legacy-${workflow}-`));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const repository = new AgentRepository(database);
    try {
      const invalid = repository.ingest({
        source: "test",
        source_event_id: `invalid-legacy-${workflow}`,
        title: `Invalid legacy ${workflow} request`,
        workflow,
        payload: { ...legacyPayload, unknown_field: true },
        requested_engine: "fake",
      });
      repository.transition(invalid.id, "ready");
      database.prepare("UPDATE work_items SET created_at = ? WHERE id = ?")
        .run("2026-08-12T00:00:00.000Z", invalid.id);
      const valid = repository.ingest({
        source: "test",
        source_event_id: `valid-after-${workflow}`,
        title: "Valid item after invalid legacy payload",
        workflow: "general",
        mode: "direct",
        payload: { prompt: "Continue FIFO" },
        requested_engine: "fake",
      });
      repository.transition(valid.id, "ready");

      expect(repository.claimNext({ engine: "fake" })?.workItem.id).toBe(valid.id);
      expect(repository.getWorkItem(invalid.id)?.state).toBe("blocked");
      expect(repository.listRuns(invalid.id)).toEqual([]);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed historical Meeting URL and date fields", () => {
    expect(classifyWorkflowPackPayload("meeting_followup", {
      ...legacyMeetingEnvelope.payload,
      notes_document_url: "not-a-url",
    })).toBe("invalid");
    expect(classifyWorkflowPackPayload("meeting_followup", {
      ...legacyMeetingEnvelope.payload,
      ended_at: "not-a-date",
    })).toBe("invalid");
  });
});

describe("Coding workflow pack", () => {
  it("registers the immutable coding pack with the coding executor capability", () => {
    expect(workflowPack("coding")).toBe(CODING_WORKFLOW_PACK);
    expect(CODING_WORKFLOW_PACK.definitionVersion).toBe("4.0.0");
    expect(CODING_WORKFLOW_PACK.executorCapabilities).toEqual(["coding"]);
    expect(Object.isFrozen(CODING_WORKFLOW_PACK)).toBe(true);
    expect(CODING_WORKFLOW_PACK).toMatchObject({
      contextSources: ["repository_id", "base_ref", "repository", "relevant_specs", "approved_plan"],
      protectedActions: ["git.apply"],
      rolePrompts: { planner: expect.any(String), executor: expect.any(String), direct: expect.any(String) },
      gates: { plan: "required", output: "required", protectedActions: "required" },
      limits: { clarificationRounds: 3, planRevisions: 2, outputRevisions: 2 },
    });
  });

  it("includes the strict Coding result contract in planner and executor prompts", () => {
    const item = codingWorkItem();
    const expected = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';

    expect(buildPlanningPrompt({
      workItem: item, mode: "plan", role: "planner", workflowPack: CODING_WORKFLOW_PACK,
    })).toContain(expected);
    expect(buildExecutionPrompt({
      workItem: item,
      role: "executor",
      approvedPlan: "# Approved plan",
      workflowPack: CODING_WORKFLOW_PACK,
    })).toContain(expected);
    expect(CODING_WORKFLOW_PACK.rolePrompts.executor).toContain("AgentOS-provided worktree");
    expect(CODING_WORKFLOW_PACK.rolePrompts.executor).toContain("Do not commit, switch branches, rewrite history, edit Git configuration, push, or use repository MCP configuration.");
  });

  it("resolves completed Coding 3.0.0 runs with their stored contract", () => {
    const item = codingWorkItem();
    const expected = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';

    expect(buildPlanningPrompt({ workItem: item, mode: "plan", role: "planner" })).not.toContain(expected);
    expect(buildExecutionPrompt({
      workItem: item, role: "executor", approvedPlan: "# Historical approved plan",
    })).not.toContain(expected);
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V1.version)).toBeUndefined();
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V2.version)).toBeUndefined();
    const persistedCompletedRun = { workflowId: "coding", workflowVersion: "3.0.0" } as const;
    const resolved = workflowPackForDefinition(
      persistedCompletedRun.workflowId,
      persistedCompletedRun.workflowVersion,
    );

    expect(resolved).toBe(CODING_WORKFLOW_PACK_V3);
    expect(resolved).not.toBe(CODING_WORKFLOW_PACK);
    expect(resolved).toMatchObject({
      definitionVersion: "3.0.0",
      contextSources: ["repository", "relevant_specs", "approved_plan"],
      protectedActions: [],
      resultContractVersion: "coding-result@1",
      rolePrompts: {
        executor: `Execute only the approved plan and repository boundary. The completed output must use exactly ${expected}.`,
      },
    });
    expect(resolved?.contractHash).toBe("cf351ee9b191844c7de581fcb8a9bf4afdc1158569e4d225e273e7356f7abd27");
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V4.version)).toBe(CODING_WORKFLOW_PACK);
  });

  it("requires immutable repository execution coordinates for new Coding intake", () => {
    expect(classifyWorkflowPackPayload("coding", payload)).toBe("pack");
    expect(classifyWorkflowPackPayload("coding", { ...payload, base_ref: "" })).toBe("invalid");
  });

  it.each(["workflow_default", "direct", "plan", "deliberate"] as const)(
    "assigns new Coding %s intake to the V4 contract",
    (mode) => {
      const directory = mkdtempSync(join(tmpdir(), "agentos-coding-v4-"));
      const database = openDatabase(join(directory, "agentos.sqlite"));
      const repository = new AgentRepository(database);
      try {
        const item = repository.ingest({
          source: "test",
          source_event_id: `coding-v4-${mode}`,
          title: "Coding V4 intake",
          workflow: "coding",
          mode,
          payload,
          requested_engine: "fake",
        });
        repository.transition(item.id, "ready");
        expect(repository.claimNext({ engine: "fake" })?.run).toMatchObject({
          workflowId: "coding",
          workflowVersion: "4.0.0",
        });
      } finally {
        database.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects a substituted canonical manifest when its recorded artifact hash does not match", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-workflow-pack-"));
    const item = codingWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => value,
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const substituted = JSON.parse(readFileSync(prepared.manifestPath, "utf8"));
      substituted.prompt = substituted.prompt.replace("agentos/services/greeting", "other/repository");
      substituted.prompt_sha256 = "1".repeat(64);
      substituted.prompt_sha256 = await import("node:crypto").then(({ createHash }) => createHash("sha256").update(substituted.prompt).digest("hex"));
      chmodSync(prepared.manifestPath, 0o600);
      writeFileSync(prepared.manifestPath, `${JSON.stringify(substituted, null, 2)}\n`, "utf8");
      chmodSync(prepared.manifestPath, 0o400);

      expect(() => loadWorkflowPackContext(item, directory, {
        listArtifacts: () => [{ path: prepared.manifestPath, metadata: { sha256: prepared.manifestSha256 } }],
      })).toThrow(/artifact hash/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("snapshots a bounded redacted approved repository boundary and reloads it", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-workflow-pack-"));
    const item = codingWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(secret, "[REDACTED]")),
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const reloaded = loadWorkflowPackContext(item, directory);

      expect(prepared.prompt).toContain("Approved repository boundary");
      expect(prepared.prompt).toContain("agentos/services/greeting Authorization: [REDACTED]");
      expect(prepared.prompt).not.toContain(secret);
      expect(reloaded).toEqual(prepared);
      const manifestText = readFileSync(prepared.manifestPath, "utf8");
      expect(manifestText).not.toContain(secret);
      expect(JSON.parse(manifestText)).toMatchObject({
        pack_contract_sha256: CODING_WORKFLOW_PACK.contractHash,
        result_contract_version: CODING_WORKFLOW_PACK.resultContractVersion,
        result_contract_sha256: CODING_WORKFLOW_PACK.resultContractFingerprint,
      });
      expect(statSync(prepared.manifestPath).mode & 0o777).toBe(0o400);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed or unknown Coding result fields", () => {
    expect(parseWorkflowPackResult(CODING_WORKFLOW_PACK, JSON.stringify({
      summary: "Completed.",
      changes: [],
      verification: [],
    }))).toMatchObject({ summary: "Completed." });
    expect(() => parseWorkflowPackResult(CODING_WORKFLOW_PACK, JSON.stringify({
      summary: "Completed.", changes: [], verification: [], unexpected: true,
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(CODING_WORKFLOW_PACK, "not json")).toThrow(/workflow pack result protocol/i);
  });
});

describe("Slack workflow pack", () => {
  it("registers the immutable direct Slack pack with its strict draft contract", () => {
    expect(workflowPack("slack_task")).toBe(SLACK_TASK_WORKFLOW_PACK);
    expect(SLACK_TASK_WORKFLOW_PACK.definitionVersion).toBe("1.0.0");
    expect(SLACK_TASK_WORKFLOW_PACK.contextSources).toEqual([
      "work_item",
      "slack_thread",
      "channel_policy",
    ]);
    expect(SLACK_TASK_WORKFLOW_PACK.executorCapabilities).toEqual(["slack_draft"]);
    expect(SLACK_TASK_WORKFLOW_PACK.protectedActions).toEqual(["slack.post"]);
    expect(SLACK_TASK_WORKFLOW_PACK.resultArtifactKind).toBe("slack.draft");
    expect(SLACK_TASK_WORKFLOW_PACK.gates).toEqual({
      plan: "not_required", output: "required", protectedActions: "required",
    });
    expect(Object.isFrozen(SLACK_TASK_WORKFLOW_PACK)).toBe(true);
    expect(workflowPackForDefinition("slack_task", SLACK_TASK_WORKFLOW_V1.version))
      .toBe(SLACK_TASK_WORKFLOW_PACK);
  });

  it("captures redacted Slack thread and channel policy in the direct prompt", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-slack-pack-"));
    const item = slackWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(slackToken, "[REDACTED]")),
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const prompt = buildExecutionPrompt({
        workItem: item,
        role: "executor",
        approvedPlan: "Direct execution; produce a reviewable Slack candidate only.",
        workflowPack: SLACK_TASK_WORKFLOW_PACK,
        workflowContext: prepared.prompt,
        sensitiveValues: [slackToken],
      });

      expect(prompt).toContain("Can we share the rollout timing? [REDACTED]");
      expect(prompt).toContain("#launch-updates");
      expect(prompt).not.toContain(slackToken);
      expect(loadWorkflowPackContext(item, directory)).toEqual(prepared);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed Slack curation decisions", () => {
    expect(parseWorkflowPackResult(SLACK_TASK_WORKFLOW_PACK, JSON.stringify(fixtureSlackResult)))
      .toMatchObject({ curation: { decision: "hold" } });
    expect(() => parseWorkflowPackResult(SLACK_TASK_WORKFLOW_PACK, JSON.stringify({
      draft: "Rollout remains on track.",
      channel: "#launch-updates",
      thread_ts: null,
      curation: { decision: "send", reason: "Invalid decision." },
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(SLACK_TASK_WORKFLOW_PACK, JSON.stringify({
      draft: "Rollout remains on track.",
      channel: "#launch-updates",
      thread_ts: null,
      curation: { decision: "hold", reason: "Awaiting reviewer approval." },
      unexpected: true,
    }))).toThrow(/workflow pack result protocol/i);
  });
});

describe("Meeting follow-up workflow pack", () => {
  it("registers an immutable direct pack with ordered transcript context and review-only output", () => {
    expect(workflowPack("meeting_followup")).toBe(MEETING_FOLLOWUP_WORKFLOW_PACK);
    expect(MEETING_FOLLOWUP_WORKFLOW_PACK.contextSources).toEqual([
      "work_item",
      "meeting_transcript",
      "attendees",
      "linked_material",
    ]);
    expect(MEETING_FOLLOWUP_WORKFLOW_PACK.executorCapabilities).toEqual(["meeting_followup"]);
    expect(MEETING_FOLLOWUP_WORKFLOW_PACK.protectedActions).toEqual([
      "email.send",
      "calendar.write",
      "task.create",
      "chat.post",
    ]);
    expect(MEETING_FOLLOWUP_WORKFLOW_PACK.resultArtifactKind).toBe("meeting.follow_up");
    expect(MEETING_FOLLOWUP_WORKFLOW_PACK.gates).toEqual({
      plan: "not_required", output: "required", protectedActions: "required",
    });
    expect(Object.isFrozen(MEETING_FOLLOWUP_WORKFLOW_PACK)).toBe(true);
    expect(workflowPackForDefinition("meeting_followup", MEETING_FOLLOWUP_WORKFLOW_V1.version))
      .toBe(MEETING_FOLLOWUP_WORKFLOW_PACK);
  });

  it("redacts deterministic attendee metadata before snapshotting provenance and prompting", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-meeting-pack-"));
    const item = meetingWorkItem();
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const realRepository = new AgentRepository(database);
    const repository = {
      sanitizeForPersistence: realRepository.sanitizeForPersistence.bind(realRepository),
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const prompt = buildExecutionPrompt({
        workItem: item,
        role: "executor",
        approvedPlan: "Direct execution; produce a reviewable follow-up only.",
        workflowPack: MEETING_FOLLOWUP_WORKFLOW_PACK,
        workflowContext: prepared.prompt,
      });

      expect(prompt.indexOf("## Work item")).toBeLessThan(prompt.indexOf("## Meeting transcript"));
      expect(prompt.indexOf("## Meeting transcript")).toBeLessThan(prompt.indexOf("## Attendees"));
      expect(prompt.indexOf("## Attendees")).toBeLessThan(prompt.indexOf("## Linked material"));
      expect(prompt).toContain("Maya <[REDACTED]>");
      expect(prompt).not.toContain("maya@example.com");
      expect(prompt).not.toContain("jon@example.com");
      const manifest = JSON.parse(readFileSync(prepared.manifestPath, "utf8")) as {
        sources: Array<{ source: string; sha256: string }>;
      };
      expect(JSON.stringify(manifest)).not.toContain("maya@example.com");
      expect(JSON.stringify(manifest)).not.toContain("jon@example.com");
      expect(manifest.sources.map(({ source }) => source)).toEqual([
        "work_item", "meeting_transcript", "attendees", "linked_material",
      ]);
      expect(manifest.sources[1]?.sha256).toBe(createHash("sha256").update(JSON.stringify([{
        timestamp: "2026-08-12T14:00:00.000Z",
        speaker: { name: "Maya", email: "[REDACTED]" },
        text: "Release remains on track; Maya will publish the checklist by Friday.",
      }])).digest("hex"));
      expect(loadWorkflowPackContext(item, directory)).toEqual(prepared);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("encodes the strict Meeting result shape in the execution envelope", () => {
    const prompt = buildExecutionPrompt({
      workItem: meetingWorkItem(),
      role: "executor",
      approvedPlan: "Direct execution; produce a reviewable follow-up only.",
      workflowPack: MEETING_FOLLOWUP_WORKFLOW_PACK,
    });

    expect(prompt).toContain(`For completion: {"status":"completed","output":${JSON.stringify(MEETING_FOLLOWUP_RESULT_SHAPE)},"artifacts":[]}`);
    expect(prompt).toContain("The completed output must use exactly this inner JSON shape:");
    expect(prompt).not.toContain('For completion: {"status":"completed","output":"<final output>","artifacts":[]}');
  });

  it("rejects duplicate or malformed action items", () => {
    expect(parseWorkflowPackResult(MEETING_FOLLOWUP_WORKFLOW_PACK, JSON.stringify(fixtureMeetingResult)))
      .toMatchObject({ summary: "The launch remains on track pending checklist publication." });
    expect(() => parseWorkflowPackResult(MEETING_FOLLOWUP_WORKFLOW_PACK, JSON.stringify({
      ...fixtureMeetingResult,
      action_items: [
        { owner: "Maya", task: "Publish the launch checklist.", due: "Friday" },
        { owner: "Maya", task: "Publish the launch checklist.", due: "Friday" },
      ],
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(MEETING_FOLLOWUP_WORKFLOW_PACK, JSON.stringify({
      ...fixtureMeetingResult,
      action_items: [{ owner: "Maya", task: "Publish the launch checklist." }],
    }))).toThrow(/workflow pack result protocol/i);
  });
});

describe("Presentation workflow pack", () => {
  it("registers the immutable deliberate deck-spec pack with strict slides", () => {
    expect(workflowPack("presentation")).toBe(PRESENTATION_WORKFLOW_PACK);
    expect(PRESENTATION_WORKFLOW_PACK).toMatchObject({
      definitionVersion: "1.0.0",
      contextSources: ["work_item", "source_material", "brand_guidance"],
      executorCapabilities: ["presentation"],
      protectedActions: [],
      resultArtifactKind: "presentation.deck_spec",
      gates: { plan: "required", output: "required", protectedActions: "required" },
    });
    expect(workflowPackForDefinition("presentation", PRESENTATION_WORKFLOW_V1.version))
      .toBe(PRESENTATION_WORKFLOW_PACK);
    expect(Object.isFrozen(PRESENTATION_WORKFLOW_PACK)).toBe(true);

    const prompt = buildExecutionPrompt({
      workItem: presentationWorkItem(),
      role: "executor",
      approvedPlan: "# Approved deck narrative",
      workflowPack: PRESENTATION_WORKFLOW_PACK,
    });
    const plannerPrompt = buildPlanningPrompt({
      workItem: presentationWorkItem(),
      mode: "plan",
      role: "planner",
      workflowPack: PRESENTATION_WORKFLOW_PACK,
    });
    expect(prompt).toContain(PRESENTATION_RESULT_SHAPE);
    expect(prompt).toContain(
      `For completion: {"status":"completed","output":${JSON.stringify(PRESENTATION_RESULT_SHAPE)},"artifacts":[]}`,
    );
    expect(prompt).not.toContain('For completion: {"status":"completed","output":"<final output>","artifacts":[]}');
    expect(plannerPrompt).toContain('{\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}');
    expect(plannerPrompt).not.toContain(PRESENTATION_RESULT_SHAPE);
    expect(parseWorkflowPackResult(PRESENTATION_WORKFLOW_PACK, JSON.stringify(fixturePresentationResult)))
      .toMatchObject({ title: "Launch Strategy" });
    expect(() => parseWorkflowPackResult(PRESENTATION_WORKFLOW_PACK, JSON.stringify({
      ...fixturePresentationResult,
      slides: [],
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(PRESENTATION_WORKFLOW_PACK, JSON.stringify({
      ...fixturePresentationResult,
      unexpected: true,
    }))).toThrow(/workflow pack result protocol/i);
  });
});

describe("Strategy workflow pack", () => {
  it("registers an immutable deliberate memo pack with a strict recommendation contract", () => {
    const pack = workflowPack("strategy");

    expect(pack).toMatchObject({
      definitionVersion: "1.0.0",
      contextSources: ["work_item", "objectives", "constraints", "evidence"],
      executorCapabilities: ["strategy"],
      protectedActions: [],
      resultArtifactKind: "strategy.memo",
      gates: { plan: "required", output: "required", protectedActions: "required" },
    });
    expect(Object.isFrozen(pack)).toBe(true);

    const strategyPack = pack!;
    const executionPrompt = buildExecutionPrompt({
      workItem: strategyWorkItem(),
      role: "executor",
      approvedPlan: "# Approved strategy plan",
      workflowPack: strategyPack,
    });
    const plannerPrompt = buildPlanningPrompt({
      workItem: strategyWorkItem(),
      mode: "plan",
      role: "planner",
      workflowPack: strategyPack,
    });
    const synthesisPrompt = buildSynthesisPrompt({
      workItem: strategyWorkItem(),
      role: "synthesizer",
      candidates: [
        { label: "Candidate planner-a", plan: "# Candidate A\nStage the migration." },
        { label: "Candidate planner-b", plan: "# Candidate B\nDelay until readiness is proven." },
      ],
    });
    expect(executionPrompt).toContain(STRATEGY_RESULT_SHAPE);
    expect(executionPrompt).toContain(
      `For completion: {"status":"completed","output":${JSON.stringify(STRATEGY_RESULT_SHAPE)},"artifacts":[]}`,
    );
    expect(executionPrompt).not.toContain('For completion: {"status":"completed","output":"<final output>","artifacts":[]}');
    expect(executionPrompt).toContain("Do not take, request, or dispatch any external action.");
    expect(plannerPrompt).toContain('{\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}');
    expect(plannerPrompt).not.toContain(STRATEGY_RESULT_SHAPE);
    expect(synthesisPrompt).toContain("# Candidate A\nStage the migration.");
    expect(synthesisPrompt).toContain("# Candidate B\nDelay until readiness is proven.");
    expect(parseWorkflowPackResult(strategyPack, JSON.stringify(fixtureStrategyResult)))
      .toMatchObject({ recommendation: "Launch in September with a staged migration and weekly risk review." });
    expect(() => parseWorkflowPackResult(strategyPack, JSON.stringify({
      ...fixtureStrategyResult,
      next_steps: [],
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(strategyPack, JSON.stringify({
      ...fixtureStrategyResult,
      options: [{ name: "Staged September launch", tradeoffs: [] }],
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(strategyPack, JSON.stringify({
      ...fixtureStrategyResult,
      unexpected: true,
    }))).toThrow(/workflow pack result protocol/i);
  });

  it("registers strategy execution on built-in executor profiles", () => {
    expect(AGENT_PROFILES.filter(({ id }) => ["fake", "codex_local", "claude_local"].includes(id)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "fake", capabilities: expect.arrayContaining(["strategy"]) }),
        expect.objectContaining({ id: "codex_local", capabilities: expect.arrayContaining(["strategy"]) }),
        expect.objectContaining({ id: "claude_local", capabilities: expect.arrayContaining(["strategy"]) }),
      ]));
  });

  it("redacts frozen evidence before snapshotting strategy context", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-strategy-pack-"));
    const evidenceSecret = "strategy-evidence-secret";
    const item = strategyWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(evidenceSecret, "[REDACTED]")),
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    const itemWithSensitiveEvidence = {
      ...item,
      payload: { ...(item.payload as Record<string, unknown>), evidence: [`The source contains ${evidenceSecret}.`] },
    };
    try {
      const prepared = prepareWorkflowPackContext(itemWithSensitiveEvidence, directory, repository, "attempt-1");

      expect(prepared.prompt).toContain("The source contains [REDACTED].");
      expect(prepared.prompt).not.toContain(evidenceSecret);
      expect(readFileSync(prepared.manifestPath, "utf8")).not.toContain(evidenceSecret);
      expect(loadWorkflowPackContext(itemWithSensitiveEvidence, directory)).toEqual(prepared);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
