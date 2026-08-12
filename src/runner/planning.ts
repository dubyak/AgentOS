import { z } from "zod";

import { redactForPersistence } from "../core/redaction.js";
import type { WorkItem } from "../core/schema.js";
import type { WorkflowMode } from "../workflows/definition.js";
import {
  CODING_RESULT_SHAPE,
  MEETING_FOLLOWUP_RESULT_SHAPE,
  PRESENTATION_RESULT_SHAPE,
  SLACK_TASK_RESULT_SHAPE,
  STRATEGY_RESULT_SHAPE,
  type WorkflowPack,
} from "../workflows/pack.js";

const MAX_CONTEXT_BYTES = 160_000;

const planningResultSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("direct") }),
  z.strictObject({
    decision: z.literal("plan"),
    plan: z.string().refine((value) => value.trim().length > 0),
  }),
]);

export type PlanningOutput = z.infer<typeof planningResultSchema>;
export type PlanningMode = Extract<WorkflowMode, "plan" | "plan_only" | "agent_selected">;

export interface PriorPlan {
  readonly round: number;
  readonly plan: string;
  readonly revisionNotes?: string;
}

export interface PlanningPromptInput {
  readonly workItem: WorkItem;
  readonly mode: PlanningMode;
  readonly role: string;
  readonly priorPlans?: readonly PriorPlan[];
  readonly workflowContext?: string;
  readonly sensitiveValues?: readonly string[];
  readonly workflowPack?: WorkflowPack;
}

export interface ExecutionPromptInput {
  readonly workItem: WorkItem;
  readonly role: string;
  readonly approvedPlan: string;
  readonly continuationContext?: string;
  readonly workflowContext?: string;
  readonly sensitiveValues?: readonly string[];
  readonly workflowPack?: WorkflowPack;
}

export interface SynthesisCandidate {
  readonly label: string;
  readonly plan: string;
}

export interface SynthesisPromptInput {
  readonly workItem: WorkItem;
  readonly role: string;
  readonly candidates: readonly SynthesisCandidate[];
  readonly workflowContext?: string;
  readonly sensitiveValues?: readonly string[];
}

function originalInstructions(workItem: WorkItem): string {
  const { payload } = workItem;
  if (typeof payload === "string") return payload;
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    for (const key of ["instructions", "prompt", "text"] as const) {
      const candidate = payload[key];
      if (typeof candidate === "string") return candidate;
    }
    if (workItem.workflow === "research") {
      const { project_files: _projectFiles, sources: _sources, ...remaining } = payload;
      return Object.keys(remaining).length === 0
        ? "No additional instructions were supplied."
        : JSON.stringify(remaining);
    }
  }
  return JSON.stringify(payload);
}

function workflowContextLines(workflowContext: string | undefined): string[] {
  return workflowContext === undefined ? [] : ["## Workflow context", workflowContext];
}

function workItemLines(workItem: WorkItem): string[] {
  return [
    "## Work item",
    `Title: ${workItem.title}`,
    `Workflow: ${workItem.workflow}`,
    `Classification: ${workItem.classification ?? "unspecified"}`,
    `Selected project: ${workItem.project ?? "none"}`,
    "## Original instructions",
    originalInstructions(workItem),
  ];
}

function redactInput<T>(input: T, sensitiveValues: readonly string[] | undefined): T {
  return redactForPersistence(input, sensitiveValues ?? []) as T;
}

export function assertWorkflowPromptSize(
  context: string,
  kind: "Planning" | "Execution",
): string {
  if (Buffer.byteLength(context, "utf8") > MAX_CONTEXT_BYTES) {
    throw new Error(`${kind} context exceeds ${MAX_CONTEXT_BYTES} bytes`);
  }
  return context;
}

const STANDARD_RESULT_ENVELOPE = [
  "Return exactly one JSON object and no surrounding prose.",
  'For completion: {"status":"completed","output":"<final output>","artifacts":[]}',
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
].join("\n");

const RESEARCH_INNER_RESULT = '{"title":"...","markdown":"... [source:s1]","sources":[{"id":"s1","url":"https://...","title":"..."}]}';
const RESEARCH_RESULT_ENVELOPE = [
  "Return exactly one JSON object and no surrounding prose.",
  `For completion: {"status":"completed","output":${JSON.stringify(RESEARCH_INNER_RESULT)},"artifacts":[]}`,
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
  "The completed output must use exactly this inner JSON shape:",
  RESEARCH_INNER_RESULT,
  "Cite claims with [source:<id>]. Every citation must resolve and every declared source must be cited.",
].join("\n");

const CODING_RESULT_ENVELOPE = [
  "Return exactly one JSON object and no surrounding prose.",
  `For completion: {"status":"completed","output":${JSON.stringify(CODING_RESULT_SHAPE)},"artifacts":[]}`,
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
  "The completed output must use exactly this inner JSON shape:",
  CODING_RESULT_SHAPE,
].join("\n");

const SLACK_TASK_RESULT_ENVELOPE = [
  "Return exactly one JSON object and no surrounding prose.",
  `For completion: {"status":"completed","output":${JSON.stringify(SLACK_TASK_RESULT_SHAPE)},"artifacts":[]}`,
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
  "The completed output must use exactly this inner JSON shape:",
  SLACK_TASK_RESULT_SHAPE,
].join("\n");

const MEETING_FOLLOWUP_RESULT_ENVELOPE = [
  "Return exactly one JSON object and no surrounding prose.",
  `For completion: {"status":"completed","output":${JSON.stringify(MEETING_FOLLOWUP_RESULT_SHAPE)},"artifacts":[]}`,
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
  "The completed output must use exactly this inner JSON shape:",
  MEETING_FOLLOWUP_RESULT_SHAPE,
].join("\n");

