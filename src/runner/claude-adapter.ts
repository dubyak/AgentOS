import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { redactForPersistence } from "../core/redaction.js";
import type {
  AdapterAvailability,
  AgentAdapter,
  AgentRequest,
  AgentResult,
} from "./adapter.js";
import { runCapabilityProbe, runProcess, type ProcessResult } from "./process.js";
import { parseAgentResultEnvelope, redactAgentResult } from "./result-contract.js";
import { profileHash, type AgentProfile } from "./profile.js";
import type { ResolvedAgentProfile } from "./profile-registry.js";

export interface ClaudeAdapterOptions {
  command?: string;
  commandPrefix?: readonly string[];
  apiKey?: string | null;
  authMode?: "auto" | "api_key" | "subscription";
}

const CLAUDE_REQUIRED_FLAGS = [
  "--print",
  "--output-format",
  "--input-format",
  "--verbose",
  "--no-session-persistence",
  "--safe-mode",
  "--strict-mcp-config",
  "--mcp-config",
  "--tools",
  "--disable-slash-commands",
  "--setting-sources",
  "--permission-mode",
] as const;

export function claudeMissingCapabilities(capabilities: string): string[] {
  const flags = new Set(capabilities.match(/--?[A-Za-z][A-Za-z0-9-]*/g) ?? []);
  return CLAUDE_REQUIRED_FLAGS.filter((flag) => !flags.has(flag));
}

export function claudeAuthenticationAvailable(environment: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(environment.ANTHROPIC_API_KEY?.trim());
}

function processFailure(
  result: ProcessResult,
  authMode?: "api_key" | "subscription",
): AgentResult {
  const failureText = `${result.output}\n${result.error}`;
  const nonRetryableLimit = /\busage\s+limit\s+(?:reached|exhausted)\b|\bquota\s+(?:exhausted|depleted|reached)\b|\bcredits?\s+(?:exhausted|depleted)\b/i
    .test(failureText);
  const authenticationFailure = /\b401\b|authentication_error|oauth.{0,40}(?:expired|revoked)|(?:token|session).{0,40}(?:expired|revoked)|not logged in|unauthorized/i
    .test(failureText);
  const blocked = nonRetryableLimit || authenticationFailure;
  const diagnostics = result.lines
    .filter((line) => line.malformed)
    .map((line) => String(redactForPersistence(line.text)));
  const output = result.lines
    .filter((line) => line.stream === "stdout" && !line.malformed)
    .map((line) => line.text)
    .join("\n");
  const error = authenticationFailure
    ? [
        result.error.trim(),
        authMode === "api_key"
          ? "Claude API-key authentication was rejected; update ANTHROPIC_API_KEY"
          : "Claude subscription authentication expired; run claude and use /login",
      ].filter(Boolean).join("\n")
    : result.error || undefined;
  const status = blocked
    ? "unsupported"
    : result.status === "completed" ? "failed" : result.status;
  if (status === "failed") {
    return {
      status,
      output,
      error: error ?? "Claude process failed",
      transient: true,
      exitCode: result.exitCode,
      diagnostics,
    };
  }
  return {
    status,
    output,
    error,
    exitCode: result.exitCode,
    transient: blocked ? false : status === "timed_out",
    truncated: result.truncated,
    diagnostics,
  };
}

function inspectClaudeFinalText(line: string, capture: (text: string | undefined) => void): void {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (record.type === "result") capture(typeof record.result === "string" ? record.result : undefined);
}

function successfulProcessDiagnostics(result: ProcessResult): string[] {
  return result.lines
    .filter((line) => line.malformed)
    .map((line) => String(redactForPersistence(line.text)));
}

