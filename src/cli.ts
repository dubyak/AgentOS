import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  CANONICAL_ORIGIN,
  DEFAULT_HOST,
  DEFAULT_PORT,
  ensureRuntime,
  knowledgePaths,
  runtimePaths,
  type RuntimeConfig,
} from "./config.js";
import { captureArticle } from "./article/capture.js";
import { openDatabase } from "./db/database.js";
import { AgentRepository } from "./db/repository.js";
import { runUntilSignalled } from "./main.js";
import { claudeAuthenticationAvailable, claudeMissingCapabilities } from "./runner/claude-adapter.js";
import {
  codexAuthenticationAvailable,
  codexCapabilityStatus,
  codexPermissionProfileProbeArgs,
} from "./runner/codex-adapter.js";
import { runCapabilityProbe } from "./runner/process.js";
import { defaultAdapterRegistry } from "./runner/adapter-registry.js";
import { defaultProfileRegistry, type ProfileAvailability } from "./runner/profile-registry.js";
import {
  CursorAdapter,
  cursorEnvironment,
  cursorLoggedIn,
  installCursorPolicy,
} from "./runner/cursor-adapter.js";
import { RepositoryInspector } from "./git/repository-inspector.js";
import { CodingWorktree } from "./git/coding-worktree.js";
import { GitApplyAction } from "./git/git-apply.js";

export interface CliIo {
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  readStdin(): Promise<string>;
}

export interface CliDependencies {
  fetch: typeof fetch;
  openUrl(url: string): Promise<void>;
  runtime(): RuntimeConfig;
  runCommand?(request: CliCommandRequest): Promise<CliCommandResult | void>;
  doctorPaths?(): Omit<RuntimeConfig, "secret">;
  portCheck?(host: string, port: number, secret: string | undefined): Promise<DoctorCheck>;
}

export interface CliCommandRequest {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  io: "inherit" | "capture";
  maxOutputBytes?: number;
}

export interface CliCommandResult {
  output: string;
  error: string;
}

export function platformOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") {
    return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  }
  return { command: "xdg-open", args: [url] };
}

async function openUrl(url: string): Promise<void> {
  const { command, args } = platformOpenCommand(url);
  await new Promise<void>((resolve, reject) => {
    execFile(command, args, (error) => error ? reject(error) : resolve());
  });
}

const defaultCliDependencies: CliDependencies = {
  fetch: globalThis.fetch,
  openUrl,
  runtime: ensureRuntime,
  runCommand: launchCliCommand,
};

async function launchCliCommand(request: CliCommandRequest): Promise<CliCommandResult | void> {
  if (request.io === "inherit") {
    const environment: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "TERM", "COLORTERM", "LANG", "LC_ALL", "NO_COLOR", "SHELL", "TMP", "TMPDIR", "TEMP"]) {
      const value = process.env[name];
      if (value !== undefined) environment[name] = value;
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(request.command, request.args, {
        env: { ...environment, ...request.env },
        shell: false,
        stdio: "inherit",
      });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code === 0 && signal === null) resolve();
        else reject(new Error(`${request.command} ${request.args.join(" ")} failed`));
      });
    });
    return;
  }
  const result = await runCapabilityProbe({
    command: request.command,
    args: request.args,
    timeoutMs: 5_000,
    maxOutputBytes: request.maxOutputBytes ?? 64 * 1024,
    env: request.env,
  });
  if (result.status !== "completed") throw new Error(`${request.command} ${request.args.join(" ")} failed`);
  return { output: result.output, error: result.error };
}

interface DoctorCheck {
  ok: boolean;
  [key: string]: unknown;
}

function writeJson(io: CliIo, value: unknown): void {
  io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function readProcessStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let value = "";
  for await (const chunk of process.stdin) value += chunk;
  return value;
}

function requireArgument(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

function withRepository<T>(operation: (repository: AgentRepository, config: RuntimeConfig) => T): T {
  const config = ensureRuntime();
  const database = openDatabase(config.databasePath);
  try {
    return operation(new AgentRepository(database, { sensitiveValues: [config.secret] }), config);
  } finally {
    database.close();
  }
}

async function withRepositoryAsync<T>(
  operation: (repository: AgentRepository, config: RuntimeConfig) => Promise<T> | T,
): Promise<T> {
  const config = ensureRuntime();
  const database = openDatabase(config.databasePath);
  try {
    return await operation(new AgentRepository(database, { sensitiveValues: [config.secret] }), config);
  } finally {
    database.close();
  }
}

function databaseCheck(path: string): DoctorCheck {
  if (!existsSync(path)) return { ok: false, path, error: "Database does not exist" };
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    database.prepare("SELECT 1 AS value").get();
    return { ok: true, path };
  } catch (error) {
    return { ok: false, path, error: error instanceof Error ? error.message : String(error) };
  } finally {
    database?.close();
  }
}

