import type { WorkItem } from "../core/schema.js";
import type { HumanGateRecord } from "../db/repository.js";

const MAX_INVOCATION_CONTEXT_BYTES = 160_000;
const RESULT_ENVELOPE_INSTRUCTION = [
  "Return exactly one JSON object and no surrounding prose.",
  'For completion: {"status":"completed","output":"<final output>","artifacts":[]}',
  'For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}',
  'For failure: {"status":"failed","error":"<error>","retryable":false}',
].join("\n");

export interface InvocationContextInput {
  readonly workItem: WorkItem;
  readonly humanGates: readonly HumanGateRecord[];
  readonly currentObjective: string;
  readonly includeResultEnvelope?: boolean;
}

function originalInstructions(workItem: WorkItem): string {
  const { payload } = workItem;
  if (typeof payload === "string") return payload;
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    for (const key of ["instructions", "prompt", "text"] as const) {
      const candidate = payload[key];
      if (typeof candidate === "string") return candidate;
    }
  }
  return JSON.stringify(payload);
}

export function buildInvocationContext(input: InvocationContextInput): string {
  const lines = [
    "# AgentOS invocation context",
    "## Work item",
    `Title: ${input.workItem.title}`,
    `Workflow: ${input.workItem.workflow}`,
    `Classification: ${input.workItem.classification ?? "unspecified"}`,
    `Selected project: ${input.workItem.project ?? "none"}`,
    "## Original instructions",
    originalInstructions(input.workItem),
    "## Human interaction history",
  ];

  const answeredGates = input.humanGates
    .filter((gate) => gate.status === "responded" && gate.response !== undefined)
    .toSorted((left, right) => (
      left.round - right.round || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    ));
  for (const gate of answeredGates) {
    lines.push(`### Clarification ${gate.round}`);
    lines.push(`Reason: ${gate.request.reason}`);
    for (const question of gate.request.questions) {
      lines.push(`Question ${question.id}: ${question.prompt}`);
    }
    lines.push(`Response: ${gate.response!.response}`);
  }

  lines.push("## Current objective", input.currentObjective);
  if (input.includeResultEnvelope !== false) {
    lines.push("## Required result envelope", RESULT_ENVELOPE_INSTRUCTION);
  }
  const context = lines.join("\n");
  if (Buffer.byteLength(context, "utf8") > MAX_INVOCATION_CONTEXT_BYTES) {
    throw new Error(`Invocation context exceeds ${MAX_INVOCATION_CONTEXT_BYTES} bytes`);
  }
  return context;
}
