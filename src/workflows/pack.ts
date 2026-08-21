import { createHash } from "node:crypto";

import { z } from "zod";

import {
  ARTICLE_RESULT_CONTRACT_DESCRIPTOR,
  ARTICLE_RESULT_CONTRACT_VERSION,
} from "../article/manifest.js";

export const WORKFLOW_PACK_CONTEXT_LIMIT_BYTES = 120_000;
export const WORKFLOW_PACK_RESULT_LIMIT_BYTES = 1_048_576;

const sourceSchema = z.enum([
  "repository_id",
  "base_ref",
  "repository",
  "relevant_specs",
  "approved_plan",
  "work_item",
  "source_material",
  "brand_guidance",
  "slack_thread",
  "channel_policy",
  "meeting_transcript",
  "attendees",
  "linked_material",
  "objectives",
  "constraints",
  "evidence",
  "captured_article",
  "selected_wiki_pages",
  "publication_policy",
]);
const rolePromptSchema = z.strictObject({
  planner: z.string().trim().min(1),
  executor: z.string().trim().min(1),
  direct: z.string().trim().min(1),
});
const packGatesSchema = z.strictObject({
  plan: z.enum(["required", "not_required"]),
  output: z.literal("required"),
  protectedActions: z.literal("required"),
});
const packLimitsSchema = z.strictObject({
  clarificationRounds: z.literal(3),
  planRevisions: z.literal(2),
  outputRevisions: z.literal(2),
  contextBytes: z.literal(WORKFLOW_PACK_CONTEXT_LIMIT_BYTES),
  resultBytes: z.literal(WORKFLOW_PACK_RESULT_LIMIT_BYTES),
});
const directPlanningSchema = z.strictObject({
  count: z.literal(1),
  selectorCapabilities: z.tuple([z.literal("planning")]),
  diversityGroup: z.null(),
  synthesizerCapabilities: z.tuple([]),
});
const deliberatePlanningSchema = z.strictObject({
  count: z.literal(2),
  selectorCapabilities: z.tuple([z.literal("planning")]),
  diversityGroup: z.literal("provider_family"),
  synthesizerCapabilities: z.tuple([z.literal("synthesis")]),
});
const directStagesSchema = z.tuple([
  z.strictObject({ key: z.literal("prepare"), kind: z.literal("deterministic") }),
  z.strictObject({ key: z.literal("execute"), kind: z.literal("agent") }),
  z.strictObject({ key: z.literal("review"), kind: z.literal("human_gate") }),
]);
const deliberateStagesSchema = z.tuple([
  z.strictObject({ key: z.literal("prepare"), kind: z.literal("deterministic") }),
  z.strictObject({ key: z.literal("plan"), kind: z.literal("agent") }),
  z.strictObject({ key: z.literal("synthesis"), kind: z.literal("agent") }),
  z.strictObject({ key: z.literal("plan_review"), kind: z.literal("human_gate") }),
  z.strictObject({ key: z.literal("execute"), kind: z.literal("agent") }),
  z.strictObject({ key: z.literal("review"), kind: z.literal("human_gate") }),
]);
const DIRECT_PACK_STAGES = [
  { key: "prepare", kind: "deterministic" },
  { key: "execute", kind: "agent" },
  { key: "review", kind: "human_gate" },
] as const;
const DELIBERATE_PACK_STAGES = [
  { key: "prepare", kind: "deterministic" },
  { key: "plan", kind: "agent" },
  { key: "synthesis", kind: "agent" },
  { key: "plan_review", kind: "human_gate" },
  { key: "execute", kind: "agent" },
  { key: "review", kind: "human_gate" },
] as const;
const DIRECT_PACK_PLANNING = {
  count: 1,
  selectorCapabilities: ["planning"],
  diversityGroup: null,
  synthesizerCapabilities: [],
} as const;
const DELIBERATE_PACK_PLANNING = {
  count: 2,
  selectorCapabilities: ["planning"],
  diversityGroup: "provider_family",
  synthesizerCapabilities: ["synthesis"],
} as const;

