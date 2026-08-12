import { createHash } from "node:crypto";

import { z } from "zod";

export const WORKFLOW_PACK_CONTEXT_LIMIT_BYTES = 120_000;
export const WORKFLOW_PACK_RESULT_LIMIT_BYTES = 1_048_576;

const sourceSchema = z.enum(["repository", "relevant_specs", "approved_plan"]);
const rolePromptSchema = z.strictObject({
  planner: z.string().trim().min(1),
  executor: z.string().trim().min(1),
  direct: z.string().trim().min(1),
});
const packGatesSchema = z.strictObject({
  plan: z.literal("required"),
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

export const CODING_RESULT_SHAPE = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';

const codingResultSchema = z.strictObject({
  summary: z.string().trim().min(1),
  changes: z.array(z.strictObject({
    path: z.string().trim().min(1),
    purpose: z.string().trim().min(1),
  })),
  verification: z.array(z.string().trim().min(1)),
});

export const workflowPackSchema = z.strictObject({
  workflowId: z.literal("coding"),
  definitionVersion: z.literal("3.0.0"),
  contextSources: z.array(sourceSchema).min(1),
  executorCapabilities: z.array(z.string().trim().min(1)).min(1),
  outputReview: z.literal("required"),
  resultArtifactKind: z.string().trim().min(1),
  rolePrompts: rolePromptSchema,
  gates: packGatesSchema,
  limits: packLimitsSchema,
});

export interface WorkflowPack {
  readonly workflowId: "coding";
  readonly definitionVersion: "3.0.0";
  readonly contextSources: readonly ("repository" | "relevant_specs" | "approved_plan")[];
  readonly executorCapabilities: readonly string[];
  readonly outputReview: "required";
  readonly resultArtifactKind: string;
  readonly rolePrompts: Readonly<z.infer<typeof rolePromptSchema>>;
  readonly gates: Readonly<z.infer<typeof packGatesSchema>>;
  readonly limits: Readonly<z.infer<typeof packLimitsSchema>>;
  readonly contractHash: string;
  readonly resultSchema: typeof codingResultSchema;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

const codingPackContract = workflowPackSchema.parse({
  workflowId: "coding",
  definitionVersion: "3.0.0",
  contextSources: ["repository", "relevant_specs", "approved_plan"],
  executorCapabilities: ["coding"],
  outputReview: "required",
  resultArtifactKind: "coding.result",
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

const contractHash = createHash("sha256").update(JSON.stringify(codingPackContract)).digest("hex");

export const CODING_WORKFLOW_PACK: WorkflowPack = deepFreeze({
  ...codingPackContract,
  contractHash,
  resultSchema: codingResultSchema,
});

export function workflowPack(workflowId: string): WorkflowPack | undefined {
  return workflowId === "coding" ? CODING_WORKFLOW_PACK : undefined;
}

export function workflowPackForDefinition(
  workflowId: string | undefined,
  version: string | undefined,
): WorkflowPack | undefined {
  const pack = workflowId === undefined ? undefined : workflowPack(workflowId);
  return pack?.definitionVersion === version ? pack : undefined;
}
