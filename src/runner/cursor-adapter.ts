import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

import { redactForPersistence } from "../core/redaction.js";
import type {
  AdapterAvailability,
  AgentAdapter,
  AgentProviderMetadata,
  AgentRequest,
  AgentResult,
} from "./adapter.js";
import { runCapabilityProbe, runProcess, type ProcessResult } from "./process.js";
import { parseAgentResultEnvelope, redactAgentResult } from "./result-contract.js";
import { profileHash, type AgentProfile } from "./profile.js";
import type { ResolvedAgentProfile } from "./profile-registry.js";

export interface CursorAdapterOptions {
  command?: string;
  commandPrefix?: readonly string[];
  configDirectory: string;
  dataDirectory: string;
}

const REQUIRED_FLAGS = ["--print", "--output-format", "--force"] as const;

export function cursorEnvironment(configDirectory: string, dataDirectory: string): NodeJS.ProcessEnv {
  return {
    HOME: userInfo().homedir,
    USER: userInfo().username,
    CURSOR_CONFIG_DIR: configDirectory,
    CURSOR_DATA_DIR: dataDirectory,
  };
}

export function cursorMissingCapabilities(helpText: string): string[] {
  const flags = new Set(helpText.match(/--?[A-Za-z][A-Za-z0-9-]*/g) ?? []);
  return REQUIRED_FLAGS.filter((flag) => !flags.has(flag));
}

function dedicatedConfigContainsMcp(configDirectory: string): boolean {
  return existsSync(join(configDirectory, "mcp.json"));
}

function loggedIn(result: Pick<ProcessResult, "status" | "output">): boolean {
  if (result.status !== "completed") return false;
  try {
    return (JSON.parse(result.output) as { loggedIn?: unknown }).loggedIn === true;
  } catch {
    return /\blogged in\b/i.test(result.output) && !/\bnot logged in\b/i.test(result.output);
  }
}

function redactCursorLine(text: string, sensitiveValues: readonly string[]): string {
  try {
    return JSON.stringify(redactForPersistence(JSON.parse(text), sensitiveValues));
  } catch {
    return String(redactForPersistence(text, sensitiveValues));
  }
}

