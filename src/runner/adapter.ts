export type AgentName = "fake" | "codex" | "claude";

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
  start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult>;
}
