import { mkdirSync } from "node:fs";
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

export interface CodexAdapterOptions {
  command?: string;
  commandPrefix?: readonly string[];
  apiKey?: string | null;
  authMode?: "auto" | "api_key" | "subscription";
  codexHome?: string;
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

export const CODEX_PERMISSION_PROFILE_NAME = "agentos-readonly";
export const CODEX_PERMISSION_PROFILE_CONFIG =
  'permissions.agentos-readonly={ filesystem = { ":root" = "deny", ":minimal" = "read", ":workspace_roots" = { "." = "read" } }, network = { enabled = false } }';

export function codexPermissionProfileProbeArgs(cwd: string): string[] {
  return [
    "sandbox",
    "--permission-profile",
    CODEX_PERMISSION_PROFILE_NAME,
    "-C",
    cwd,
    "--config",
    CODEX_PERMISSION_PROFILE_CONFIG,
    "/usr/bin/true",
  ];
}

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
          ? "Codex API-key authentication was rejected; update OPENAI_API_KEY"
          : "Codex subscription authentication expired; run codex login",
      ].filter(Boolean).join("\n")
    : result.error || undefined;
  const status = blocked
    ? "unsupported"
    : result.status === "completed" ? "failed" : result.status;
  if (status === "failed") {
    return {
      status,
      output,
      error: error ?? "Codex process failed",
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

function inspectCodexFinalText(line: string, capture: (text: string | undefined) => void): void {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (record.type !== "item.completed" || record.item === null || typeof record.item !== "object") return;
  const item = record.item as Record<string, unknown>;
  if (item.type === "agent_message") capture(typeof item.text === "string" ? item.text : undefined);
}

function successfulProcessDiagnostics(result: ProcessResult): string[] {
  return result.lines
    .filter((line) => line.malformed)
    .map((line) => String(redactForPersistence(line.text)));
}

function parseFinalCodexResult(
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

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex_cli";
  readonly name = "codex";
  private readonly command: string;
  private readonly commandPrefix: readonly string[];
  private readonly apiKey: string | undefined;
  private readonly authMode: "auto" | "api_key" | "subscription";
  private readonly codexHome: string;

  constructor(options: CodexAdapterOptions = {}) {
    this.command = options.command ?? "codex";
    this.commandPrefix = options.commandPrefix ?? [];
    this.apiKey = options.apiKey === undefined ? process.env.OPENAI_API_KEY : options.apiKey ?? undefined;
    this.authMode = options.authMode ?? "auto";
    this.codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  }

  async availability(profile?: AgentProfile): Promise<AdapterAvailability> {
    const apiKey = this.apiKey?.trim();
    if (profile !== undefined && (profile.adapter !== this.id || profile.authMode !== "subscription")) {
      return { status: "unavailable", reason: `Codex profile ${profile.id} is incompatible with this adapter` };
    }
    const selectedAuthMode = profile !== undefined
      ? "subscription"
      : this.authMode === "auto"
      ? apiKey ? "api_key" : "subscription"
      : this.authMode;
    if (selectedAuthMode === "api_key" && !apiKey) {
      return { status: "unavailable", reason: "Codex API-key authentication is unavailable" };
    }
    const environment: NodeJS.ProcessEnv = {
      HOME: homedir(),
      CODEX_HOME: this.codexHome,
    };
    if (selectedAuthMode === "api_key") environment.OPENAI_API_KEY = apiKey;
    try {
      const help = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "exec", "--help"],
        timeoutMs: 5_000,
        env: environment,
      });
      if (help.status !== "completed") {
        return { status: "unavailable", reason: "Codex CLI is unavailable" };
      }
      const missing = codexCapabilityStatus(`${help.output}\n${help.error}`).missing;
      if (missing.length > 0) {
        return {
          status: "unavailable",
          reason: `Codex is missing required capabilities: ${missing.join(", ")}`,
        };
      }
      if (selectedAuthMode === "api_key") return { status: "ready" };

      const profile = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, ...codexPermissionProfileProbeArgs(process.cwd())],
        cwd: process.cwd(),
        timeoutMs: 5_000,
        env: environment,
      });
      if (profile.status !== "completed") {
        return { status: "unavailable", reason: "Codex named permission profile is unavailable" };
      }
      const auth = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "login", "status"],
        timeoutMs: 5_000,
        env: environment,
      });
      return auth.status === "completed"
        ? { status: "ready" }
        : { status: "unavailable", reason: "Codex subscription authentication is unavailable" };
    } catch {
      return { status: "unavailable", reason: "Codex availability probe failed" };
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
        error: `Codex profile ${profile.id} is incompatible with this adapter`,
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
        error: "Codex authentication is unavailable; set OPENAI_API_KEY",
        transient: false,
      };
    }
    const codexHome = selectedAuthMode === "api_key"
      ? join(request.homeDirectory, ".codex")
      : this.codexHome;
    if (selectedAuthMode === "api_key") mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const environment: NodeJS.ProcessEnv = {
      HOME: request.homeDirectory,
      CODEX_HOME: codexHome,
    };
    if (selectedAuthMode === "api_key") environment.OPENAI_API_KEY = apiKey;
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
      if (help.status === "cancelled") return processFailure(help, selectedAuthMode);

      const capabilities = `${help.output}\n${help.error}`;
      const { missing, approvalFlag } = codexCapabilityStatus(capabilities);
      if (help.status !== "completed" || missing.length > 0) {
        return {
          status: "unsupported",
          output: "",
          error: `Codex is missing required capabilities: ${missing.join(", ") || "exec --help"}`,
        };
      }

      if (selectedAuthMode === "subscription") {
        let profileIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
        let profile: ProcessResult;
        try {
          profile = await runProcess({
            command: this.command,
            args: [...this.commandPrefix, ...codexPermissionProfileProbeArgs(request.cwd)],
            stdin: "",
            signal,
            cwd: request.cwd,
            timeoutMs: Math.min(request.timeoutMs ?? 5_000, 5_000),
            maxOutputBytes: 64 * 1024,
            env: environment,
            onProcessStarted: (identity) => {
              profileIdentity = identity;
              request.onProcessStarted(identity);
            },
          });
        } finally {
          if (profileIdentity !== undefined) request.onProcessFinished(profileIdentity);
        }
        if (profile.status === "cancelled") return processFailure(profile, selectedAuthMode);
        if (profile.status !== "completed") {
          return {
            status: "unsupported",
            output: "",
            error: "Codex permission profile is unsupported by the installed CLI",
            transient: false,
          };
        }

        let loginIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
        let login: ProcessResult;
        try {
          login = await runProcess({
            command: this.command,
            args: [...this.commandPrefix, "login", "status"],
            stdin: "",
            signal,
            cwd: request.cwd,
            timeoutMs: Math.min(request.timeoutMs ?? 5_000, 5_000),
            maxOutputBytes: 64 * 1024,
            env: environment,
            onProcessStarted: (identity) => {
              loginIdentity = identity;
              request.onProcessStarted(identity);
            },
          });
        } finally {
          if (loginIdentity !== undefined) request.onProcessFinished(loginIdentity);
        }
        if (login.status === "cancelled") return processFailure(login, selectedAuthMode);
        if (login.status !== "completed") {
          return {
            status: "unsupported",
            output: "",
            error: "Codex subscription login is required; run codex login",
            transient: false,
          };
        }
      }

      const approvalArgs = approvalFlag === "--ask-for-approval"
        ? ["--ask-for-approval", "never"]
        : [approvalFlag!, 'approval_policy="never"'];
      const safetyArgs = selectedAuthMode === "api_key"
        ? ["--sandbox", "read-only", ...approvalArgs]
        : [
            ...approvalArgs,
            "--config",
            'default_permissions="agentos-readonly"',
            "--config",
            CODEX_PERMISSION_PROFILE_CONFIG,
          ];
      let processIdentity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
      let finalText: string | undefined;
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
            ...(profile?.modelId === undefined ? [] : ["--model", profile.modelId]),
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
          inspectRawStdoutLine: (line) => inspectCodexFinalText(line, (text) => { finalText = text; }),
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
      const normalized = parseFinalCodexResult(result, finalText, sensitiveValues);
      finalText = undefined;
      return normalized;
  }
}