function processFailure(
  result: ProcessResult,
  extraDiagnostics: readonly string[] = [],
  providerMetadata?: AgentProviderMetadata,
  sensitiveValues: readonly string[] = [],
): AgentResult {
  const failureText = `${result.output}\n${result.error}`;
  const exhausted = /\busage\s+limit\s+(?:reached|exhausted)\b|\bquota\s+(?:exhausted|depleted|reached)\b|\bcredits?\s+(?:exhausted|depleted)\b/i
    .test(failureText);
  const authenticationFailure = /\b401\b|authentication_error|oauth.{0,40}(?:expired|revoked)|(?:token|session).{0,40}(?:expired|revoked)|not logged in|unauthorized/i
    .test(failureText);
  const blocked = exhausted || authenticationFailure;
  const diagnostics = [
    ...extraDiagnostics,
    ...result.lines
      .filter((line) => line.malformed)
      .map((line) => redactCursorLine(line.text, sensitiveValues)),
  ];
  const output = "";
  const redactedError = String(redactForPersistence(result.error, sensitiveValues));
  const error = authenticationFailure
    ? [redactedError.trim(), "Cursor subscription authentication expired; run cursor login"].filter(Boolean).join("\n")
    : redactedError || undefined;
  const status = blocked ? "unsupported" : result.status === "completed" ? "failed" : result.status;
  if (status === "failed") {
    return {
      status,
      output,
      error: error ?? "Cursor process failed",
      transient: true,
      exitCode: result.exitCode,
      diagnostics,
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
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
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  };
}

interface CursorStreamState {
  finalText?: string;
  cliVersion?: string;
  model?: string;
}

function boundedProviderField(
  value: unknown,
  maxLength: number,
  sensitiveValues: readonly string[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = String(redactForPersistence(value, sensitiveValues)).trim().slice(0, maxLength);
  return redacted === "" ? undefined : redacted;
}

function inspectCursorEvent(
  line: string,
  state: CursorStreamState,
  sensitiveValues: readonly string[],
): void {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (
    (record.type === "system" && record.subtype === "init")
    || record.type === "result"
  ) {
    state.cliVersion = boundedProviderField(record.version, 100, sensitiveValues) ?? state.cliVersion;
    state.model = boundedProviderField(record.model, 200, sensitiveValues) ?? state.model;
  }
  if (record.type === "result" && record.subtype === "success") {
    state.finalText = typeof record.result === "string" ? record.result : undefined;
  }
}

function providerMetadata(state: CursorStreamState): AgentProviderMetadata | undefined {
  return state.cliVersion === undefined && state.model === undefined
    ? undefined
    : {
        ...(state.cliVersion === undefined ? {} : { cliVersion: state.cliVersion }),
        ...(state.model === undefined ? {} : { model: state.model }),
      };
}

function parseFinalCursorResult(
  result: ProcessResult,
  finalText: string | undefined,
  sensitiveValues: readonly string[],
  metadata?: AgentProviderMetadata,
): AgentResult {
  const diagnostics = [
    ...result.lines
      .filter((line) => line.malformed)
      .map((line) => String(redactForPersistence(line.text, sensitiveValues))),
  ];
  try {
    if (finalText === undefined) throw new Error("Agent result protocol error: final Cursor result is missing");
    const parsed = redactAgentResult(parseAgentResultEnvelope(finalText), sensitiveValues);
    if (parsed.status === "needs_input") {
      return { ...parsed, ...(metadata === undefined ? {} : { providerMetadata: metadata }) };
    }
    return {
      ...parsed,
      exitCode: result.exitCode,
      diagnostics,
      ...(metadata === undefined ? {} : { providerMetadata: metadata }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      exitCode: result.exitCode,
      diagnostics: [...diagnostics, String(redactForPersistence(message, sensitiveValues))],
      ...(metadata === undefined ? {} : { providerMetadata: metadata }),
    };
  }
}

export class CursorAdapter implements AgentAdapter {
  readonly id = "cursor_agent_cli";
  readonly name = "cursor";
  private readonly command: string;
  private readonly commandPrefix: readonly string[];
  private readonly configDirectory: string;
  private readonly dataDirectory: string;

  constructor(options: CursorAdapterOptions) {
    this.command = options.command ?? "cursor-agent";
    this.commandPrefix = options.commandPrefix ?? [];
    this.configDirectory = options.configDirectory;
    this.dataDirectory = options.dataDirectory;
  }

  async availability(profile?: AgentProfile): Promise<AdapterAvailability> {
    if (profile !== undefined && (profile.adapter !== this.id || profile.authMode !== "subscription")) {
      return { status: "unavailable", reason: `Cursor profile ${profile.id} is incompatible with this adapter` };
    }
    if (dedicatedConfigContainsMcp(this.configDirectory)) {
      return { status: "unavailable", reason: "Cursor dedicated configuration contains MCP" };
    }
    const environment = cursorEnvironment(this.configDirectory, this.dataDirectory);
    try {
      const version = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "--version"],
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
        env: environment,
      });
      if (version.status !== "completed") return { status: "unavailable", reason: "Cursor CLI is unavailable" };
      const help = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "--help"],
        timeoutMs: 5_000,
        env: environment,
      });
      if (help.status !== "completed") return { status: "unavailable", reason: "Cursor CLI is unavailable" };
      const missing = cursorMissingCapabilities(`${help.output}\n${help.error}`);
      if (missing.length > 0) {
        return { status: "unavailable", reason: `Cursor is missing required capabilities: ${missing.join(", ")}` };
      }
      const sandbox = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "sandbox", "run", "--help"],
        timeoutMs: 5_000,
        env: environment,
      });
      if (sandbox.status !== "completed") return { status: "unavailable", reason: "Cursor sandbox capability is unavailable" };
      const status = await runCapabilityProbe({
        command: this.command,
        args: [...this.commandPrefix, "status"],
        timeoutMs: 5_000,
        env: environment,
      });
      return status.status === "completed" && loggedIn(status)
        ? { status: "ready" }
        : { status: "unavailable", reason: "Cursor subscription login is required" };
    } catch {
      return { status: "unavailable", reason: "Cursor CLI is unavailable" };
    }
  }

  async start(
    request: AgentRequest,
    signal: AbortSignal,
    resolvedProfile?: ResolvedAgentProfile,
  ): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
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
        error: `Cursor profile ${profile.id} is incompatible with this adapter`,
        transient: false,
      };
    }
    if (dedicatedConfigContainsMcp(this.configDirectory)) {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor dedicated configuration contains MCP",
        transient: false,
      };
    }
    const environment = cursorEnvironment(this.configDirectory, this.dataDirectory);
    const sensitiveValues = Object.values(environment)
      .filter((value): value is string => value !== undefined && value.length > 0);
    const probe = async (args: readonly string[], maxOutputBytes = 64 * 1024): Promise<ProcessResult> => {
      let identity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
      try {
        return await runProcess({
          command: this.command,
          args: [...this.commandPrefix, ...args],
          stdin: "",
          signal,
          cwd: request.cwd,
          timeoutMs: Math.min(request.timeoutMs ?? 5_000, 5_000),
          maxOutputBytes,
          env: environment,
          onProcessStarted: (started) => {
            identity = started;
            request.onProcessStarted(started);
          },
        });
      } finally {
        if (identity !== undefined) request.onProcessFinished(identity);
      }
    };
    const version = await probe(["--version"], 4_096);
    if (version.status === "cancelled") return processFailure(version, [], undefined, sensitiveValues);
    if (version.status !== "completed") {
      return { status: "unsupported", output: "", error: "Cursor CLI is unavailable", transient: false };
    }
    const help = await probe(["--help"]);
    if (help.status === "cancelled") return processFailure(help, [], undefined, sensitiveValues);
    const missing = cursorMissingCapabilities(`${help.output}\n${help.error}`);
    if (help.status !== "completed" || missing.length > 0) {
      return {
        status: "unsupported",
        output: "",
        error: `Cursor is missing required capabilities: ${missing.join(", ") || "--help"}`,
        transient: false,
      };
    }
    const sandbox = await probe(["sandbox", "run", "--help"]);
    if (sandbox.status === "cancelled") return processFailure(sandbox, [], undefined, sensitiveValues);
    if (sandbox.status !== "completed") {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor sandbox capability is unavailable",
        transient: false,
      };
    }
    const status = await probe(["status"]);
    if (status.status === "cancelled") return processFailure(status, [], undefined, sensitiveValues);
    if (!loggedIn(status)) {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor subscription login is required; run cursor login",
        transient: false,
      };
    }
    const enable = await probe(["sandbox", "enable"]);
    if (enable.status === "cancelled") return processFailure(enable, [], undefined, sensitiveValues);
    if (enable.status !== "completed") {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor sandbox enablement is unavailable",
        transient: false,
      };
    }
    if (dedicatedConfigContainsMcp(this.configDirectory)) {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor dedicated configuration contains MCP",
        transient: false,
      };
    }

    let identity: Parameters<AgentRequest["onProcessStarted"]>[0] | undefined;
    const streamState: CursorStreamState = {};
    let result: ProcessResult;
    try {
      result = await runProcess({
        command: this.command,
        args: [
          ...this.commandPrefix,
          "-p",
          "--output-format",
          "stream-json",
          ...(request.allowWorkspaceWrites === true ? ["--force"] : []),
        ],
        stdin: request.prompt,
        signal,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
        parseJsonLines: true,
        inspectRawStdoutLine: (line) => inspectCursorEvent(line, streamState, sensitiveValues),
        env: environment,
        onProcessStarted: (started) => {
          identity = started;
          request.onProcessStarted(started);
        },
      });
    } finally {
      if (identity !== undefined) request.onProcessFinished(identity);
    }
    const metadata = providerMetadata(streamState);
    if (result.status !== "completed") return processFailure(result, [], metadata, sensitiveValues);
    if (result.truncated) {
      return {
        status: "failed",
        output: "",
        error: "Cursor output was truncated",
        transient: false,
        exitCode: result.exitCode,
        diagnostics: [
          ...result.lines
            .filter((line) => line.malformed)
            .map((line) => String(redactForPersistence(line.text, sensitiveValues))),
        ],
        ...(metadata === undefined ? {} : { providerMetadata: metadata }),
      };
    }
    const normalized = parseFinalCursorResult(result, streamState.finalText, sensitiveValues, metadata);
    streamState.finalText = undefined;
    return normalized;
  }
}
