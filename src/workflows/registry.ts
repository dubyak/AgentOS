import {
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  type WorkflowDefinition,
} from "./definition.js";

const definitions = [
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
] as const;
const exact = new Map(definitions.map((definition) => [
  `${definition.id}@${definition.version}`,
  definition,
]));
const defaults = new Map([
  [GENERAL_WORKFLOW_V1_1.id, GENERAL_WORKFLOW_V1_1],
  [CODING_WORKFLOW_V1.id, CODING_WORKFLOW_V1],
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
