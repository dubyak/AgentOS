import { z } from "zod";

import { redactForPersistence } from "../core/redaction.js";
import type {
  AgentCompletedResult,
  AgentFailedResult,
  AgentNeedsInputResult,
  AgentResult,
} from "./adapter.js";

export const MAX_AGENT_OUTPUT_BYTES = 1024 * 1024;
export const MAX_AGENT_ERROR_LENGTH = 4_000;

const nonBlankString = (maxLength: number) => z.string()
  .max(maxLength)
  .refine((value) => value.trim().length > 0);

const boundedOutput = z.string().superRefine((value, context) => {
  if (Buffer.byteLength(value) > MAX_AGENT_OUTPUT_BYTES) {
    context.addIssue({ code: "custom", message: "Output exceeds the maximum size" });
  }
});

const diagnosticsSchema = z.array(z.string().max(4_000)).max(100).readonly().optional();

const artifactsSchema = z.array(z.strictObject({
  kind: nonBlankString(200),
  content: boundedOutput.optional(),
})).max(100);

const questionsSchema = z.array(z.strictObject({
  id: nonBlankString(200),
  prompt: nonBlankString(4_000),
})).min(1).max(5).superRefine((questions, context) => {
  const ids = new Set<string>();
  for (const [index, question] of questions.entries()) {
    const id = question.id.trim();
    if (ids.has(id)) {
      context.addIssue({
        code: "custom",
        message: "Question IDs must be unique",
        path: [index, "id"],
      });
    }
    ids.add(id);
  }
});

const assumptionsSchema = z.array(nonBlankString(2_000)).max(10);

export const agentProviderMetadataSchema = z.strictObject({
  cliVersion: z.string().trim().min(1).max(100).optional(),
  model: z.string().trim().min(1).max(200).optional(),
});

const completedEnvelopeSchema = z.strictObject({
  status: z.literal("completed"),
  output: boundedOutput,
  artifacts: artifactsSchema,
  exitCode: z.number().int().optional(),
  diagnostics: diagnosticsSchema,
});

const needsInputEnvelopeSchema = z.strictObject({
  status: z.literal("needs_input"),
  questions: questionsSchema,
  reason: nonBlankString(4_000),
  suggested_assumptions: assumptionsSchema,
});

const failedEnvelopeSchema = z.strictObject({
  status: z.literal("failed"),
  output: boundedOutput.default(""),
  error: nonBlankString(MAX_AGENT_ERROR_LENGTH),
  retryable: z.boolean(),
  exitCode: z.number().int().optional(),
  diagnostics: diagnosticsSchema,
});

const agentResultEnvelopeSchema = z.discriminatedUnion("status", [
  completedEnvelopeSchema,
  needsInputEnvelopeSchema,
  failedEnvelopeSchema,
]);

const completedResultSchema = completedEnvelopeSchema.extend({
  providerMetadata: agentProviderMetadataSchema.optional(),
}).strict();

const needsInputResultSchema = z.strictObject({
  status: z.literal("needs_input"),
  questions: questionsSchema,
  reason: nonBlankString(4_000),
  suggestedAssumptions: assumptionsSchema,
  providerMetadata: agentProviderMetadataSchema.optional(),
});

const failedResultSchema = z.strictObject({
  status: z.literal("failed"),
  output: boundedOutput,
  error: nonBlankString(MAX_AGENT_ERROR_LENGTH),
  transient: z.boolean(),
  exitCode: z.number().int().optional(),
  diagnostics: diagnosticsSchema,
  providerMetadata: agentProviderMetadataSchema.optional(),
});

const operationalResultSchema = z.strictObject({
  status: z.enum(["cancelled", "timed_out", "unsupported"]),
  output: boundedOutput,
  error: nonBlankString(MAX_AGENT_ERROR_LENGTH).optional(),
  exitCode: z.number().int().optional(),
  transient: z.boolean().optional(),
  truncated: z.boolean().optional(),
  diagnostics: diagnosticsSchema,
  providerMetadata: agentProviderMetadataSchema.optional(),
});

export const agentResultSchema = z.discriminatedUnion("status", [
  completedResultSchema,
  needsInputResultSchema,
  failedResultSchema,
  operationalResultSchema,
]);

export function parseAgentResult(value: unknown): AgentResult {
  return agentResultSchema.parse(value) as AgentResult;
}

export function parseAgentResultEnvelope(
  text: string,
): AgentCompletedResult | AgentNeedsInputResult | AgentFailedResult {
  try {
    const value: unknown = JSON.parse(text.trim());
    const parsed = agentResultEnvelopeSchema.parse(value);
    switch (parsed.status) {
      case "completed":
        return parseAgentResult(parsed) as AgentCompletedResult;
      case "needs_input":
        return parseAgentResult({
          status: parsed.status,
          questions: parsed.questions,
          reason: parsed.reason,
          suggestedAssumptions: parsed.suggested_assumptions,
        }) as AgentNeedsInputResult;
      case "failed":
        return parseAgentResult({
          status: parsed.status,
          output: parsed.output,
          error: parsed.error,
          transient: parsed.retryable,
          ...(parsed.exitCode === undefined ? {} : { exitCode: parsed.exitCode }),
          ...(parsed.diagnostics === undefined ? {} : { diagnostics: parsed.diagnostics }),
        }) as AgentFailedResult;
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