function strictPackResultEnvelope(shape: string): string {
  return [
    "Return exactly one JSON object and no surrounding prose.",
    `For completion: {"status":"completed","output":${JSON.stringify(shape)},"artifacts":[]}`,
    'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
    'For failure: {"status":"failed","error":"<error>","retryable":false}',
    "The completed output must use exactly this inner JSON shape:",
    shape,
  ].join("\n");
}

export function workflowPackRolePrompt(
  pack: WorkflowPack | undefined,
  role: "planner" | "executor" | "direct",
): string | undefined {
  return pack?.rolePrompts[role];
}

export function executionResultEnvelope(workflow: string, pack?: WorkflowPack): string {
  if (workflow === "research") return RESEARCH_RESULT_ENVELOPE;
  if (pack?.workflowId === "coding") return CODING_RESULT_ENVELOPE;
  if (pack?.workflowId === "slack_task") return SLACK_TASK_RESULT_ENVELOPE;
  if (pack?.workflowId === "meeting_followup") return MEETING_FOLLOWUP_RESULT_ENVELOPE;
  if (pack?.workflowId === "presentation") return strictPackResultEnvelope(PRESENTATION_RESULT_SHAPE);
  if (pack?.workflowId === "strategy") return strictPackResultEnvelope(STRATEGY_RESULT_SHAPE);
  return STANDARD_RESULT_ENVELOPE;
}

function planningResultEnvelope(mode: PlanningMode): string {
  const output = mode === "agent_selected"
    ? '{\\"decision\\":\\"direct\\"} or {\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}'
    : '{\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}';
  return [
    "Return exactly one JSON object and no surrounding prose.",
    `For completion: {"status":"completed","output":"${output}","artifacts":[]}`,
    'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
    'For failure: {"status":"failed","error":"<error>","retryable":false}',
  ].join("\n");
}

export function buildPlanningPrompt(input: PlanningPromptInput): string {
  const redactedInput = redactInput(input, input.sensitiveValues);
  const lines = [
    "# AgentOS planning invocation",
    ...workItemLines(redactedInput.workItem),
    "## Planning role",
    redactedInput.role,
    "## Mode",
    redactedInput.mode,
    ...(workflowPackRolePrompt(redactedInput.workflowPack, "planner") === undefined
      ? []
      : ["## Workflow role contract", workflowPackRolePrompt(redactedInput.workflowPack, "planner")!]),
    ...workflowContextLines(redactedInput.workflowContext),
    "## Prior plan history",
  ];
  const priorPlans = (redactedInput.priorPlans ?? []).toSorted((left, right) => left.round - right.round);
  for (const priorPlan of priorPlans) {
    lines.push(`### Revision round ${priorPlan.round}`, "Plan:", priorPlan.plan);
    if (priorPlan.revisionNotes !== undefined) {
      lines.push("Revision notes:", priorPlan.revisionNotes);
    }
  }
  lines.push(
    "## Current objective",
    redactedInput.mode === "agent_selected"
      ? "Decide whether this work should execute directly or needs an explicit plan."
      : "Produce an explicit plan for this work. Do not return a direct decision.",
    "## Required result envelope",
    planningResultEnvelope(redactedInput.mode),
  );
  return assertWorkflowPromptSize(lines.join("\n"), "Planning");
}

export function parsePlanningOutput(
  output: string,
  mode: PlanningMode = "agent_selected",
): PlanningOutput {
  try {
    const parsed = planningResultSchema.parse(JSON.parse(output));
    if (parsed.decision === "direct" && (mode === "plan" || mode === "plan_only")) {
      throw new Error(`Planning decision direct is not allowed for mode ${mode}`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Planning decision direct")) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Planning output protocol error: ${message}`);
  }
}

export function buildSynthesisPrompt(input: SynthesisPromptInput): string {
  const redactedInput = redactInput(input, input.sensitiveValues);
  const lines = [
    "# AgentOS plan synthesis invocation",
    ...workItemLines(redactedInput.workItem),
    "## Synthesis role",
    redactedInput.role,
    ...workflowContextLines(redactedInput.workflowContext),
    "## Verified candidate plans",
  ];
  for (const candidate of redactedInput.candidates) {
    lines.push(`### ${candidate.label}`, candidate.plan);
  }
  lines.push(
    "## Current objective",
    "Synthesize the strongest parts of the verified candidates into one explicit plan.",
    "## Required result envelope",
    planningResultEnvelope("plan"),
  );
  return assertWorkflowPromptSize(lines.join("\n"), "Planning");
}

export function buildExecutionPrompt(input: ExecutionPromptInput): string {
  const redactedInput = redactInput(input, input.sensitiveValues);
  const lines = [
    "# AgentOS execution invocation",
    ...workItemLines(redactedInput.workItem),
    "## Execution role",
    redactedInput.role,
    ...(workflowPackRolePrompt(redactedInput.workflowPack, "executor") === undefined
      ? []
      : ["## Workflow role contract", workflowPackRolePrompt(redactedInput.workflowPack, "executor")!]),
    "## Approved plan",
    redactedInput.approvedPlan,
    ...workflowContextLines(redactedInput.workflowContext),
    "## Current objective",
    "Execute the approved plan and return the requested deliverable.",
    "## Required result envelope",
    executionResultEnvelope(redactedInput.workItem.workflow, redactedInput.workflowPack),
  ];
  if (redactedInput.continuationContext !== undefined) {
    lines.push("## Continuation context", redactedInput.continuationContext);
  }
  return assertWorkflowPromptSize(lines.join("\n"), "Execution");
}
