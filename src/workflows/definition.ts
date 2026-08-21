import { z } from "zod";

const semanticVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const workflowStageSchema = z.object({
  key: z.string().trim().min(1),
  kind: z.enum(["deterministic", "agent", "human_gate"]),
  maxAttempts: z.number().int().min(1).max(100),
}).strict();

export const workflowModeSchema = z.enum([
  "workflow_default",
  "direct",
  "plan",
  "deliberate",
  "agent_selected",
  "plan_only",
]);

const selectorSchema = z.object({
  capability: z.string().trim().min(1),
}).strict();

const selectorSetSchema = z.object({
  selectors: z.array(selectorSchema).min(1),
}).strict();

export const workflowPolicySchema = z.object({
  defaultMode: workflowModeSchema.exclude(["workflow_default"]),
  planning: z.object({
    count: z.number().int().min(1).max(100),
    selectors: z.array(selectorSchema).min(1),
    diversityGroup: z.literal("provider_family").optional(),
  }).strict(),
  roles: z.object({
    executor: selectorSetSchema,
    synthesizer: selectorSetSchema.optional(),
  }).strict(),
  gates: z.object({
    plan: z.enum(["required", "not_required"]),
    output: z.enum(["required", "not_required"]),
    protectedActions: z.literal("required"),
  }).strict(),
  limits: z.object({
    clarificationRounds: z.number().int().min(1).max(100),
    planRevisions: z.number().int().min(1).max(100),
    outputRevisions: z.number().int().min(1).max(100),
  }).strict(),
  fallback: z.object({
    insufficientPlanners: z.enum(["single_planner", "block"]),
  }).strict(),
}).strict();

