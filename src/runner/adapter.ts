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

export type AgentResultStatus = "completed" | "failed" | "cancelled" | "timed_out" | "unsupported";

export interface AgentResult {
  status: AgentResultStatus;
  output: string;
  error?: string;
  exitCode?: number;
  transient?: boolean;
  truncated?: boolean;
  diagnostics?: readonly string[];
}

export interface AgentAdapter {
  readonly name: AgentName;
  start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult>;
}
