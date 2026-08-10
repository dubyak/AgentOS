import { z } from "zod";

import { redactForPersistence } from "../core/redaction.js";
import type {
  AgentCompletedResult,
  AgentFailedResult,
  AgentNeedsInputResult,
} from "./adapter.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;

const nonBlankString = (maxLength: number) => z.string()
  .max(maxLength)
  .refine((value) => value.trim().length > 0);

const completedResultSchema = z.strictObject({
  status: z.literal("completed"),
  output: z.string().superRefine((value, context) => {
    if (Buffer.byteLength(value) > MAX_OUTPUT_BYTES) {
      context.addIssue({ code: "custom", message: "Output exceeds the maximum size" });
    }
  }),
  artifacts: z.array(z.strictObject({
    kind: z.string(),
    content: z.string().optional(),
  })),
  exitCode: z.number().int().optional(),
  diagnostics: z.array(z.string()).readonly().optional(),
});

const needsInputResultSchema = z.strictObject({
  status: z.literal("needs_input"),
  questions: z.array(z.strictObject({
    id: z.string().refine((value) => value.trim().length > 0),
    prompt: z.string().max(4_000),
  })).max(5).superRefine((questions, context) => {
    const ids = new Set<string>();
    for (const [index, question] of questions.entries()) {
      if (ids.has(question.id)) {
        context.addIssue({
          code: "custom",
          message: "Question IDs must be unique",
          path: [index, "id"],
        });
      }
      ids.add(question.id);
    }
  }),
  reason: nonBlankString(4_000),
  suggested_assumptions: z.array(z.string().max(2_000)).max(10),
});

const failedResultSchema = z.strictObject({
  status: z.literal("failed"),
  output: z.string().default(""),
  error: z.string(),
  retryable: z.boolean(),
  exitCode: z.number().int().optional(),
  diagnostics: z.array(z.string()).readonly().optional(),
});

const agentResultEnvelopeSchema = z.discriminatedUnion("status", [
  completedResultSchema,
  needsInputResultSchema,
  failedResultSchema,
]);

export function parseAgentResultEnvelope(
  text: string,
): AgentCompletedResult | AgentNeedsInputResult | AgentFailedResult {
  try {
    const value: unknown = JSON.parse(text.trim());
    const parsed = agentResultEnvelopeSchema.parse(value);
    switch (parsed.status) {
      case "completed":
        return parsed;
      case "needs_input":
        return {
          status: parsed.status,
          questions: parsed.questions,
          reason: parsed.reason,
          suggestedAssumptions: parsed.suggested_assumptions,
        };
      case "failed":
        return {
          status: parsed.status,
          output: parsed.output,
          error: parsed.error,
          transient: parsed.retryable,
          ...(parsed.exitCode === undefined ? {} : { exitCode: parsed.exitCode }),
          ...(parsed.diagnostics === undefined ? {} : { diagnostics: parsed.diagnostics }),
        };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Agent result protocol error: ${message}`);
  }
}

export function redactAgentResult(
  result: AgentCompletedResult | AgentNeedsInputResult | AgentFailedResult,
  sensitiveValues: readonly string[],
): AgentCompletedResult | AgentNeedsInputResult | AgentFailedResult {
  return redactForPersistence(result, sensitiveValues) as
    AgentCompletedResult | AgentNeedsInputResult | AgentFailedResult;
}