function secretCheck(path: string): DoctorCheck {
  if (!existsSync(path)) return { ok: false, path, error: "Install secret does not exist" };
  try {
    const stat = statSync(path);
    const mode = stat.mode & 0o777;
    return mode === 0o600 && stat.size > 0
      ? { ok: true, path, mode: "0600" }
      : { ok: false, path, mode: mode.toString(8).padStart(4, "0"), error: "Unsafe secret permissions" };
  } catch (error) {
    return { ok: false, path, error: error instanceof Error ? error.message : String(error) };
  }
}

type AdapterProbeStatus = "ready" | "login_required" | "unsupported" | "unavailable";

interface AdapterProbe extends DoctorCheck {
  ok: boolean;
  status: AdapterProbeStatus;
  authMode?: "api_key" | "subscription";
  missingCapabilities?: string[];
}

async function adapterStatus(name: "codex" | "claude"): Promise<AdapterProbe> {
  const environment: NodeJS.ProcessEnv = { HOME: homedir() };
  if (name === "codex") {
    environment.CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  } else if (process.env.CLAUDE_CONFIG_DIR) {
    environment.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  }
  const result = await runCapabilityProbe({
    command: name,
    args: name === "codex" ? ["exec", "--help"] : ["--help"],
    timeoutMs: 5_000,
    env: environment,
  });
  if (result.status !== "completed") return { ok: false, status: "unavailable" };
  const capabilities = `${result.output}\n${result.error}`;
  const missingCapabilities = name === "codex"
    ? codexCapabilityStatus(capabilities).missing
    : claudeMissingCapabilities(capabilities);
  if (missingCapabilities.length > 0) {
    return { ok: false, status: "unsupported", missingCapabilities };
  }
  const apiKeyAvailable = name === "codex"
    ? codexAuthenticationAvailable()
    : claudeAuthenticationAvailable();
  if (apiKeyAvailable) return { ok: true, status: "ready", authMode: "api_key" };

  if (name === "codex") {
    const profile = await runCapabilityProbe({
      command: name,
      args: codexPermissionProfileProbeArgs(process.cwd()),
      cwd: process.cwd(),
      timeoutMs: 5_000,
      env: environment,
    });
    if (profile.status !== "completed") {
      return {
        ok: false,
        status: "unsupported",
        missingCapabilities: ["named permission profiles"],
      };
    }
  }

  const auth = await runCapabilityProbe({
    command: name,
    args: name === "codex" ? ["login", "status"] : ["auth", "status"],
    timeoutMs: 5_000,
    env: environment,
  });
  if (auth.status !== "completed") return { ok: false, status: "login_required" };
  if (name === "claude") {
    try {
      const parsed = JSON.parse(auth.output) as { loggedIn?: unknown };
      if (parsed.loggedIn !== true) return { ok: false, status: "login_required" };
    } catch {
      return { ok: false, status: "login_required" };
    }
  }
  return { ok: true, status: "ready", authMode: "subscription" };
}

function cursorDoctorStatus(availability: { status: string; reason?: string } | undefined): AdapterProbe {
  if (availability?.status === "ready") return { ok: true, status: "ready", authMode: "subscription" };
  if (availability?.reason === "Cursor subscription login is required") {
    return { ok: false, status: "login_required" };
  }
  if (availability?.reason === "Cursor CLI is unavailable" || availability === undefined) {
    return { ok: false, status: "unavailable" };
  }
  return { ok: false, status: "unsupported" };
}

async function probeAgentOS(
  secret: string | undefined,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  if (!secret) return false;
  try {
    const nonce = randomBytes(32).toString("hex");
    const response = await fetcher(`${CANONICAL_ORIGIN}/api/health?nonce=${nonce}`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as {
      service?: unknown;
      nonce?: unknown;
      proof?: unknown;
    };
    if (
      body.service !== "agentos"
      || body.nonce !== nonce
      || typeof body.proof !== "string"
      || !/^[0-9a-f]{64}$/.test(body.proof)
    ) {
      return false;
    }
    const actual = Buffer.from(body.proof, "hex");
    const expected = createHmac("sha256", secret).update(nonce).digest();
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function portCheck(
  host: string,
  port: number,
  secret: string | undefined,
): Promise<DoctorCheck> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") {
        resolve({ ok: false, host, port, error: error.message });
        return;
      }
      const agentos = await probeAgentOS(secret);
      resolve(agentos
        ? { ok: true, host, port, available: false, agentos: true }
        : {
            ok: false,
            host,
            port,
            available: false,
            agentos: false,
            error: "Port is occupied by a process that is not AgentOS",
          });
    });
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve({ ok: true, host, port, available: true, agentos: false }));
    });
  });
}