function parseFinalClaudeResult(
  result: ProcessResult,
  finalText: string | undefined,
  sensitiveValues: readonly string[],
): AgentResult {
  const processDiagnostics = successfulProcessDiagnostics(result);
  try {
    if (finalText === undefined) throw new Error("Agent result protocol error: final agent text is missing");
    const parsed = redactAgentResult(parseAgentResultEnvelope(finalText), sensitiveValues);
    if (parsed.status === "needs_input") return parsed;
    return {
      ...parsed,
      exitCode: result.exitCode,
      diagnostics: processDiagnostics,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      exitCode: result.exitCode,
      diagnostics: [...processDiagnostics, String(redactForPersistence(message, sensitiveValues))],
    };
  }
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude_code_cli";
  readonly name = "claude";
  private readonly command: string;
  private readonly commandPrefix: readonly string[];
  private readonly apiKey: string | undefined;
  private readonly authMode: "auto" | "api_key" | "subscription";

  constructor(options: ClaudeAdapterOptions = {}) {
    this.command = options.command ?? "claude";
    this.commandPrefix = options.commandPrefix ?? [];
    this.apiKey = options.apiKey === undefined ? process.env.ANTHROPIC_API_KEY : options.apiKey ?? undefined;
    this.authMode = options.authMode ?? "auto";
  }

  async availability(profile?: AgentProfile): Promise<AdapterAvailability> {
    const apiKey = this.apiKey?.trim();
    if (profile !== undefined && (profile.adapter !== this.id || profile.authMode !== "subscription")) {
      return { status: "unavailable", reason: `Claude profile ${profile.id} is incompatible with this adapter` };
    }
    const selectedAuthMode = profile !== undefined
      ? "subscription"
      : this.authMode === "auto"
      ? apiKey ? "api_key" : "subscription"
      : this.authMode;
    if (selectedAuthMode === "api_key" && !apiKey) {
      return { status: "unavailable", reason: "Claude API-key authentication is unavailable" };
    }
    const environment: NodeJS.ProcessEnv = { HOME: homedir() };
    if (process.env.CLAUDE_CONFIG_DIR) environment.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
    if (selectedAuthMode === "api_key") environment.ANTHROPIC_API_KEY = apiKey;
    try {
      const help = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "--help"],
        timeoutMs: 5_000,
        env: environment,
      });
      if (help.status !== "completed") {
        return { status: "unavailable", reason: "Claude CLI is unavailable" };
      }
      const missing = claudeMissingCapabilities(`${help.output}\n${help.error}`);
      if (missing.length > 0) {
        return {
          status: "unavailable",
          reason: `Claude is missing required capabilities: ${missing.join(", ")}`,
        };
      }
      if (selectedAuthMode === "api_key") return { status: "ready" };

      const auth = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "auth", "status"],
        timeoutMs: 5_000,
        env: environment,
      });
      if (auth.status !== "completed") {
        return { status: "unavailable", reason: "Claude subscription authentication is unavailable" };
      }
      try {
        const parsed = JSON.parse(auth.output) as { loggedIn?: unknown };
        return parsed.loggedIn === true
          ? { status: "ready" }
          : { status: "unavailable", reason: "Claude subscription authentication is unavailable" };
      } catch {
        return { status: "unavailable", reason: "Claude subscription authentication is unavailable" };
      }
    } catch {
      return { status: "unavailable", reason: "Claude availability probe failed" };
    }
  }

  async start(
    request: AgentRequest,
    signal: AbortSignal,
    resolvedProfile?: ResolvedAgentProfile,
  ): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    const apiKey = this.apiKey?.trim();
    const profile = resolvedProfile?.profile;
    if (
      profile !== undefined
      && (
        profile.adapter !== this.id
        || profile.authMode !== "subscription"
        || resolvedProfile?.profileHash !== profileHash(profile)
      )
    ) {
      return {
        status: "unsupported",
        output: "",
        error: `Claude profile ${profile.id} is incompatible with this adapter`,
        transient: false,
      };
    }
    const selectedAuthMode = profile !== undefined
      ? "subscription"
      : this.authMode === "auto"
      ? apiKey ? "api_key" : "subscription"
      : this.authMode;
    if (selectedAuthMode === "api_key" && !apiKey) {
      return {
        status: "unsupported",
        output: "",
        error: "Claude authentication is unavailable; set ANTHROPIC_API_KEY",
        transient: false,
      };
    }
    const claudeConfigDirectory = join(request.homeDirectory, ".claude");
    mkdirSync(claudeConfigDirectory, { recursive: true, mode: 0o700 });
    const mcpConfig = join(request.homeDirectory, "empty-mcp.json");
    writeFileSync(mcpConfig, '{"mcpServers":{}}\n', { encoding: "utf8", flag: "wx", mode: 0o600 });
    const environment: NodeJS.ProcessEnv = {
      HOME: request.homeDirectory,
      CLAUDE_CONFIG_DIR: claudeConfigDirectory,
    };
    if (selectedAuthMode === "api_key") environment.ANTHROPIC_API_KEY = apiKey;
    let helpIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
    let help: ProcessResult;
    try {
      help = await runProcess({
        command: this.command,
        args: [...this.commandPrefix, "--help"],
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
    if (help.status === "cancelled") return processFailure(help, selectedAuthMode);

    const capabilities = `${help.output}\n${help.error}`;
    const missing = claudeMissingCapabilities(capabilities);
    if (help.status !== "completed" || missing.length > 0) {
      return {
        status: "unsupported",
        output: "",
        error: `Claude is missing required capabilities: ${missing.join(", ") || "--help"}`,
      };
    }

    if (selectedAuthMode === "subscription") {
      let authIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
      let auth: ProcessResult;
      try {
        auth = await runProcess({
          command: this.command,
          args: [...this.commandPrefix, "auth", "status"],
          stdin: "",
          signal,
          cwd: request.cwd,
          timeoutMs: Math.min(request.timeoutMs ?? 5_000, 5_000),
          maxOutputBytes: 64 * 1024,
          env: environment,
          onProcessStarted: (identity) => {
            authIdentity = identity;
            request.onProcessStarted(identity);
          },
        });
      } finally {
        if (authIdentity !== undefined) request.onProcessFinished(authIdentity);
      }
      if (auth.status === "cancelled") return processFailure(auth, selectedAuthMode);
      let loggedIn = false;
      if (auth.status === "completed") {
        try {
          const status = JSON.parse(auth.output) as { loggedIn?: unknown };
          loggedIn = status.loggedIn === true;
        } catch {}
      }
      if (!loggedIn) {
        return {
          status: "unsupported",
          output: "",
          error: "Claude subscription login is required; run claude and use /login",
          transient: false,
        };
      }
    }

    let processIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
    let finalText: string | undefined;
    let result: ProcessResult;
    try {
      result = await runProcess({
        command: this.command,
        args: [
          ...this.commandPrefix,
          ...(profile?.modelId === undefined ? [] : ["--model", profile.modelId]),
          "--print",
          "--verbose",
          "--no-session-persistence",
          "--safe-mode",
          "--strict-mcp-config",
          "--mcp-config",
          mcpConfig,
          "--tools",
          "",
          "--disable-slash-commands",
          "--setting-sources",
          "",
          "--permission-mode",
          "plan",
          "--output-format",
          "stream-json",
          "--input-format",
          "text",
        ],
        stdin: request.prompt,
        signal,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
        parseJsonLines: true,
        inspectRawStdoutLine: (line) => inspectClaudeFinalText(line, (text) => { finalText = text; }),
        env: environment,
        onProcessStarted: (identity) => {
          processIdentity = identity;
          request.onProcessStarted(identity);
        },
      });
    } finally {
      if (processIdentity !== undefined) request.onProcessFinished(processIdentity);
    }
    if (result.status !== "completed") return processFailure(result, selectedAuthMode);
    const sensitiveValues = Object.values(environment)
      .filter((value): value is string => value !== undefined && value.length > 0);
    const normalized = parseFinalClaudeResult(result, finalText, sensitiveValues);
    finalText = undefined;
    return normalized;
  }
}
