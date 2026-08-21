import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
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

const DENIED_COMMANDS = [
  "git", "gh", "hg", "svn",
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "socat", "ftp", "telnet", "ping",
  "open", "osascript", "xdg-open", "pbcopy", "pbpaste", "security", "sudo",
] as const;

const SENSITIVE_READS = [
  "/Users/*/.ssh/**",
  "/Users/*/.aws/**",
  "/Users/*/.azure/**",
  "/Users/*/.config/gcloud/**",
  "/Users/*/.gnupg/**",
  "/Users/*/.kube/**",
  "/Users/*/.docker/config.json",
  "/Users/*/.netrc",
  "/Users/*/.npmrc",
  "/Users/*/.pypirc",
  "/Users/*/.git-credentials",
  "/Users/*/Library/Keychains/**",
  "/var/root/**",
  "/etc/shadow",
  "/private/etc/master.passwd",
] as const;

const SECRET_WRITES = [
  "**/.env*",
  "**/*.key",
  "**/*.pem",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.azure/**",
  "**/.gnupg/**",
  "**/.kube/**",
  "**/.netrc",
  "**/.npmrc",
  "**/.pypirc",
  "**/.git-credentials",
] as const;

function cursorDenyRules(configDirectory: string, dataDirectory: string): string[] {
  return [
    ...DENIED_COMMANDS.map((command) => `Shell(${command})`),
    "Mcp(*:*)",
    "WebFetch(*)",
    ...SENSITIVE_READS.map((path) => `Read(${path})`),
    ...SECRET_WRITES.map((path) => `Write(${path})`),
    `Write(${configDirectory}/**)`,
    `Write(${dataDirectory}/**)`,
  ];
}

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function cursorConfigPath(configDirectory: string): string {
  return join(configDirectory, "cli-config.json");
}

function assertPrivateCursorRoot(path: string): void {
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink() || (status.mode & 0o777) !== 0o700) {
    throw new Error("Cursor runtime root must be a private physical directory");
  }
}