function requiredAdapters(): string[] {
  const configured = process.env.AGENTOS_REQUIRED_ADAPTERS ?? "codex";
  const names = configured.split(",").map((name) => name.trim()).filter(Boolean);
  return [...new Set(names.length > 0 ? names : ["codex"])].sort();
}

async function doctor(io: CliIo, dependencies: CliDependencies): Promise<number> {
  const paths = dependencies.doctorPaths?.() ?? runtimePaths();
  const database = databaseCheck(paths.databasePath);
  const secret = secretCheck(paths.secretPath);
  let installSecret: string | undefined;
  if (secret.ok) {
    try {
      installSecret = readFileSync(paths.secretPath, "utf8");
    } catch {}
  }
  const port = await (dependencies.portCheck ?? portCheck)(DEFAULT_HOST, DEFAULT_PORT, installSecret);
  const cursorProbeRoot = existsSync(paths.cursorConfigDirectory) && existsSync(paths.cursorDataDirectory)
    ? undefined
    : mkdtempSync(join(tmpdir(), "agentos-cursor-doctor-"));
  const cursorConfigDirectory = cursorProbeRoot === undefined
    ? paths.cursorConfigDirectory
    : join(cursorProbeRoot, "config");
  const cursorDataDirectory = cursorProbeRoot === undefined
    ? paths.cursorDataDirectory
    : join(cursorProbeRoot, "data");
  if (cursorProbeRoot !== undefined) {
    mkdirSync(cursorConfigDirectory, { mode: 0o700 });
    mkdirSync(cursorDataDirectory, { mode: 0o700 });
  }
  const cursorProfile = defaultProfileRegistry.profiles.find((profile) => profile.id === "cursor_local");
  const probePromise = Promise.all([
    adapterStatus("codex"),
    adapterStatus("claude"),
    defaultAdapterRegistry.availabilitySnapshot(defaultProfileRegistry.profiles.filter((profile) => profile.id !== "cursor_local")),
    cursorProfile !== undefined
      ? new CursorAdapter({ configDirectory: cursorConfigDirectory, dataDirectory: cursorDataDirectory }).availability(cursorProfile)
      : Promise.resolve({ status: "unavailable" as const, reason: "Cursor CLI is unavailable" }),
  ] as const);
  let probes: Awaited<typeof probePromise>;
  try {
    probes = await probePromise;
  } finally {
    if (cursorProbeRoot !== undefined) rmSync(cursorProbeRoot, { recursive: true, force: true });
  }
  const [codexStatus, claudeStatus, nonCursorProfileAvailability, cursorAvailability] = probes;
  const profileAvailability: Record<string, ProfileAvailability> = {
    ...nonCursorProfileAvailability,
    cursor_local: cursorAvailability,
  };
  const cursorStatus = cursorDoctorStatus(profileAvailability.cursor_local);
  const availableAdapters: Record<string, boolean> = {
    fake: true,
    codex: codexStatus.ok,
    claude: claudeStatus.ok,
    cursor: cursorStatus.ok,
  };
  const required = requiredAdapters();
  const missing = required.filter((name) => availableAdapters[name] !== true);
  const adapters = {
    ok: missing.length === 0,
    required,
    missing,
    ...availableAdapters,
    details: {
      fake: { ok: true, status: "ready", authMode: "built_in" },
      codex: codexStatus,
      claude: claudeStatus,
      cursor: cursorStatus,
    },
  };
  const profiles = defaultProfileRegistry.profiles.map((profile) => {
    const availability = profileAvailability[profile.id]
      ?? { status: "unavailable" as const, reason: "no availability status" };
    return {
      id: profile.id,
      version: profile.version,
      readiness: availability.status,
      ...(availability.status === "unavailable" ? { reason: availability.reason } : {}),
      capabilities: profile.capabilities,
      providerFamily: profile.providerFamily,
      executionLocation: profile.executionLocation,
      adapter: profile.adapter,
      authMode: profile.authMode,
      fixtureOnly: profile.fixtureOnly,
    };
  });
  const result = { database, secret, port, adapters, profiles };
  writeJson(io, result);
  return database.ok && secret.ok && port.ok && adapters.ok ? 0 : 1;
}