export const CODING_RESULT_SHAPE = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';
export const SLACK_TASK_RESULT_SHAPE = '{"draft":"...","channel":"...","thread_ts":null|"...","curation":{"decision":"post|hold|discard","reason":"..."}}';
export const MEETING_FOLLOWUP_RESULT_SHAPE = '{"summary":"...","decisions":["..."],"action_items":[{"owner":"...","task":"...","due":"..."}],"follow_up_draft":"..."}';
export const PRESENTATION_RESULT_SHAPE = '{"title":"...","slides":[{"title":"...","body":["..."],"speaker_notes":"..."}],"review_checklist":["..."]}';
export const STRATEGY_RESULT_SHAPE = '{"recommendation":"...","options":[{"name":"...","tradeoffs":["..."]}],"assumptions":["..."],"next_steps":["..."]}';

const codingResultSchema = z.strictObject({
  summary: z.string().trim().min(1),
  changes: z.array(z.strictObject({
    path: z.string().trim().min(1),
    purpose: z.string().trim().min(1),
  })),
  verification: z.array(z.string().trim().min(1)),
});

const slackTaskResultSchema = z.strictObject({
  draft: z.string().trim().min(1),
  channel: z.string().trim().min(1),
  thread_ts: z.string().trim().min(1).nullable(),
  curation: z.strictObject({
    decision: z.enum(["post", "hold", "discard"]),
    reason: z.string().trim().min(1),
  }),
});

const meetingActionItemSchema = z.strictObject({
  owner: z.string().trim().min(1),
  task: z.string().trim().min(1),
  due: z.string().trim().min(1),
});

const meetingFollowupResultSchema = z.strictObject({
  summary: z.string().trim().min(1),
  decisions: z.array(z.string().trim().min(1)),
  action_items: z.array(meetingActionItemSchema).superRefine((items, context) => {
    const duplicates = new Set<string>();
    for (const [index, item] of items.entries()) {
      const key = `${item.owner}\u0000${item.task}\u0000${item.due}`;
      if (duplicates.has(key)) {
        context.addIssue({ code: "custom", message: "Duplicate meeting action item", path: [index] });
      }
      duplicates.add(key);
    }
  }),
  follow_up_draft: z.string().trim().min(1),
});

const presentationResultSchema = z.strictObject({
  title: z.string().trim().min(1),
  slides: z.array(z.strictObject({
    title: z.string().trim().min(1),
    body: z.array(z.string().trim().min(1)).min(1),
    speaker_notes: z.string().trim().min(1),
  })).min(1),
  review_checklist: z.array(z.string().trim().min(1)).min(1),
});

const strategyResultSchema = z.strictObject({
  recommendation: z.string().trim().min(1),
  options: z.array(z.strictObject({
    name: z.string().trim().min(1),
    tradeoffs: z.array(z.string().trim().min(1)).min(1),
  })).min(1),
  assumptions: z.array(z.string().trim().min(1)),
  next_steps: z.array(z.string().trim().min(1)).min(1),
});

const articleResultSchema = z.string().trim().min(1);

const workflowPackBaseSchema = z.strictObject({
  contextSources: z.array(sourceSchema).min(1),
  executorCapabilities: z.array(z.string().trim().min(1)).min(1),
  protectedActions: z.array(z.string().trim().min(1)),
  outputReview: z.literal("required"),
  resultArtifactKind: z.string().trim().min(1),
  defaultMode: z.enum(["direct", "plan", "deliberate"]),
  planning: z.strictObject({
    count: z.number().int().min(1),
    selectorCapabilities: z.array(z.string().trim().min(1)).min(1),
    diversityGroup: z.literal("provider_family").nullable(),
    synthesizerCapabilities: z.array(z.string().trim().min(1)),
  }),
  stages: z.array(z.strictObject({
    key: z.string().trim().min(1),
    kind: z.enum(["deterministic", "agent", "human_gate"]),
  })).min(1),
  completionGate: z.string().trim().min(1),
  resultContractVersion: z.string().trim().min(1),
  rolePrompts: rolePromptSchema,
  gates: packGatesSchema,
  limits: packLimitsSchema,
});

