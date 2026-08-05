import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { redactForPersistence } from "../core/redaction.js";
import type { AgentAdapter, AgentRequest, AgentResult } from "./adapter.js";
import { runProcess, type ProcessResult } from "./process.js";

export interface CodexAdapterOptions {
  command?: string;
  commandPrefix?: readonly string[];
  apiKey?: string | null;
}

export interface CodexCapabilityStatus {
  missing: string[];
  approvalFlag?: "--ask-for-approval" | "-c" | "--config";
}

const CODEX_REQUIRED_FLAGS = [
  "--json",
  "--ephemeral",
  "-C",
  "--sandbox",
  "--config",
  "--skip-git-repo-check",
  "--ignore-user-config",
  "--ignore-rules",
  "--strict-config",
] as const;

export function codexCapabilityStatus(capabilities: string): CodexCapabilityStatus {
  const flags = new Set(capabilities.match(/--?[A-Za-z][A-Za-z0-9-]*/g) ?? []);
  const missing: string[] = CODEX_REQUIRED_FLAGS.filter((flag) => !flags.has(flag));
  const approvalFlag = flags.has("--ask-for-approval")
    ? "--ask-for-approval"
    : flags.has("-c")
      ? "-c"
      : flags.has("--config")
        ? "--config"
        : undefined;
  if (!approvalFlag) missing.push("--ask-for-approval or --config");
  return { missing: [...missing], approvalFlag };
}

export function codexAuthenticationAvailable(environment: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(environment.OPENAI_API_KEY?.trim());
}

function processFailure(result: ProcessResult): AgentResult {
  const diagnostics = result.lines
    .filter((line) => line.malformed)
    .map((line) => String(redactForPersistence(line.text)));
  return {
    status: result.status,
    output: result.lines
      .filter((line) => line.stream === "stdout" && !line.malformed)
      .map((line) => line.text)
      .join("\n"),
    error: result.error || undefined,
    exitCode: result.exitCode,
    transient: result.status === "failed" || result.status === "timed_out",
    truncated: result.truncated,
    diagnostics,
  };
}

function finalCodexText(result: ProcessResult): string {
  for (let index = result.lines.length - 1; index >= 0; index -= 1) {
    const value = result.lines[index]?.value;
    if (value === null || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    if (record.type === "item.completed" && record.item && typeof record.item === "object") {
      const item = record.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") return item.text;
    }
  }
  return result.output;
}

export class CodexAdapter implements AgentAdapter {
  readonly name = "codex";
  private readonly command: string;
  private readonly commandPrefix: readonly string[];
  private readonly apiKey: string | undefined;

  constructor(options: CodexAdapterOptions = {}) {
    this.command = options.command ?? "codex";
    this.commandPrefix = options.commandPrefix ?? [];
    this.apiKey = options.apiKey === undefined ? process.env.OPENAI_API_KEY : options.apiKey ?? undefined;
  }

  async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    const apiKey = this.apiKey?.trim();
    if (!apiKey) {
      return {
        status: "unsupported",
        output: "",
        error: "Codex authentication is unavailable; set OPENAI_API_KEY",
      };
    }
    const codexHome = join(request.homeDirectory, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const environment: NodeJS.ProcessEnv = {
      HOME: request.homeDirectory,
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: apiKey,
    };
      let helpIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
      let help: ProcessResult;
      try {
        help = await runProcess({
          command: this.command,
          args: [...this.commandPrefix, "exec", "--help"],
          stdin: "",
          signal,
          cwd: request.cwd,
          timeoutMs: Math.min(request.timeoutMs ?? 5_000, 5_000),
          maxOutputBytes: 64 * 1024,
          env: environment,
          onProcessStarted: (identity) => {
            helpIdentity = identity;
            request.onProcessStarted(identity);
          },
        });
      } finally {
        if (helpIdentity !== undefined) request.onProcessFinished(helpIdentity);
      }
      if (help.status === "cancelled") return processFailure(help);

      const capabilities = `${help.output}\n${help.error}`;
      const { missing, approvalFlag } = codexCapabilityStatus(capabilities);
      if (help.status !== "completed" || missing.length > 0) {
        return {
          status: "unsupported",
          output: "",
          error: `Codex is missing required capabilities: ${missing.join(", ") || "exec --help"}`,
        };
      }

      const safetyArgs = approvalFlag === "--ask-for-approval"
        ? ["--sandbox", "read-only", "--ask-for-approval", "never"]
        : ["--sandbox", "read-only", approvalFlag!, 'approval_policy="never"'];
      let processIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
      let result: ProcessResult;
      try {
        result = await runProcess({
          command: this.command,
          args: [
            ...this.commandPrefix,
            "exec",
            "--json",
            "--ephemeral",
            "--strict-config",
            "--ignore-user-config",
            "--ignore-rules",
            "--skip-git-repo-check",
            "-C",
            request.cwd,
            ...safetyArgs,
            "--config",
            'shell_environment_policy.inherit="none"',
            "-",
          ],
          stdin: request.prompt,
          signal,
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
          maxOutputBytes: request.maxOutputBytes,
          parseJsonLines: true,
          env: environment,
          onProcessStarted: (identity) => {
            processIdentity = identity;
            request.onProcessStarted(identity);
          },
        });
      } finally {
        if (processIdentity !== undefined) request.onProcessFinished(processIdentity);
      }
      if (result.status !== "completed") return processFailure(result);
      const diagnostics = result.lines
        .filter((line) => line.malformed)
        .map((line) => String(redactForPersistence(line.text)));
      return {
        status: "completed",
        output: finalCodexText(result),
        exitCode: result.exitCode,
        truncated: result.truncated,
        diagnostics,
      };
  }
}
