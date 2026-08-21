import {
  ARTICLE_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  GENERAL_WORKFLOW_V3,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  CODING_WORKFLOW_V4,
  RESEARCH_WORKFLOW_V1,
  RESEARCH_WORKFLOW_V1_1,
  SLACK_TASK_WORKFLOW_V1,
  MEETING_FOLLOWUP_WORKFLOW_V1,
  PRESENTATION_WORKFLOW_V1,
  STRATEGY_WORKFLOW_V1,
  type WorkflowDefinition,
  type WorkflowMode,
} from "./definition.js";
import { type WorkflowPack, workflowPack } from "./pack.js";

const definitions = [
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  GENERAL_WORKFLOW_V3,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  CODING_WORKFLOW_V4,
  RESEARCH_WORKFLOW_V1,
  RESEARCH_WORKFLOW_V1_1,
  SLACK_TASK_WORKFLOW_V1,
  MEETING_FOLLOWUP_WORKFLOW_V1,
  ARTICLE_WORKFLOW_V1,
  PRESENTATION_WORKFLOW_V1,
  STRATEGY_WORKFLOW_V1,
] as const;
const exact = new Map(definitions.map((definition) => [
  `${definition.id}@${definition.version}`,
  definition,
]));
const defaults = new Map([
  [GENERAL_WORKFLOW_V1_1.id, GENERAL_WORKFLOW_V1_1],
  [CODING_WORKFLOW_V4.id, CODING_WORKFLOW_V4],
  [RESEARCH_WORKFLOW_V1.id, RESEARCH_WORKFLOW_V1],
  [SLACK_TASK_WORKFLOW_V1.id, SLACK_TASK_WORKFLOW_V1],
  [MEETING_FOLLOWUP_WORKFLOW_V1.id, MEETING_FOLLOWUP_WORKFLOW_V1],
  [ARTICLE_WORKFLOW_V1.id, ARTICLE_WORKFLOW_V1],
  [PRESENTATION_WORKFLOW_V1.id, PRESENTATION_WORKFLOW_V1],
  [STRATEGY_WORKFLOW_V1.id, STRATEGY_WORKFLOW_V1],
]);

function equalValues(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function assertWorkflowPackDefinitionContract(
  pack: WorkflowPack,
  definition: WorkflowDefinition,
): void {
  const policy = definition.policy;
  const fail = (detail: string): never => {
    throw new Error(`Workflow pack declaration does not match ${definition.id}@${definition.version}: ${detail}`);
  };
  if (definition.id !== pack.workflowId || definition.version !== pack.definitionVersion) fail("identity");
  if (policy === undefined) {
    throw new Error(`Workflow pack declaration does not match ${definition.id}@${definition.version}: policy`);
  }
  if (!equalValues(pack.gates, policy.gates)) fail("gates");
  if (!equalValues({
    clarificationRounds: pack.limits.clarificationRounds,
    planRevisions: pack.limits.planRevisions,
    outputRevisions: pack.limits.outputRevisions,
  }, policy.limits)) fail("limits");
  const executorCapabilities = policy.roles.executor.selectors.map(({ capability }) => capability);
  if (!equalValues(pack.executorCapabilities, executorCapabilities)) fail("executor capabilities");
  if (pack.defaultMode !== policy.defaultMode) fail("default mode");
  if (!equalValues(pack.planning, {
    count: policy.planning.count,
    selectorCapabilities: policy.planning.selectors.map(({ capability }) => capability),
    diversityGroup: policy.planning.diversityGroup ?? null,
    synthesizerCapabilities: policy.roles.synthesizer?.selectors
      .map(({ capability }) => capability) ?? [],
  })) fail("planning topology");
  if (!equalValues(
    pack.stages,
    definition.stages.map(({ key, kind }) => ({ key, kind })),
  )) fail("ordered stages");
  if (pack.completionGate !== definition.completionGate) fail("completion gate");

  const stageKeys = new Set(definition.stages.map(({ key }) => key));
  if (!stageKeys.has("execute") || !stageKeys.has("review") || definition.completionGate !== "review") {
    fail("output topology");
  }
  if (pack.gates.plan === "required" && (!stageKeys.has("plan") || !stageKeys.has("plan_review"))) {
    fail("plan topology");
  }
  if (pack.gates.plan === "not_required" && (stageKeys.has("plan") || stageKeys.has("synthesis"))) {
    fail("direct topology");
  }
  if (
    pack.defaultMode === "deliberate"
    && (!stageKeys.has("synthesis") || policy.roles.synthesizer === undefined)
  ) {
    fail("deliberate topology");
  }
}

for (const [workflowId, definition] of defaults) {
  const pack = workflowPack(workflowId);
  if (pack !== undefined) assertWorkflowPackDefinitionContract(pack, definition);
}

export function defaultWorkflowDefinition(workflowId: string): WorkflowDefinition | undefined {
  return defaults.get(workflowId);
}

export function workflowDefinition(
  workflowId: string,
  version: string,
): WorkflowDefinition | undefined {
  return exact.get(`${workflowId}@${version}`);
}

export function workflowDefinitionForMode(
  workflowId: string,
  mode: WorkflowMode,
): WorkflowDefinition | undefined {
  if (mode === "deliberate") {
    if (workflowId === "general") return GENERAL_WORKFLOW_V3;
    if (workflowId === "coding") return CODING_WORKFLOW_V4;
  }
  if (
    workflowId === "research"
    && (mode === "plan" || mode === "plan_only" || mode === "agent_selected")
  ) return RESEARCH_WORKFLOW_V1_1;
  if (workflowId === "research") return RESEARCH_WORKFLOW_V1;
  if (workflowId === "general") return GENERAL_WORKFLOW_V2;
  if (workflowId === "coding") return CODING_WORKFLOW_V4;
  if (workflowId === "slack_task") return SLACK_TASK_WORKFLOW_V1;
  if (workflowId === "meeting_followup") return MEETING_FOLLOWUP_WORKFLOW_V1;
  if (workflowId === "article") return ARTICLE_WORKFLOW_V1;
  if (workflowId === "presentation") return PRESENTATION_WORKFLOW_V1;
  if (workflowId === "strategy") return STRATEGY_WORKFLOW_V1;
  return undefined;
}
