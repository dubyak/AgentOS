import type { AgentProfile } from "./profile.js";
import type { ResolvedAgentProfile } from "./profile-registry.js";

export type AgentName = "fake" | "codex" | "claude" | "cursor_fixture" | "openrouter_fixture";
export type AdapterId = "fake" | "codex_cli" | "claude_code_cli" | "cursor_fixture" | "openrouter_fixture";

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
}

export interface AgentQuestion {
  readonly id: string;
  readonly prompt: string;
}

export interface AgentCompletedResult {
  status: "completed";
  output: string;
  artifacts: readonly { kind: string; content?: string }[];
  exitCode?: number;
  diagnostics?: readonly string[];
}

export interface AgentNeedsInputResult {
  status: "needs_input";
  questions: readonly AgentQuestion[];
  reason: string;
  suggestedAssumptions: readonly string[];
}

export interface AgentFailedResult {
  status: "failed";
  output: string;
  error: string;
  transient: boolean;
  exitCode?: number;
  diagnostics?: readonly string[];
}

export interface AgentOperationalResult {
  status: "cancelled" | "timed_out" | "unsupported";
  output: string;
  error?: string;
  exitCode?: number;
  transient?: boolean;
  truncated?: boolean;
  diagnostics?: readonly string[];
}

export type AgentResultStatus = AgentResult["status"];
export type AgentResult =
  | AgentCompletedResult
  | AgentNeedsInputResult
  | AgentFailedResult
  | AgentOperationalResult;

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
