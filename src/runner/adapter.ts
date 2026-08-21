import { z } from "zod";

import type { AgentProfile } from "./profile.js";
import type { ResolvedAgentProfile } from "./profile-registry.js";
import { agentResultSchema } from "./result-contract.js";

export type AgentName = "fake" | "codex" | "claude" | "cursor" | "cursor_fixture" | "openrouter_fixture";
export type AdapterId = "fake" | "codex_cli" | "claude_code_cli" | "cursor_agent_cli" | "cursor_fixture" | "openrouter_fixture";

export type AdapterAvailability =
  | Readonly<{ status: "ready" }>
  | Readonly<{ status: "unavailable"; reason: string }>;

export interface ProcessIdentity {
  pid: number;
  processGroupId: number;
  startedAt: string;
  ownershipToken: string;
}

export interface AgentRequest {
  prompt: string;
  cwd: string;
  homeDirectory: string;
  onProcessStarted(identity: ProcessIdentity): void;
  onProcessFinished(identity: ProcessIdentity): void;
  timeoutMs?: number;
  maxOutputBytes?: number;
  allowWorkspaceWrites?: boolean;
}

export interface AgentQuestion {
  readonly id: string;
  readonly prompt: string;
}

export interface AgentProviderMetadata {
  readonly cliVersion?: string;
  readonly model?: string;
}

export interface AgentCompletedResult {
  status: "completed";
  output: string;
  artifacts: readonly { kind: string; content?: string }[];
  exitCode?: number;
  diagnostics?: readonly string[];
  providerMetadata?: AgentProviderMetadata;
}

export interface AgentNeedsInputResult {
  status: "needs_input";
  questions: readonly AgentQuestion[];
  reason: string;
  suggestedAssumptions: readonly string[];
  providerMetadata?: AgentProviderMetadata;
}

export interface AgentFailedResult {
  status: "failed";
  output: string;
  error: string;
  transient: boolean;
  exitCode?: number;
  diagnostics?: readonly string[];
  providerMetadata?: AgentProviderMetadata;
}

export interface AgentOperationalResult {
  status: "cancelled" | "timed_out" | "unsupported";
  output: string;
  error?: string;
  exitCode?: number;
  transient?: boolean;
  truncated?: boolean;
  diagnostics?: readonly string[];
  providerMetadata?: AgentProviderMetadata;
}

export type AgentResultStatus = AgentResult["status"];
export type AgentResult =
  | AgentCompletedResult
  | AgentNeedsInputResult
  | AgentFailedResult
  | AgentOperationalResult;

export const REMOTE_JOB_STATUSES = [
  "queued",
  "running",
  "waiting_for_human",
  "completed",
  "failed",
  "cancelled",
] as const;

export type RemoteJobStatus = typeof REMOTE_JOB_STATUSES[number];

export const remoteExecutionRequestSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(1).max(200),
  prompt: z.string().min(1),
  cwd: z.string().min(1),
  homeDirectory: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
  maxOutputBytes: z.number().int().positive().optional(),
});

export interface RemoteExecutionRequest {
  readonly idempotencyKey: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly homeDirectory: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export const remoteExecutionObservationSchema = z.strictObject({
  remoteJobId: z.string().trim().min(1).max(200),
  cursor: z.number().int().nonnegative(),
  status: z.enum(REMOTE_JOB_STATUSES),
  result: agentResultSchema.optional(),
}).superRefine((observation, context) => {
  const expectedResultStatuses: Record<RemoteJobStatus, AgentResultStatus | undefined> = {
    queued: undefined,
    running: undefined,
    waiting_for_human: "needs_input",
    completed: "completed",
    failed: "failed",
    cancelled: "cancelled",
  };
  const expectedResultStatus = expectedResultStatuses[observation.status];
  if (expectedResultStatus === undefined) {
    if (observation.result !== undefined) {
      context.addIssue({
        code: "custom",
        message: `${observation.status} observations cannot include a result`,
        path: ["result"],
      });
    }
  } else if (observation.result?.status !== expectedResultStatus) {
    context.addIssue({
      code: "custom",
      message: `${observation.status} observations require a ${expectedResultStatus} result`,
      path: ["result"],
    });
  }
});

export interface RemoteExecutionObservation {
  readonly remoteJobId: string;
  readonly cursor: number;
  readonly status: RemoteJobStatus;
  readonly result?: AgentResult;
}

export function parseRemoteExecutionRequest(value: unknown): RemoteExecutionRequest {
  return remoteExecutionRequestSchema.parse(value) as RemoteExecutionRequest;
}

export function parseRemoteExecutionObservation(value: unknown): RemoteExecutionObservation {
  try {
    return remoteExecutionObservationSchema.parse(value) as RemoteExecutionObservation;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Remote execution observation protocol error: ${message}`);
  }
}

export interface AgentAdapter {
  readonly name: AgentName;
  readonly id: AdapterId;
  availability(profile?: AgentProfile): Promise<AdapterAvailability>;
  start(
    request: AgentRequest,
    signal: AbortSignal,
    resolvedProfile?: ResolvedAgentProfile,
  ): Promise<AgentResult>;
}

export interface RemoteAgentAdapter extends AgentAdapter {
  submitRemote(request: RemoteExecutionRequest): Promise<RemoteExecutionObservation>;
  pollRemote(request: { remoteJobId: string; cursor: number }): Promise<RemoteExecutionObservation>;
  cancelRemote(request: { remoteJobId: string; idempotencyKey: string }): Promise<RemoteExecutionObservation>;
}

export function isRemoteAgentAdapter(adapter: AgentAdapter): adapter is RemoteAgentAdapter {
  const candidate = adapter as Partial<RemoteAgentAdapter>;
  return typeof candidate.submitRemote === "function"
    && typeof candidate.pollRemote === "function"
    && typeof candidate.cancelRemote === "function";
}