export const workflowDefinitionSchema = z.object({
  id: z.string().trim().min(1),
  version: z.string().regex(semanticVersion),
  stages: z.array(workflowStageSchema).min(1),
  completionGate: z.string().trim().min(1),
  policy: workflowPolicySchema.optional(),
}).strict().superRefine((definition, context) => {
  const stageKeys = new Set<string>();
  for (const stage of definition.stages) {
    if (stageKeys.has(stage.key)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate stage key: ${stage.key}`,
        path: ["stages"],
      });
    }
    stageKeys.add(stage.key);
  }
  if (!stageKeys.has(definition.completionGate)) {
    context.addIssue({
      code: "custom",
      message: `Unknown completion gate: ${definition.completionGate}`,
      path: ["completionGate"],
    });
  }
  if (definition.policy?.gates.plan === "required") {
    for (const key of ["plan", "plan_review"]) {
      if (!stageKeys.has(key)) {
        context.addIssue({
          code: "custom",
          message: `Plan gate requires stage: ${key}`,
          path: ["stages"],
        });
      }
    }
  }
});

export type WorkflowStageKind = "deterministic" | "agent" | "human_gate";
export type WorkflowMode = z.infer<typeof workflowModeSchema>;
export type AgentSelector = Readonly<z.infer<typeof selectorSchema>>;
export type WorkflowPolicy = Readonly<z.infer<typeof workflowPolicySchema>>;

export interface WorkflowStageDefinition {
  readonly key: string;
  readonly kind: WorkflowStageKind;
  readonly maxAttempts: number;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly version: string;
  readonly stages: readonly WorkflowStageDefinition[];
  readonly completionGate: string;
  readonly policy?: WorkflowPolicy;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function freezeDefinition(definition: z.infer<typeof workflowDefinitionSchema>): WorkflowDefinition {
  return deepFreeze(definition) as WorkflowDefinition;
}

export function parseWorkflowDefinition(input: unknown): WorkflowDefinition {
  return freezeDefinition(workflowDefinitionSchema.parse(input));
}

export const GENERAL_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "general",
  version: "1.0.0",
  stages: [
    { key: "prepare", kind: "deterministic", maxAttempts: 1 },
    { key: "execute", kind: "agent", maxAttempts: 1 },
    { key: "review", kind: "human_gate", maxAttempts: 1 },
  ],
  completionGate: "review",
});

export const GENERAL_WORKFLOW_V1_1 = parseWorkflowDefinition({
  id: "general",
  version: "1.1.0",
  stages: [
    { key: "prepare", kind: "deterministic", maxAttempts: 2 },
    { key: "execute", kind: "agent", maxAttempts: 2 },
    { key: "review", kind: "human_gate", maxAttempts: 1 },
  ],
  completionGate: "review",
});

const generalPolicy = {
  defaultMode: "agent_selected",
  planning: {
    count: 1,
    selectors: [{ capability: "planning" }],
  },
  roles: {
    executor: { selectors: [{ capability: "execution" }] },
  },
  gates: {
    plan: "required",
    output: "required",
    protectedActions: "required",
  },
  limits: {
    clarificationRounds: 3,
    planRevisions: 2,
    outputRevisions: 2,
  },
  fallback: { insufficientPlanners: "single_planner" },
} as const;

const codingPolicy = {
  ...generalPolicy,
  defaultMode: "plan",
  roles: {
    executor: { selectors: [{ capability: "coding" }] },
  },
} as const;

const deliberateGeneralPolicy = {
  ...generalPolicy,
  defaultMode: "deliberate",
  planning: {
    count: 2,
    selectors: [{ capability: "planning" }],
    diversityGroup: "provider_family",
  },
  roles: {
    executor: { selectors: [{ capability: "execution" }] },
    synthesizer: { selectors: [{ capability: "synthesis" }] },
  },
  fallback: { insufficientPlanners: "single_planner" },
} as const;

const deliberateCodingPolicy = {
  ...deliberateGeneralPolicy,
  roles: {
    executor: { selectors: [{ capability: "coding" }] },
    synthesizer: { selectors: [{ capability: "synthesis" }] },
  },
  fallback: { insufficientPlanners: "block" },
} as const;

const codingPackPolicy = {
  ...deliberateCodingPolicy,
  defaultMode: "plan",
} as const;

const slackTaskPolicy = {
  ...generalPolicy,
  defaultMode: "direct",
  roles: {
    executor: { selectors: [{ capability: "slack_draft" }] },
  },
  gates: {
    plan: "not_required",
    output: "required",
    protectedActions: "required",
  },
} as const;

const meetingFollowupPolicy = {
  ...generalPolicy,
  defaultMode: "direct",
  roles: {
    executor: { selectors: [{ capability: "meeting_followup" }] },
  },
  gates: {
    plan: "not_required",
    output: "required",
    protectedActions: "required",
  },
} as const;

const articlePolicy = {
  ...generalPolicy,
  defaultMode: "direct",
  roles: {
    executor: { selectors: [{ capability: "article_writing" }, { capability: "obsidian_manifest" }] },
  },
  gates: {
    plan: "not_required",
    output: "required",
    protectedActions: "required",
  },
} as const;

const deliberateResearchPolicy = {
  ...deliberateGeneralPolicy,
  roles: {
    executor: { selectors: [{ capability: "research" }, { capability: "public_web_read" }] },
    synthesizer: { selectors: [{ capability: "synthesis" }] },
  },
} as const;

const deliberatePresentationPolicy = {
  ...deliberateGeneralPolicy,
  roles: {
    executor: { selectors: [{ capability: "presentation" }] },
    synthesizer: { selectors: [{ capability: "synthesis" }] },
  },
} as const;

const deliberateStrategyPolicy = {
  ...deliberateGeneralPolicy,
  roles: {
    executor: { selectors: [{ capability: "strategy" }] },
    synthesizer: { selectors: [{ capability: "synthesis" }] },
  },
} as const;

const policyStages = [
  { key: "prepare", kind: "deterministic", maxAttempts: 1 },
  { key: "plan", kind: "agent", maxAttempts: 1 },
  { key: "plan_review", kind: "human_gate", maxAttempts: 1 },
  { key: "execute", kind: "agent", maxAttempts: 1 },
  { key: "review", kind: "human_gate", maxAttempts: 1 },
] as const;

const deliberateStages = [
  { key: "prepare", kind: "deterministic", maxAttempts: 1 },
  { key: "plan", kind: "agent", maxAttempts: 1 },
  { key: "synthesis", kind: "agent", maxAttempts: 1 },
  { key: "plan_review", kind: "human_gate", maxAttempts: 1 },
  { key: "execute", kind: "agent", maxAttempts: 1 },
  { key: "review", kind: "human_gate", maxAttempts: 1 },
] as const;

const directStages = [
  { key: "prepare", kind: "deterministic", maxAttempts: 1 },
  { key: "execute", kind: "agent", maxAttempts: 1 },
  { key: "review", kind: "human_gate", maxAttempts: 1 },
] as const;

export const GENERAL_WORKFLOW_V2 = parseWorkflowDefinition({
  id: "general",
  version: "2.0.0",
  stages: policyStages,
  completionGate: "review",
  policy: generalPolicy,
});

export const CODING_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "coding",
  version: "1.0.0",
  stages: policyStages,
  completionGate: "review",
  policy: codingPolicy,
});

export const GENERAL_WORKFLOW_V3 = parseWorkflowDefinition({
  id: "general",
  version: "3.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: deliberateGeneralPolicy,
});

export const CODING_WORKFLOW_V2 = parseWorkflowDefinition({
  id: "coding",
  version: "2.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: deliberateCodingPolicy,
});

export const CODING_WORKFLOW_V3 = parseWorkflowDefinition({
  id: "coding",
  version: "3.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: codingPackPolicy,
});

export const CODING_WORKFLOW_V4 = parseWorkflowDefinition({
  id: "coding",
  version: "4.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: codingPackPolicy,
});

export const SLACK_TASK_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "slack_task",
  version: "1.0.0",
  stages: directStages,
  completionGate: "review",
  policy: slackTaskPolicy,
});

export const MEETING_FOLLOWUP_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "meeting_followup",
  version: "1.0.0",
  stages: directStages,
  completionGate: "review",
  policy: meetingFollowupPolicy,
});

export const ARTICLE_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "article",
  version: "1.0.0",
  stages: directStages,
  completionGate: "review",
  policy: articlePolicy,
});

export const RESEARCH_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "research",
  version: "1.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: deliberateResearchPolicy,
});

export const RESEARCH_WORKFLOW_V1_1 = parseWorkflowDefinition({
  id: "research",
  version: "1.1.0",
  stages: policyStages,
  completionGate: "review",
  policy: deliberateResearchPolicy,
});

export const PRESENTATION_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "presentation",
  version: "1.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: deliberatePresentationPolicy,
});

export const STRATEGY_WORKFLOW_V1 = parseWorkflowDefinition({
  id: "strategy",
  version: "1.0.0",
  stages: deliberateStages,
  completionGate: "review",
  policy: deliberateStrategyPolicy,
});