const codingWorkflowV3PackSchema = workflowPackBaseSchema.extend({
  workflowId: z.literal("coding"),
  definitionVersion: z.literal("3.0.0"),
  contextSources: z.tuple([z.literal("repository"), z.literal("relevant_specs"), z.literal("approved_plan")]),
  executorCapabilities: z.tuple([z.literal("coding")]),
  protectedActions: z.tuple([]),
  resultArtifactKind: z.literal("coding.result"),
  defaultMode: z.literal("plan"),
  planning: deliberatePlanningSchema,
  stages: deliberateStagesSchema,
  completionGate: z.literal("review"),
  resultContractVersion: z.literal("coding-result@1"),
  gates: packGatesSchema.extend({ plan: z.literal("required") }),
});

const codingWorkflowV4PackSchema = workflowPackBaseSchema.extend({
  workflowId: z.literal("coding"),
  definitionVersion: z.literal("4.0.0"),
  contextSources: z.tuple([
    z.literal("repository_id"), z.literal("base_ref"), z.literal("repository"),
    z.literal("relevant_specs"), z.literal("approved_plan"),
  ]),
  executorCapabilities: z.tuple([z.literal("coding")]),
  protectedActions: z.tuple([z.literal("git.apply")]),
  resultArtifactKind: z.literal("coding.result"),
  defaultMode: z.literal("plan"),
  planning: deliberatePlanningSchema,
  stages: deliberateStagesSchema,
  completionGate: z.literal("review"),
  resultContractVersion: z.literal("coding-result@1"),
  gates: packGatesSchema.extend({ plan: z.literal("required") }),
});

export const workflowPackSchema = z.union([
  codingWorkflowV3PackSchema,
  codingWorkflowV4PackSchema,
  workflowPackBaseSchema.extend({
    workflowId: z.literal("slack_task"),
    definitionVersion: z.literal("1.0.0"),
    contextSources: z.tuple([z.literal("work_item"), z.literal("slack_thread"), z.literal("channel_policy")]),
    executorCapabilities: z.tuple([z.literal("slack_draft")]),
    protectedActions: z.tuple([z.literal("slack.post")]),
    resultArtifactKind: z.literal("slack.draft"),
    defaultMode: z.literal("direct"),
    planning: directPlanningSchema,
    stages: directStagesSchema,
    completionGate: z.literal("review"),
    resultContractVersion: z.literal("slack-task-result@1"),
    gates: packGatesSchema.extend({ plan: z.literal("not_required") }),
  }),
  workflowPackBaseSchema.extend({
    workflowId: z.literal("meeting_followup"),
    definitionVersion: z.literal("1.0.0"),
    contextSources: z.tuple([
      z.literal("work_item"), z.literal("meeting_transcript"), z.literal("attendees"), z.literal("linked_material"),
    ]),
    executorCapabilities: z.tuple([z.literal("meeting_followup")]),
    protectedActions: z.tuple([
      z.literal("email.send"), z.literal("calendar.write"), z.literal("task.create"), z.literal("chat.post"),
    ]),
    resultArtifactKind: z.literal("meeting.follow_up"),
    defaultMode: z.literal("direct"),
    planning: directPlanningSchema,
    stages: directStagesSchema,
    completionGate: z.literal("review"),
    resultContractVersion: z.literal("meeting-followup-result@2"),
    gates: packGatesSchema.extend({ plan: z.literal("not_required") }),
  }),
  workflowPackBaseSchema.extend({
    workflowId: z.literal("presentation"),
    definitionVersion: z.literal("1.0.0"),
    contextSources: z.tuple([z.literal("work_item"), z.literal("source_material"), z.literal("brand_guidance")]),
    executorCapabilities: z.tuple([z.literal("presentation")]),
    protectedActions: z.tuple([]),
    resultArtifactKind: z.literal("presentation.deck_spec"),
    defaultMode: z.literal("deliberate"),
    planning: deliberatePlanningSchema,
    stages: deliberateStagesSchema,
    completionGate: z.literal("review"),
    resultContractVersion: z.literal("presentation-result@1"),
    gates: packGatesSchema.extend({ plan: z.literal("required") }),
  }),
  workflowPackBaseSchema.extend({
    workflowId: z.literal("strategy"),
    definitionVersion: z.literal("1.0.0"),
    contextSources: z.tuple([
      z.literal("work_item"), z.literal("objectives"), z.literal("constraints"), z.literal("evidence"),
    ]),
    executorCapabilities: z.tuple([z.literal("strategy")]),
    protectedActions: z.tuple([]),
    resultArtifactKind: z.literal("strategy.memo"),
    defaultMode: z.literal("deliberate"),
    planning: deliberatePlanningSchema,
    stages: deliberateStagesSchema,
    completionGate: z.literal("review"),
    resultContractVersion: z.literal("strategy-result@1"),
    gates: packGatesSchema.extend({ plan: z.literal("required") }),
  }),
  workflowPackBaseSchema.extend({
    workflowId: z.literal("article"),
    definitionVersion: z.literal("1.0.0"),
    contextSources: z.tuple([
      z.literal("captured_article"), z.literal("selected_wiki_pages"), z.literal("publication_policy"),
    ]),
    executorCapabilities: z.tuple([z.literal("article_writing"), z.literal("obsidian_manifest")]),
    protectedActions: z.tuple([z.literal("obsidian.publish")]),
    resultArtifactKind: z.literal("article.publication_manifest"),
    defaultMode: z.literal("direct"),
    planning: directPlanningSchema,
    stages: directStagesSchema,
    completionGate: z.literal("review"),
    resultContractVersion: z.literal(ARTICLE_RESULT_CONTRACT_VERSION),
    gates: packGatesSchema.extend({ plan: z.literal("not_required") }),
  }),
]);

