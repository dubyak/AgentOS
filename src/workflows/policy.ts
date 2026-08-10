import { createHash } from "node:crypto";
import { z } from "zod";

import {
  type WorkflowDefinition,
  type WorkflowPolicy,
  workflowModeSchema,
} from "./definition.js";

export const resolvedWorkflowPolicySchema = z.object({
  selectedMode: workflowModeSchema,
  resolvedMode: workflowModeSchema.exclude(["workflow_default", "deliberate"]),
  yolo: z.boolean(),
  reducedDeliberation: z.boolean(),
  snapshot: z.string(),
  snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export type ResolvedWorkflowPolicy = Readonly<z.infer<typeof resolvedWorkflowPolicySchema>>;

export const workflowPolicySelectionSchema = z.object({
  mode: workflowModeSchema,
  yolo: z.boolean(),
}).strict();

export type WorkflowPolicySelection = Readonly<z.infer<typeof workflowPolicySelectionSchema>>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function policyFor(definition: WorkflowDefinition): WorkflowPolicy {
  if (!definition.policy) throw new Error(`Workflow definition ${definition.id}@${definition.version} has no policy`);
  return definition.policy;
}

export function resolveWorkflowPolicy(
  definition: WorkflowDefinition,
  selection: WorkflowPolicySelection,
): ResolvedWorkflowPolicy {
  const parsedSelection = workflowPolicySelectionSchema.parse(selection);
  const policy = policyFor(definition);
  const selectedMode = parsedSelection.mode;
  const requestedMode = selectedMode === "workflow_default" ? policy.defaultMode : selectedMode;
  if (requestedMode === "plan_only" && parsedSelection.yolo) {
    throw new Error("plan_only mode cannot be used with YOLO");
  }
  const reducedDeliberation = requestedMode === "deliberate" && !parsedSelection.yolo;
  if (reducedDeliberation && policy.fallback.insufficientPlanners !== "single_planner") {
    throw new Error("Deliberate mode requires a single-planner fallback");
  }
  const resolvedMode = parsedSelection.yolo ? "direct" : requestedMode === "deliberate" ? "plan" : requestedMode;

  const snapshot = canonicalJson({
    definition: { id: definition.id, version: definition.version },
    policy,
    selectedMode,
    resolvedMode,
    yolo: parsedSelection.yolo,
    reducedDeliberation,
  });
  return deepFreeze(resolvedWorkflowPolicySchema.parse({
    selectedMode,
    resolvedMode,
    yolo: parsedSelection.yolo,
    reducedDeliberation,
    snapshot,
    snapshotHash: createHash("sha256").update(snapshot).digest("hex"),
  }));
}