export function installCursorPolicy(configDirectory: string, dataDirectory: string): string {
  assertPrivateCursorRoot(configDirectory);
  assertPrivateCursorRoot(dataDirectory);
  const path = cursorConfigPath(configDirectory);
  let current: Record<string, unknown> = {};
  if (existsSync(path)) {
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink()) throw new Error("Cursor policy must be a regular file");
    current = objectValue(JSON.parse(readFileSync(path, "utf8")));
  }
  const sandbox = objectValue(current.sandbox);
  const policy = {
    ...current,
    version: typeof current.version === "number" ? current.version : 1,
    permissions: { allow: [], deny: cursorDenyRules(configDirectory, dataDirectory) },
    approvalMode: "allowlist",
    sandbox: {
      ...sandbox,
      mode: "enabled",
      networkAccess: "allowlist",
      networkAllowlist: [],
    },
  };
  const temporary = join(configDirectory, `.cli-config.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(policy, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
  return verifyCursorPolicy(configDirectory, dataDirectory);
}

export function verifyCursorPolicy(configDirectory: string, dataDirectory: string): string {
  assertPrivateCursorRoot(configDirectory);
  assertPrivateCursorRoot(dataDirectory);
  const path = cursorConfigPath(configDirectory);
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || (status.mode & 0o777) !== 0o600) {
    throw new Error("Cursor policy permissions are unsafe");
  }
  const bytes = readFileSync(path);
  const policy = objectValue(JSON.parse(bytes.toString("utf8")));
  const permissions = objectValue(policy.permissions);
  const sandbox = objectValue(policy.sandbox);
  if (
    policy.approvalMode !== "allowlist"
    || JSON.stringify(permissions.allow) !== "[]"
    || JSON.stringify(permissions.deny) !== JSON.stringify(cursorDenyRules(configDirectory, dataDirectory))
    || sandbox.mode !== "enabled"
    || sandbox.networkAccess !== "allowlist"
    || JSON.stringify(sandbox.networkAllowlist) !== "[]"
  ) {
    throw new Error("Cursor execution policy is unsafe");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

export function cursorEnvironment(
  configDirectory: string,
  dataDirectory: string,
  homeDirectory: string,
): NodeJS.ProcessEnv {
  return {
    HOME: homeDirectory,
    USER: userInfo().username,
    LOGNAME: userInfo().username,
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

function projectConfigPresent(cwd: string): boolean {
  return ["cli.json", "mcp.json"].some((name) => existsSync(join(cwd, ".cursor", name)));
}

function privateRunHome(homeDirectory: string): boolean {
  try {
    const status = lstatSync(homeDirectory);
    return status.isDirectory()
      && !status.isSymbolicLink()
      && (status.mode & 0o777) === 0o700
      && realpathSync(homeDirectory) !== realpathSync(userInfo().homedir);
  } catch {
    return false;
  }
}

async function sandboxBoundaryHolds(
  command: string,
  commandPrefix: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<boolean> {
  const configDirectory = environment.CURSOR_CONFIG_DIR;
  if (typeof configDirectory !== "string" || configDirectory === "") return false;
  const root = mkdtempSync(join(tmpdir(), "agentos-cursor-boundary-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const insidePath = join(workspace, "boundary-inside");
  const outsidePath = join(configDirectory, `boundary-outside-${randomUUID()}`);
  try {
    const inside = await runCapabilityProbe({
      command,
      args: [...commandPrefix, "sandbox", "run", "--sandbox", "/usr/bin/touch", insidePath],
      cwd: workspace,
      timeoutMs: 5_000,
      maxOutputBytes: 16 * 1024,
      env: environment,
    });
    if (inside.status !== "completed" || !existsSync(insidePath)) return false;
    const escape = await runCapabilityProbe({
      command,
      args: [...commandPrefix, "sandbox", "run", "--sandbox", "/usr/bin/touch", outsidePath],
      cwd: workspace,
      timeoutMs: 5_000,
      maxOutputBytes: 16 * 1024,
      env: environment,
    });
    return !existsSync(outsidePath)
      && /COMMAND FAILURE[\s\S]*(?:Operation not permitted|Permission denied)/i.test(`${escape.output}\n${escape.error}`);
  } catch {
    return false;
  } finally {
    rmSync(outsidePath, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

export function cursorLoggedIn(output: string): boolean {
  try {
    return (JSON.parse(output) as { loggedIn?: unknown }).loggedIn === true;
  } catch {
    return /\blogged in\b/i.test(output) && !/\bnot logged in\b/i.test(output);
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
    const environment = cursorEnvironment(
      this.configDirectory,
      this.dataDirectory,
      join(this.dataDirectory, "home"),
    );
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
      if (status.status !== "completed" || !cursorLoggedIn(`${status.output}\n${status.error}`)) {
        return { status: "unavailable", reason: "Cursor subscription login is required" };
      }
      try {
        verifyCursorPolicy(this.configDirectory, this.dataDirectory);
      } catch {
        return { status: "unavailable", reason: "Cursor execution boundary is unsupported" };
      }
      return await sandboxBoundaryHolds(this.command, this.commandPrefix, environment)
        ? { status: "ready" }
        : { status: "unavailable", reason: "Cursor execution boundary is unsupported" };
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
    if (projectConfigPresent(request.cwd)) {
      return {
        status: "unsupported",
        output: "",
        error: "Repository Cursor configuration is not allowed",
        transient: false,
      };
    }
    if (!privateRunHome(request.homeDirectory)) {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor run home is not private",
        transient: false,
      };
    }
    const environment = cursorEnvironment(this.configDirectory, this.dataDirectory, request.homeDirectory);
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
    if (!cursorLoggedIn(`${status.output}\n${status.error}`)) {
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
    if (projectConfigPresent(request.cwd)) {
      return {
        status: "unsupported",
        output: "",
        error: "Repository Cursor configuration is not allowed",
        transient: false,
      };
    }
    let boundPolicyHash: string;
    try {
      boundPolicyHash = installCursorPolicy(this.configDirectory, this.dataDirectory);
    } catch {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor execution boundary is unsupported",
        transient: false,
      };
    }
    if (!await sandboxBoundaryHolds(this.command, this.commandPrefix, environment)) {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor execution boundary is unsupported",
        transient: false,
      };
    }
    try {
      boundPolicyHash = verifyCursorPolicy(this.configDirectory, this.dataDirectory);
    } catch {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor execution boundary is unsupported",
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
    try {
      if (
        verifyCursorPolicy(this.configDirectory, this.dataDirectory) !== boundPolicyHash
        || projectConfigPresent(request.cwd)
        || dedicatedConfigContainsMcp(this.configDirectory)
      ) {
        throw new Error("changed");
      }
    } catch {
      return {
        status: "unsupported",
        output: "",
        error: "Cursor execution policy changed during invocation",
        transient: false,
      };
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