export interface WorkflowPack {
  readonly workflowId: "coding" | "slack_task" | "meeting_followup" | "presentation" | "strategy" | "article";
  readonly definitionVersion: "4.0.0" | "3.0.0" | "1.0.0";
  readonly contextSources: readonly z.infer<typeof sourceSchema>[];
  readonly executorCapabilities: readonly string[];
  readonly protectedActions: readonly string[];
  readonly outputReview: "required";
  readonly resultArtifactKind: string;
  readonly defaultMode: "direct" | "plan" | "deliberate";
  readonly planning: {
    readonly count: number;
    readonly selectorCapabilities: readonly string[];
    readonly diversityGroup: "provider_family" | null;
    readonly synthesizerCapabilities: readonly string[];
  };
  readonly stages: readonly {
    readonly key: string;
    readonly kind: "deterministic" | "agent" | "human_gate";
  }[];
  readonly completionGate: string;
  readonly resultContractVersion: string;
  readonly resultContractFingerprint: string;
  readonly rolePrompts: Readonly<z.infer<typeof rolePromptSchema>>;
  readonly gates: Readonly<z.infer<typeof packGatesSchema>>;
  readonly limits: Readonly<z.infer<typeof packLimitsSchema>>;
  readonly contractHash: string;
  readonly resultSchema: z.ZodTypeAny;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

function schemaDescriptor(
  version: string,
  resultSchema: z.ZodTypeAny,
  refinements: readonly string[] = [],
) {
  return deepFreeze({
    version,
    runtimeSchema: z.toJSONSchema(resultSchema),
    refinements,
  });
}

const CODING_RESULT_CONTRACT_DESCRIPTOR = schemaDescriptor(
  "coding-result@1",
  codingResultSchema,
  ["all textual fields are non-empty after trimming", "objects reject unknown fields"],
);
const SLACK_TASK_RESULT_CONTRACT_DESCRIPTOR = schemaDescriptor(
  "slack-task-result@1",
  slackTaskResultSchema,
  ["all textual fields are non-empty after trimming", "objects reject unknown fields"],
);
export const MEETING_RESULT_CONTRACT_DESCRIPTOR = schemaDescriptor(
  "meeting-followup-result@2",
  meetingFollowupResultSchema,
  [
    "all textual fields are non-empty after trimming",
    "objects reject unknown fields",
    "action_items are unique by exact owner, task, and due tuple",
  ],
);
const PRESENTATION_RESULT_CONTRACT_DESCRIPTOR = schemaDescriptor(
  "presentation-result@1",
  presentationResultSchema,
  ["all textual fields are non-empty after trimming", "required arrays are non-empty", "objects reject unknown fields"],
);
const STRATEGY_RESULT_CONTRACT_DESCRIPTOR = schemaDescriptor(
  "strategy-result@1",
  strategyResultSchema,
  ["all textual fields are non-empty after trimming", "required arrays are non-empty", "objects reject unknown fields"],
);

export function resultContractFingerprint(descriptor: unknown): string {
  return createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
}

export function workflowPackContractHash(
  declaration: unknown,
  semanticResultContractFingerprint: string,
): string {
  return createHash("sha256").update(JSON.stringify({
    ...(declaration as Record<string, unknown>),
    resultContractFingerprint: semanticResultContractFingerprint,
  })).digest("hex");
}

const runtimeResultContracts = new Map<string, {
  readonly version: string;
  readonly schema: z.ZodTypeAny;
}>();

function packContract(
  input: unknown,
  resultSchema: z.ZodTypeAny,
  resultContractDescriptor: Readonly<{ version: string }>,
): WorkflowPack {
  const declaration = workflowPackSchema.parse(input);
  if (declaration.resultContractVersion !== resultContractDescriptor.version) {
    throw new Error(`Workflow pack ${declaration.workflowId} result contract version does not match its semantic descriptor`);
  }
  const semanticFingerprint = resultContractFingerprint(resultContractDescriptor);
  runtimeResultContracts.set(semanticFingerprint, {
    version: resultContractDescriptor.version,
    schema: resultSchema,
  });
  return deepFreeze({
    ...declaration,
    resultContractFingerprint: semanticFingerprint,
    contractHash: workflowPackContractHash(declaration, semanticFingerprint),
    resultSchema,
  }) as WorkflowPack;
}

export function workflowPackResultSchema(pack: WorkflowPack): z.ZodTypeAny {
  const contract = runtimeResultContracts.get(pack.resultContractFingerprint);
  if (contract === undefined || contract.version !== pack.resultContractVersion) {
    throw new Error(`Unknown workflow pack semantic result contract: ${pack.resultContractVersion}`);
  }
  return contract.schema;
}

const codingPackContractV3 = workflowPackSchema.parse({
  workflowId: "coding",
  definitionVersion: "3.0.0",
  contextSources: ["repository", "relevant_specs", "approved_plan"],
  executorCapabilities: ["coding"],
  protectedActions: [],
  outputReview: "required",
  resultArtifactKind: "coding.result",
  defaultMode: "plan",
  planning: DELIBERATE_PACK_PLANNING,
  stages: DELIBERATE_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: CODING_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: `Plan only within the approved repository boundary. The implementation completion must use ${CODING_RESULT_SHAPE}.`,
    executor: `Execute only the approved plan and repository boundary. The completed output must use exactly ${CODING_RESULT_SHAPE}.`,
    direct: `Execute only the approved repository boundary. The completed output must use exactly ${CODING_RESULT_SHAPE}.`,
  },
  gates: { plan: "required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const CODING_WORKFLOW_PACK_V3 = packContract(
  codingPackContractV3,
  codingResultSchema,
  CODING_RESULT_CONTRACT_DESCRIPTOR,
);

const codingPackContract = workflowPackSchema.parse({
  workflowId: "coding",
  definitionVersion: "4.0.0",
  contextSources: ["repository_id", "base_ref", "repository", "relevant_specs", "approved_plan"],
  executorCapabilities: ["coding"],
  protectedActions: ["git.apply"],
  outputReview: "required",
  resultArtifactKind: "coding.result",
  defaultMode: "plan",
  planning: DELIBERATE_PACK_PLANNING,
  stages: DELIBERATE_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: CODING_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: `Plan only within the approved repository boundary. The implementation completion must use ${CODING_RESULT_SHAPE}.`,
    executor: `Execute only in the AgentOS-provided worktree. Do not commit, switch branches, rewrite history, edit Git configuration, push, or use repository MCP configuration. The completed output must use exactly ${CODING_RESULT_SHAPE}.`,
    direct: `Execute only the approved repository boundary. The completed output must use exactly ${CODING_RESULT_SHAPE}.`,
  },
  gates: { plan: "required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const CODING_WORKFLOW_PACK = packContract(
  codingPackContract,
  codingResultSchema,
  CODING_RESULT_CONTRACT_DESCRIPTOR,
);

const slackTaskPackContract = workflowPackSchema.parse({
  workflowId: "slack_task",
  definitionVersion: "1.0.0",
  contextSources: ["work_item", "slack_thread", "channel_policy"],
  executorCapabilities: ["slack_draft"],
  protectedActions: ["slack.post"],
  outputReview: "required",
  resultArtifactKind: "slack.draft",
  defaultMode: "direct",
  planning: DIRECT_PACK_PLANNING,
  stages: DIRECT_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: SLACK_TASK_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: `Draft only a reviewable Slack candidate. The completed output must use exactly ${SLACK_TASK_RESULT_SHAPE}.`,
    executor: `Draft only a reviewable Slack candidate. Do not post or dispatch it. The completed output must use exactly ${SLACK_TASK_RESULT_SHAPE}.`,
    direct: `Draft only a reviewable Slack candidate. Do not post or dispatch it. The completed output must use exactly ${SLACK_TASK_RESULT_SHAPE}.`,
  },
  gates: { plan: "not_required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const SLACK_TASK_WORKFLOW_PACK = packContract(
  slackTaskPackContract,
  slackTaskResultSchema,
  SLACK_TASK_RESULT_CONTRACT_DESCRIPTOR,
);

const meetingFollowupPackContract = workflowPackSchema.parse({
  workflowId: "meeting_followup",
  definitionVersion: "1.0.0",
  contextSources: ["work_item", "meeting_transcript", "attendees", "linked_material"],
  executorCapabilities: ["meeting_followup"],
  protectedActions: ["email.send", "calendar.write", "task.create", "chat.post"],
  outputReview: "required",
  resultArtifactKind: "meeting.follow_up",
  defaultMode: "direct",
  planning: DIRECT_PACK_PLANNING,
  stages: DIRECT_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: MEETING_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: `Prepare a reviewable meeting follow-up only. Do not send, schedule, create, or post anything externally. The completed output must use exactly ${MEETING_FOLLOWUP_RESULT_SHAPE}.`,
    executor: `Prepare a reviewable meeting follow-up only. Do not send, schedule, create, or post anything externally. The completed output must use exactly ${MEETING_FOLLOWUP_RESULT_SHAPE}.`,
    direct: `Prepare a reviewable meeting follow-up only. Do not send, schedule, create, or post anything externally. The completed output must use exactly ${MEETING_FOLLOWUP_RESULT_SHAPE}.`,
  },
  gates: { plan: "not_required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const MEETING_FOLLOWUP_WORKFLOW_PACK = packContract(
  meetingFollowupPackContract,
  meetingFollowupResultSchema,
  MEETING_RESULT_CONTRACT_DESCRIPTOR,
);

const presentationPackContract = workflowPackSchema.parse({
  workflowId: "presentation",
  definitionVersion: "1.0.0",
  contextSources: ["work_item", "source_material", "brand_guidance"],
  executorCapabilities: ["presentation"],
  protectedActions: [],
  outputReview: "required",
  resultArtifactKind: "presentation.deck_spec",
  defaultMode: "deliberate",
  planning: DELIBERATE_PACK_PLANNING,
  stages: DELIBERATE_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: PRESENTATION_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: "Plan a structured presentation deck specification in the markdown plan. Use the required planning result envelope. Do not create slides or invoke Figma, Google Slides, PowerPoint, browser, or network capabilities.",
    executor: `Produce only a structured presentation deck specification. Do not create slides or invoke Figma, Google Slides, PowerPoint, browser, or network capabilities. The completed output must use exactly ${PRESENTATION_RESULT_SHAPE}.`,
    direct: `Produce only a structured presentation deck specification. Do not create slides or invoke Figma, Google Slides, PowerPoint, browser, or network capabilities. The completed output must use exactly ${PRESENTATION_RESULT_SHAPE}.`,
  },
  gates: { plan: "required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const PRESENTATION_WORKFLOW_PACK = packContract(
  presentationPackContract,
  presentationResultSchema,
  PRESENTATION_RESULT_CONTRACT_DESCRIPTOR,
);

const strategyPackContract = workflowPackSchema.parse({
  workflowId: "strategy",
  definitionVersion: "1.0.0",
  contextSources: ["work_item", "objectives", "constraints", "evidence"],
  executorCapabilities: ["strategy"],
  protectedActions: [],
  outputReview: "required",
  resultArtifactKind: "strategy.memo",
  defaultMode: "deliberate",
  planning: DELIBERATE_PACK_PLANNING,
  stages: DELIBERATE_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: STRATEGY_RESULT_CONTRACT_DESCRIPTOR.version,
  rolePrompts: {
    planner: "Prepare a reviewable strategy plan only. Do not take, request, or dispatch any external action. Use the required planning result envelope.",
    executor: `Produce a reviewable strategy memo only. Do not take, request, or dispatch any external action. The completed output must use exactly ${STRATEGY_RESULT_SHAPE}.`,
    direct: `Produce a reviewable strategy memo only. Do not take, request, or dispatch any external action. The completed output must use exactly ${STRATEGY_RESULT_SHAPE}.`,
  },
  gates: { plan: "required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const STRATEGY_WORKFLOW_PACK = packContract(
  strategyPackContract,
  strategyResultSchema,
  STRATEGY_RESULT_CONTRACT_DESCRIPTOR,
);

const articlePackContract = workflowPackSchema.parse({
  workflowId: "article",
  definitionVersion: "1.0.0",
  contextSources: ["captured_article", "selected_wiki_pages", "publication_policy"],
  executorCapabilities: ["article_writing", "obsidian_manifest"],
  protectedActions: ["obsidian.publish"],
  outputReview: "required",
  resultArtifactKind: "article.publication_manifest",
  defaultMode: "direct",
  planning: DIRECT_PACK_PLANNING,
  stages: DIRECT_PACK_STAGES,
  completionGate: "review",
  resultContractVersion: ARTICLE_RESULT_CONTRACT_VERSION,
  rolePrompts: {
    planner: "Prepare an Article publication proposal only. Preserve the immutable article context and do not publish.",
    executor: "Write only the requested Article result using the immutable context and exact publication-manifest instructions. Do not publish directly.",
    direct: "Write only the requested Article result using the immutable context and exact publication-manifest instructions. Do not publish directly.",
  },
  gates: { plan: "not_required", output: "required", protectedActions: "required" },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
    contextBytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    resultBytes: WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  },
});

export const ARTICLE_WORKFLOW_PACK = packContract(
  articlePackContract,
  articleResultSchema,
  ARTICLE_RESULT_CONTRACT_DESCRIPTOR,
);

export function workflowPack(workflowId: string): WorkflowPack | undefined {
  if (workflowId === "coding") return CODING_WORKFLOW_PACK;
  if (workflowId === "slack_task") return SLACK_TASK_WORKFLOW_PACK;
  if (workflowId === "meeting_followup") return MEETING_FOLLOWUP_WORKFLOW_PACK;
  if (workflowId === "presentation") return PRESENTATION_WORKFLOW_PACK;
  if (workflowId === "strategy") return STRATEGY_WORKFLOW_PACK;
  if (workflowId === "article") return ARTICLE_WORKFLOW_PACK;
  return undefined;
}

export function workflowPackForDefinition(
  workflowId: string | undefined,
  version: string | undefined,
): WorkflowPack | undefined {
  if (workflowId === "coding" && version === CODING_WORKFLOW_PACK_V3.definitionVersion) {
    return CODING_WORKFLOW_PACK_V3;
  }
  const pack = workflowId === undefined ? undefined : workflowPack(workflowId);
  return pack?.definitionVersion === version ? pack : undefined;
}
