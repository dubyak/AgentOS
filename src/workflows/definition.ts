import { z } from "zod";

const semanticVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const workflowStageSchema = z.object({
  key: z.string().trim().min(1),
  kind: z.enum(["deterministic", "agent", "human_gate"]),
  maxAttempts: z.number().int().min(1).max(100),
}).strict();

export const workflowDefinitionSchema = z.object({
  id: z.string().trim().min(1),
  version: z.string().regex(semanticVersion),
  stages: z.array(workflowStageSchema).min(1),
  completionGate: z.string().trim().min(1),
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
});

export type WorkflowStageKind = "deterministic" | "agent" | "human_gate";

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
}

function freezeDefinition(definition: z.infer<typeof workflowDefinitionSchema>): WorkflowDefinition {
  for (const stage of definition.stages) Object.freeze(stage);
  Object.freeze(definition.stages);
  return Object.freeze(definition);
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
