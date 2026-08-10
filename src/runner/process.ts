import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import { redactForPersistence, sensitiveEnvironmentValues } from "../core/redaction.js";
import type { ProcessIdentity } from "./adapter.js";

export type ProcessStatus = "completed" | "failed" | "cancelled" | "timed_out";

export interface ProcessLine {
  stream: "stdout" | "stderr";
  text: string;
  value?: unknown;
  malformed?: boolean;
}

const rawProcessLineValues = new WeakMap<ProcessLine, unknown>();

export function rawProcessLineValue(line: ProcessLine): unknown {
  return rawProcessLineValues.get(line);
}

export interface ProcessRequest {
  command: string;
  args: readonly string[];
  stdin: string;
  signal: AbortSignal;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
  parseJsonLines?: boolean;
  onLine?: (line: ProcessLine) => void;
  onProcessStarted?: (identity: ProcessIdentity) => void;
}

export interface ProcessResult {
  status: ProcessStatus;
  output: string;
  error: string;
  exitCode?: number;
  signal?: NodeJS.Signals;
  truncated: boolean;
  lines: ProcessLine[];
}

export interface CapabilityProbeResult {
  status: "completed" | "failed" | "timed_out";
  output: string;
  error: string;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly result: Promise<ProcessResult>;
  cancel(): void;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
const PROCESS_WRAPPER = `
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const command = process.argv[2];
const args = JSON.parse(process.argv[3]);
const cleanupGraceMs = Number(process.argv[4]);
const gate = Buffer.alloc(1);
if (fs.readSync(3, gate, 0, 1, null) !== 1) process.exit(125);
const environment = { ...process.env };
delete environment.AGENTOS_PROCESS_TOKEN;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const groupMembers = () => {
  const result = spawnSync("ps", ["-axo", "pid=,pgid="], {
    detached: true,
    encoding: "utf8",
    env: environment,
  });
  if (result.status !== 0) return [];
  return result.stdout
    .split("\\n")
    .map((line) => line.trim().split(/\\s+/).map(Number))
    .filter(([pid, group]) => Number.isSafeInteger(pid) && group === process.pid && pid !== process.pid)
    .map(([pid]) => pid);
};
const signalMembers = (signal) => {
  for (const pid of groupMembers()) {
    try { process.kill(pid, signal); } catch (error) {
      if (!error || error.code !== "ESRCH") throw error;
    }
  }
};
let cleanupPromise;
const cleanupAndExit = (exitCode) => {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    signalMembers("SIGTERM");
    const gracefulDeadline = Date.now() + cleanupGraceMs;
    while (groupMembers().length > 0 && Date.now() < gracefulDeadline) await delay(10);
    signalMembers("SIGKILL");
    const forcedDeadline = Date.now() + 1000;
    while (groupMembers().length > 0 && Date.now() < forcedDeadline) await delay(10);
    process.exit(exitCode);
  })();
  return cleanupPromise;
};
process.on("SIGTERM", () => void cleanupAndExit(143));
const child = spawn(command, args, { env: environment, stdio: "inherit" });
child.once("error", (error) => {
  process.stderr.write(error.message + "\\n");
  void cleanupAndExit(127);
});
child.once("exit", (code, signal) => {
  void cleanupAndExit(signal ? 1 : (code ?? 1));
});
`;

const INHERITED_ENVIRONMENT = new Set([
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "PATH",
  "SHELL",
  "TERM",
  "TMP",
  "TMPDIR",
  "TEMP",
]);

const ENVIRONMENT_OVERRIDE_ALLOWLIST = new Set([
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "COLORTERM",
  "HOME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "NO_COLOR",
  "OPENAI_API_KEY",
  "PATH",
  "SHELL",
  "TERM",
  "TMP",
  "TMPDIR",
  "TEMP",
  "USER",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
]);

function allowedEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_ENVIRONMENT) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (ENVIRONMENT_OVERRIDE_ALLOWLIST.has(key) && value !== undefined) environment[key] = value;
  }
  return environment;
}

export async function runCapabilityProbe(request: {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
}): Promise<CapabilityProbeResult> {
  const result = await runProcess({
    command: request.command,
    args: request.args,
    stdin: "",
    signal: new AbortController().signal,
    cwd: request.cwd,
    env: request.env,
    timeoutMs: request.timeoutMs ?? 5_000,
    killGraceMs: 100,
    maxOutputBytes: request.maxOutputBytes ?? 64 * 1024,
  });
  return {
    status: result.status === "completed"
      ? "completed"
      : result.status === "timed_out"
        ? "timed_out"
        : "failed",
    output: result.output,
    error: result.error,
  };
}

