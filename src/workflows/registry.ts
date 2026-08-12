import {
  ARTICLE_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  GENERAL_WORKFLOW_V3,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  RESEARCH_WORKFLOW_V1,
  RESEARCH_WORKFLOW_V1_1,
  SLACK_TASK_WORKFLOW_V1,
  MEETING_FOLLOWUP_WORKFLOW_V1,
  PRESENTATION_WORKFLOW_V1,
  STRATEGY_WORKFLOW_V1,
  type WorkflowDefinition,
  type WorkflowMode,
} from "./definition.js";

const definitions = [
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  GENERAL_WORKFLOW_V3,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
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
  [CODING_WORKFLOW_V3.id, CODING_WORKFLOW_V3],
  [RESEARCH_WORKFLOW_V1.id, RESEARCH_WORKFLOW_V1],
  [SLACK_TASK_WORKFLOW_V1.id, SLACK_TASK_WORKFLOW_V1],
  [MEETING_FOLLOWUP_WORKFLOW_V1.id, MEETING_FOLLOWUP_WORKFLOW_V1],
  [ARTICLE_WORKFLOW_V1.id, ARTICLE_WORKFLOW_V1],
  [PRESENTATION_WORKFLOW_V1.id, PRESENTATION_WORKFLOW_V1],
  [STRATEGY_WORKFLOW_V1.id, STRATEGY_WORKFLOW_V1],
]);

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
    if (workflowId === "coding") return CODING_WORKFLOW_V3;
  }
  if (
    workflowId === "research"
    && (mode === "plan" || mode === "plan_only" || mode === "agent_selected")
  ) return RESEARCH_WORKFLOW_V1_1;
  if (workflowId === "research") return RESEARCH_WORKFLOW_V1;
  if (workflowId === "general") return GENERAL_WORKFLOW_V2;
  if (workflowId === "coding") return CODING_WORKFLOW_V3;
  if (workflowId === "slack_task") return SLACK_TASK_WORKFLOW_V1;
  if (workflowId === "meeting_followup") return MEETING_FOLLOWUP_WORKFLOW_V1;
  if (workflowId === "article") return ARTICLE_WORKFLOW_V1;
  if (workflowId === "presentation") return PRESENTATION_WORKFLOW_V1;
  if (workflowId === "strategy") return STRATEGY_WORKFLOW_V1;
  return undefined;
}