async function cancelViaApi(workItemId: string, secret: string): Promise<unknown> {
  const bootstrap = await fetch(`${CANONICAL_ORIGIN}/api/bootstrap`, {
    headers: {
      authorization: `Bearer ${secret}`,
      origin: CANONICAL_ORIGIN,
    },
  });
  if (!bootstrap.ok) throw new Error(`AgentOS bootstrap failed with HTTP ${bootstrap.status}`);
  const bootstrapBody = (await bootstrap.json()) as { csrfToken?: unknown };
  if (typeof bootstrapBody.csrfToken !== "string") {
    throw new Error("AgentOS bootstrap returned an invalid CSRF token");
  }

  const response = await fetch(`${CANONICAL_ORIGIN}/api/work-items/${workItemId}/cancel`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      origin: CANONICAL_ORIGIN,
      "x-agentos-csrf": bootstrapBody.csrfToken,
    },
  });
  const body = (await response.json()) as { error?: unknown };
  if (!response.ok) {
    throw new Error(typeof body.error === "string" ? body.error : `AgentOS returned HTTP ${response.status}`);
  }
  return body;
}

async function openAgentOS(secret: string, dependencies: CliDependencies): Promise<void> {
  if (!await probeAgentOS(secret, dependencies.fetch)) {
    throw new Error("AgentOS pairing request failed: service identity could not be verified");
  }
  let response: Response;
  try {
    response = await dependencies.fetch(`${CANONICAL_ORIGIN}/api/session/pairings`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(1_000),
    });
  } catch (error) {
    throw new Error("AgentOS pairing request failed", { cause: error });
  }
  if (!response.ok) throw new Error(`AgentOS pairing request failed with HTTP ${response.status}`);
  const body = (await response.json()) as { pairingToken?: unknown };
  if (typeof body.pairingToken !== "string" || !/^[0-9a-f]{64}$/.test(body.pairingToken)) {
    throw new Error("AgentOS pairing response was invalid");
  }
  await dependencies.openUrl(`${CANONICAL_ORIGIN}/#pair=${body.pairingToken}`);
}