function inspectProcessIdentity(pid: number, ownershipToken: string): ProcessIdentity | undefined {
  if (process.platform === "win32") return undefined;
  const processGroup = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], {
    encoding: "utf8",
    env: allowedEnvironment(),
  });
  const processStart = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: allowedEnvironment(),
  });
  const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
    encoding: "utf8",
    env: allowedEnvironment(),
  });
  if (processGroup.status !== 0 || processStart.status !== 0 || command.status !== 0) return undefined;
  const processGroupId = Number(processGroup.stdout.trim());
  const started = new Date(processStart.stdout.trim());
  if (!Number.isSafeInteger(processGroupId) || processGroupId < 1) return undefined;
  if (!Number.isFinite(started.valueOf())) return undefined;
  if (!command.stdout.includes(ownershipToken)) return undefined;
  return {
    pid,
    processGroupId,
    startedAt: started.toISOString(),
    ownershipToken,
  };
}

function processGroupExistsById(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    return true;
  }
}

export async function terminateOwnedProcessGroup(
  identity: ProcessIdentity,
  options: { killGraceMs?: number } = {},
): Promise<"terminated" | "not_running" | "unverified"> {
  if (process.platform === "win32") return "unverified";
  if (
    !Number.isSafeInteger(identity.pid)
    || identity.pid < 2
    || identity.processGroupId !== identity.pid
    || !Number.isFinite(Date.parse(identity.startedAt))
    || !/^[0-9a-f-]{36}$/.test(identity.ownershipToken)
  ) {
    return "unverified";
  }
  const actual = inspectProcessIdentity(identity.pid, identity.ownershipToken);
  if (!actual) {
    return processGroupExistsById(identity.processGroupId) ? "unverified" : "not_running";
  }
  if (
    actual.processGroupId !== identity.processGroupId
    || actual.startedAt !== identity.startedAt
    || actual.ownershipToken !== identity.ownershipToken
  ) {
    return "unverified";
  }

  try {
    process.kill(-identity.processGroupId, "SIGTERM");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return "not_running";
    throw error;
  }
  const deadline = Date.now() + (options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  while (Date.now() < deadline && processGroupExistsById(identity.processGroupId)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (processGroupExistsById(identity.processGroupId)) {
    try {
      process.kill(-identity.processGroupId, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
    }
  }
  return "terminated";
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

function processGroupExists(child: ChildProcess): boolean {
  if (process.platform === "win32" || child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    return true;
  }
}

interface LineCollector {
  write(chunk: Buffer): void;
  end(): void;
}

interface LineBudget {
  records: number;
  bytes: number;
}

function lineCollector(
  stream: ProcessLine["stream"],
  request: ProcessRequest,
  lines: ProcessLine[],
  maxBytes: number,
  budget: LineBudget,
  sensitiveValues: readonly string[],
): LineCollector {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const pendingLimit = maxBytes + Math.max(1_024, ...sensitiveValues.map((value) => Buffer.byteLength(value)));

  const emit = (text: string): void => {
    const recordOverhead = 64;
    if (budget.records <= 0 || budget.bytes < recordOverhead) return;
    const availableTextBytes = budget.bytes - recordOverhead;
    const rawFits = Buffer.byteLength(text) <= availableTextBytes;
    const rawValue = request.parseJsonLines && stream === "stdout" && rawFits
      ? (() => {
          try {
            return JSON.parse(text) as unknown;
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const sanitized = String(redactForPersistence(text, sensitiveValues));
    const encoded = Buffer.from(sanitized);
    const bounded = encoded.subarray(0, availableTextBytes).toString("utf8");
    budget.records -= 1;
    budget.bytes -= recordOverhead + Buffer.byteLength(bounded);
    const record: ProcessLine = { stream, text: bounded };
    if (request.parseJsonLines && stream === "stdout") {
      if (rawValue === undefined) record.malformed = true;
      else {
        rawProcessLineValues.set(record, rawValue);
        record.value = redactForPersistence(rawValue, sensitiveValues);
      }
    }
    lines.push(record);
    request.onLine?.(record);
  };

  return {
    write(chunk) {
      pending += decoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        emit(pending.slice(0, newline).replace(/\r$/, ""));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (Buffer.byteLength(pending) > pendingLimit) {
        pending = Buffer.from(pending).subarray(0, pendingLimit).toString("utf8");
      }
    },
    end() {
      pending += decoder.end();
      if (pending.length > 0) emit(pending);
    },
  };
}

export function startProcess(request: ProcessRequest): ProcessHandle {
  const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new Error("maxOutputBytes must be a positive integer");
  }

  const environment = allowedEnvironment(request.env);
  const overrideValues = Object.entries(request.env ?? {})
    .filter(([key, value]) => ENVIRONMENT_OVERRIDE_ALLOWLIST.has(key) && value !== undefined && value.length > 0)
    .map(([, value]) => value!);
  const sensitiveValues = [...new Set([
    ...sensitiveEnvironmentValues(environment),
    ...overrideValues,
  ])];
  const ownershipToken = randomUUID();
  const child = spawn(process.execPath, [
    "-e",
    PROCESS_WRAPPER,
    ownershipToken,
    request.command,
    JSON.stringify([...request.args]),
    String(request.killGraceMs ?? DEFAULT_KILL_GRACE_MS),
  ], {
    cwd: request.cwd,
    detached: process.platform !== "win32",
    env: { ...environment, AGENTOS_PROCESS_TOKEN: ownershipToken },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  if (request.onProcessStarted && child.pid !== undefined) {
    const identity = inspectProcessIdentity(child.pid, ownershipToken);
    if (!identity || identity.processGroupId !== child.pid) {
      signalProcessGroup(child, "SIGKILL");
      throw new Error("Unable to prove spawned process-group ownership");
    }
    try {
      request.onProcessStarted(identity);
    } catch (error) {
      signalProcessGroup(child, "SIGKILL");
      throw error;
    }
  }
  const startGate = child.stdio[3];
  if (!startGate || !("end" in startGate)) {
    signalProcessGroup(child, "SIGKILL");
    throw new Error("Unable to open process start gate");
  }
  startGate.end("1");

  const outputChunks: Buffer[] = [];
  const errorChunks: Buffer[] = [];
  const lines: ProcessLine[] = [];
  const lineBudget: LineBudget = {
    records: Math.max(1, Math.floor(maxOutputBytes / 64)),
    bytes: maxOutputBytes + 64,
  };
  const stdoutLines = lineCollector("stdout", request, lines, maxOutputBytes, lineBudget, sensitiveValues);
  const stderrLines = lineCollector("stderr", request, lines, maxOutputBytes, lineBudget, sensitiveValues);
  const rawCaptureLimit = maxOutputBytes + Math.max(
    1_024,
    ...sensitiveValues.map((value) => Buffer.byteLength(value)),
  );
  let capturedBytes = 0;
  let seenBytes = 0;
  let truncated = false;
  let termination: "cancelled" | "timed_out" | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let settled = false;
  let finishAfterKill: (() => void) | undefined;

  const capture = (chunk: Buffer, target: Buffer[]): void => {
    seenBytes += chunk.length;
    if (seenBytes > maxOutputBytes) truncated = true;
    const remaining = rawCaptureLimit - capturedBytes;
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    const bounded = chunk.subarray(0, remaining);
    target.push(bounded);
    capturedBytes += bounded.length;
    if (bounded.length < chunk.length) truncated = true;
  };

  child.stdout.on("data", (chunk: Buffer) => {
    capture(chunk, outputChunks);
    stdoutLines.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    capture(chunk, errorChunks);
    stderrLines.write(chunk);
  });

  const terminate = (reason: "cancelled" | "timed_out"): void => {
    if (settled || termination !== undefined) return;
    termination = reason;
    signalProcessGroup(child, "SIGTERM");
    killTimer = setTimeout(() => {
      signalProcessGroup(child, "SIGKILL");
      killTimer = undefined;
      finishAfterKill?.();
      finishAfterKill = undefined;
    }, request.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  };

  const abort = (): void => terminate("cancelled");
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  if (request.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => terminate("timed_out"), request.timeoutMs);
  }

  child.stdin.on("error", () => {});
  child.stdin.end(request.stdin);

  const result = new Promise<ProcessResult>((resolve) => {
    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null, spawnError?: Error): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      request.signal.removeEventListener("abort", abort);
      stdoutLines.end();
      stderrLines.end();
      let remainingBytes = maxOutputBytes;
      const sanitize = (value: string): string => {
        const redacted = String(redactForPersistence(value, sensitiveValues));
        const bounded = Buffer.from(redacted).subarray(0, remainingBytes).toString("utf8");
        remainingBytes -= Buffer.byteLength(bounded);
        return bounded;
      };
      const output = sanitize(Buffer.concat(outputChunks).toString("utf8"));
      const stderr = sanitize(Buffer.concat(errorChunks).toString("utf8"));
      const spawnMessage = spawnError ? sanitize(spawnError.message) : undefined;
      const status: ProcessStatus = termination ?? (exitCode === 0 ? "completed" : "failed");
      resolve({
        status,
        output,
        error: spawnMessage ? [stderr, spawnMessage].filter(Boolean).join("\n") : stderr,
        exitCode: exitCode ?? undefined,
        signal: exitSignal ?? undefined,
        truncated,
        lines,
      });
    };
    const finishWhenGroupStops = (
      exitCode: number | null,
      exitSignal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (termination && killTimer && processGroupExists(child)) {
        finishAfterKill = () => finish(exitCode, exitSignal, spawnError);
        return;
      }
      if (!termination && processGroupExists(child)) {
        signalProcessGroup(child, "SIGTERM");
        finishAfterKill = () => finish(exitCode, exitSignal, spawnError);
        killTimer = setTimeout(() => {
          signalProcessGroup(child, "SIGKILL");
          killTimer = undefined;
          finishAfterKill?.();
          finishAfterKill = undefined;
        }, request.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        return;
      }
      finish(exitCode, exitSignal, spawnError);
    };
    child.once("error", (error) => finishWhenGroupStops(null, null, error));
    child.once("close", (code, signal) => finishWhenGroupStops(code, signal));
  });

  return { pid: child.pid ?? -1, result, cancel: () => terminate("cancelled") };
}

export async function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  return startProcess(request).result;
}