async function loginCursor(dependencies: CliDependencies): Promise<void> {
  const runtime = dependencies.runtime();
  const cursorHome = join(runtime.cursorDataDirectory, "home");
  if (!existsSync(cursorHome)) mkdirSync(cursorHome, { mode: 0o700 });
  const homeStatus = lstatSync(cursorHome);
  if (homeStatus.isSymbolicLink()) throw new Error("Cursor home must not be a symlink");
  if (!homeStatus.isDirectory()) throw new Error("Cursor home must be a directory");
  chmodSync(cursorHome, 0o700);
  const cursorTemporaryDirectory = join(cursorHome, "tmp");
  mkdirSync(cursorTemporaryDirectory, { recursive: true, mode: 0o700 });
  chmodSync(cursorTemporaryDirectory, 0o700);
  const environment = cursorEnvironment(runtime.cursorConfigDirectory, runtime.cursorDataDirectory, cursorHome);
  const runCommand = dependencies.runCommand ?? launchCliCommand;
  await runCommand({ command: "cursor-agent", args: ["login"], env: environment, io: "inherit" });
  await runCommand({ command: "cursor-agent", args: ["sandbox", "enable"], env: environment, io: "capture", maxOutputBytes: 64 * 1024 });
  installCursorPolicy(runtime.cursorConfigDirectory, runtime.cursorDataDirectory);
  const status = await runCommand({
    command: "cursor-agent",
    args: ["status"],
    env: environment,
    io: "capture",
    maxOutputBytes: 64 * 1024,
  });
  if (status === undefined || !cursorLoggedIn(`${status.output}\n${status.error}`)) {
    throw new Error("Cursor subscription login is required");
  }
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr, readStdin: readProcessStdin },
  dependencies: CliDependencies = defaultCliDependencies,
): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "open": {
      if (args.length !== 0) throw new Error("Usage: agentos open");
      await openAgentOS(dependencies.runtime().secret, dependencies);
      return 0;
    }
    case "start":
      await runUntilSignalled({ logger: true });
      return 0;
    case "login":
      if (args.length !== 1 || args[0] !== "cursor") throw new Error("Usage: agentos login cursor");
      await loginCursor(dependencies);
      return 0;
    case "ingest": {
      if (args[0] !== "--json" || args[1] !== "-" || args.length !== 2) {
        throw new Error("Usage: agentos ingest --json -");
      }
      const input = JSON.parse(await io.readStdin()) as unknown;
      const item = withRepository((repository) => repository.ingest(input));
      io.stdout.write(`${item.id}\n`);
      return 0;
    }
    case "capture-article": {
      if (args[0] !== "--json" || args[1] !== "-" || args.length !== 2) {
        throw new Error("Usage: agentos capture-article --json -");
      }
      const input = JSON.parse(await io.readStdin()) as unknown;
      const item = withRepository((repository) => captureArticle(
        repository,
        input,
        { vaultRoot: knowledgePaths().vaultRoot },
      ));
      io.stdout.write(`${item.id}\n`);
      return 0;
    }
    case "repository": {
      const [subcommand, ...repositoryArgs] = args;
      if (subcommand === "register") {
        if (repositoryArgs[0] !== "--json" || repositoryArgs[1] !== "-" || repositoryArgs.length !== 2) {
          throw new Error("Usage: agentos repository register --json -");
        }
        const entry = await new RepositoryInspector().inspectRegistration(JSON.parse(await io.readStdin()) as unknown);
        writeJson(io, withRepository((repository) => repository.registerRepository(entry)));
        return 0;
      }
      if (subcommand === "list" && repositoryArgs.length === 0) {
        writeJson(io, withRepository((repository) => repository.listRegisteredRepositories()));
        return 0;
      }
      throw new Error("Usage: agentos repository <register --json -|list>");
    }
    case "workspace": {
      if (args.length !== 2 || args[0] !== "abandon") {
        throw new Error("Usage: agentos workspace abandon <run-id>");
      }
      writeJson(io, await withRepositoryAsync(async (repository) => {
        await new CodingWorktree(repository).abandon({ runId: args[1]! });
        return repository.getCodingWorkspaceByRun(args[1]!)!;
      }));
      return 0;
    }
    case "list":
      writeJson(io, withRepository((repository) => repository.listWorkItems()));
      return 0;
    case "show": {
      const id = requireArgument(args[0], "agentos show <id>");
      const item = withRepository((repository) => {
        const workItem = repository.getWorkItem(id);
        if (!workItem) return undefined;
        const runs = repository
          .listRuns(id)
          .map(({ attemptToken: _attemptToken, ...run }) => ({
            ...run,
            stages: repository.listRunStages(run.id),
          }));
        return {
          ...workItem,
          runs,
          reviews: repository.listReviews(id),
          artifacts: repository.listArtifacts(id),
          events: repository.events(id),
        };
      });
      if (!item) throw new Error(`Work item not found: ${id}`);
      writeJson(io, item);
      return 0;
    }
    case "ready": {
      const id = requireArgument(args[0], "agentos ready <id>");
      writeJson(io, withRepository((repository) => repository.transition(id, "ready")));
      return 0;
    }
    case "approve": {
      const id = requireArgument(args[0], "agentos approve <review-id> <payload-hash>");
      const payloadHash = requireArgument(args[1], "agentos approve <review-id> <payload-hash>");
      writeJson(io, await withRepositoryAsync(async (repository) => {
        const review = repository.getReview(id);
        if (review?.action === "agent.plan") {
          return repository.approvePlanReview(id, payloadHash, "local-user", review.binding);
        }
        if (review?.action === "git.apply") {
          return new GitApplyAction(repository, new CodingWorktree(repository))
            .approve(id, payloadHash, "local-user");
        }
        return repository.approveReview(id, payloadHash, "local-user", undefined, review?.binding);
      }));
      return 0;
    }
    case "reject": {
      const id = requireArgument(args[0], "agentos reject <review-id> <payload-hash>");
      const payloadHash = requireArgument(args[1], "agentos reject <review-id> <payload-hash>");
      writeJson(io, withRepository((repository) => (
        repository.rejectReview(id, payloadHash, "local-user")
      )));
      return 0;
    }
    case "cancel": {
      const id = requireArgument(args[0], "agentos cancel <id>");
      const config = ensureRuntime();
      writeJson(io, await cancelViaApi(id, config.secret));
      return 0;
    }
    case "doctor":
      return doctor(io, dependencies);
    default:
      io.stderr.write(
        "Usage: agentos <start|open|login|repository|workspace|capture-article|ingest|list|show|ready|approve|reject|cancel|doctor>\n",
      );
      return 1;
  }
}

function isEntrypoint(): boolean {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
