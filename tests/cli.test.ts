import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer as createNetServer, type Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { platformOpenCommand, runCli as runCliDirect, type CliIo } from "../src/cli.js";
import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { startAgentOS } from "../src/main.js";
import type { AgentAdapter } from "../src/runner/adapter.js";
import { installCursorPolicy } from "../src/runner/cursor-adapter.js";

const envelope = {
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Draft the launch update",
  workflow: "slack_task",
  payload: { channel: "C123", text: "Draft the launch update" },
};

const readyFakeAdapter = {
  id: "fake" as const,
  async availability() { return { status: "ready" as const }; },
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function runCli(
  dataDirectory: string,
  args: string[],
  input?: string,
  environment: NodeJS.ProcessEnv = {},
) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...environment, AGENTOS_DATA_DIR: dataDirectory },
    input,
    encoding: "utf8",
  });
}

function runCliAsync(dataDirectory: string, args: string[], environment: NodeJS.ProcessEnv = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...environment, AGENTOS_DATA_DIR: dataDirectory },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function testIo() {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: { write: ((value: string | Uint8Array) => {
      stdout += value.toString();
      return true;
    }) as NodeJS.WriteStream["write"] },
    stderr: { write: ((value: string | Uint8Array) => {
      stderr += value.toString();
      return true;
    }) as NodeJS.WriteStream["write"] },
    async readStdin() { return ""; },
  };
  return {
    io,
    output: () => ({ stdout, stderr }),
  };
}

async function runDoctorWithCursorStatus(
  status: "ready" | "login_required" | "unsupported" | "unavailable",
  requiredAdapter = "fake",
) {
  const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-cursor-"));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, "runtime");
  const binDirectory = join(parent, "bin");
  mkdirSync(binDirectory);
  const config = ensureRuntime({ runtimeDirectory: dataDirectory });
  openDatabase(config.databasePath).close();
  if (status === "ready") installCursorPolicy(config.cursorConfigDirectory, config.cursorDataDirectory);

  const mode = {
    ready: "cursor-doctor-ready",
    login_required: "cursor-doctor-login-required",
    unsupported: "cursor-doctor-unsupported",
    unavailable: "cursor-doctor-unavailable",
  }[status];
  const cursorFixture = join(binDirectory, "fake-agent.mjs");
  copyFileSync(join(process.cwd(), "tests", "fixtures", "fake-agent.mjs"), cursorFixture);
  const cursorAgent = join(binDirectory, "cursor-agent");
  writeFileSync(cursorAgent, `#!/bin/sh\nexec ${process.execPath} ${cursorFixture} ${mode} "$@"\n`);
  chmodSync(cursorAgent, 0o755);

  const previousPath = process.env.PATH;
  const previousRequiredAdapters = process.env.AGENTOS_REQUIRED_ADAPTERS;
  process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
  process.env.AGENTOS_REQUIRED_ADAPTERS = requiredAdapter;
  try {
    const { io, output } = testIo();
    const code = await runCliDirect(["doctor"], io, {
      runtime: () => config,
      fetch: globalThis.fetch,
      async openUrl() {},
      doctorPaths: () => ({
        runtimeDirectory: config.runtimeDirectory,
        databasePath: config.databasePath,
        secretPath: config.secretPath,
        cursorConfigDirectory: config.cursorConfigDirectory,
        cursorDataDirectory: config.cursorDataDirectory,
      }),
      async portCheck() { return { ok: true }; },
    });
    return { code, body: JSON.parse(output().stdout) };
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousRequiredAdapters === undefined) delete process.env.AGENTOS_REQUIRED_ADAPTERS;
    else process.env.AGENTOS_REQUIRED_ADAPTERS = previousRequiredAdapters;
  }
}

describe("CLI", () => {
  it("runs Cursor browser login and enables sandbox in the dedicated profile", async () => {
    const { io } = testIo();
    const parent = mkdtempSync(join(tmpdir(), "agentos-cursor-login-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const runtime = ensureRuntime({ runtimeDirectory: join(parent, "runtime") });
    const commands: Array<{
      command: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      io: "inherit" | "capture";
      maxOutputBytes?: number;
    }> = [];
    const dedicatedCursorEnvironment = {
      HOME: join(runtime.cursorDataDirectory, "home"),
      USER: userInfo().username,
      LOGNAME: userInfo().username,
      CURSOR_CONFIG_DIR: runtime.cursorConfigDirectory,
      CURSOR_DATA_DIR: runtime.cursorDataDirectory,
      TMPDIR: join(runtime.cursorDataDirectory, "home", "tmp"),
      TMP: join(runtime.cursorDataDirectory, "home", "tmp"),
      TEMP: join(runtime.cursorDataDirectory, "home", "tmp"),
    };

    const result = await runCliDirect(["login", "cursor"], io, {
      runtime: () => runtime,
      fetch: globalThis.fetch,
      async openUrl() {},
      async runCommand(request: {
        command: string;
        args: readonly string[];
        env: NodeJS.ProcessEnv;
        io: "inherit" | "capture";
        maxOutputBytes?: number;
      }) {
        commands.push(request);
        if (request.args[0] === "status") return { output: JSON.stringify({ loggedIn: true }), error: "" };
      },
    });

    expect(result).toBe(0);
    expect(commands).toEqual([
      { command: "cursor-agent", args: ["login"], env: dedicatedCursorEnvironment, io: "inherit" },
      { command: "cursor-agent", args: ["sandbox", "enable"], env: dedicatedCursorEnvironment, io: "capture", maxOutputBytes: 64 * 1024 },
      { command: "cursor-agent", args: ["status"], env: dedicatedCursorEnvironment, io: "capture", maxOutputBytes: 64 * 1024 },
    ]);
    expect(statSync(join(runtime.cursorDataDirectory, "home", "tmp")).mode & 0o777).toBe(0o700);
    const policy = JSON.parse(readFileSync(join(runtime.cursorConfigDirectory, "cli-config.json"), "utf8"));
    expect(policy).toMatchObject({
      approvalMode: "allowlist",
      permissions: { deny: expect.arrayContaining(["Shell(*)", "Bash(*)", "Network(*)", "Mcp(*:*)", "WebFetch(*)"]) },
      sandbox: { mode: "enabled", networkAccess: "allowlist", networkAllowlist: [] },
    });
  });

  it("fails Cursor login when status reports that the dedicated profile is signed out", async () => {
    const { io } = testIo();
    const parent = mkdtempSync(join(tmpdir(), "agentos-cursor-login-status-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const runtime = ensureRuntime({ runtimeDirectory: join(parent, "runtime") });

    await expect(runCliDirect(["login", "cursor"], io, {
      runtime: () => runtime,
      fetch: globalThis.fetch,
      async openUrl() {},
      async runCommand({ args }: { args: readonly string[] }) {
        return args[0] === "status"
          ? { output: "Not logged in", error: "" }
          : { output: "", error: "" };
      },
    })).rejects.toThrow("Cursor subscription login is required");
  });

  it("rejects a symlinked dedicated Cursor home before login", async () => {
    const { io } = testIo();
    const parent = mkdtempSync(join(tmpdir(), "agentos-cursor-login-home-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const runtime = ensureRuntime({ runtimeDirectory: join(parent, "runtime") });
    const target = join(parent, "target");
    mkdirSync(target);
    symlinkSync(target, join(runtime.cursorDataDirectory, "home"));
    let launched = false;

    await expect(runCliDirect(["login", "cursor"], io, {
      runtime: () => runtime,
      fetch: globalThis.fetch,
      async openUrl() {},
      async runCommand() { launched = true; },
    })).rejects.toThrow("Cursor home must not be a symlink");
    expect(launched).toBe(false);
  });

  it.each([0, 1, 2])("stops Cursor login after command %i fails", async (failureIndex) => {
    const { io } = testIo();
    const parent = mkdtempSync(join(tmpdir(), "agentos-cursor-login-failure-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const runtime = ensureRuntime({ runtimeDirectory: join(parent, "runtime") });
    const commands: string[][] = [];
    await expect(runCliDirect(["login", "cursor"], io, {
      runtime: () => runtime,
      fetch: globalThis.fetch,
      async openUrl() {},
      async runCommand({ args }: { args: readonly string[] }) {
        commands.push([...args]);
        if (commands.length - 1 === failureIndex) throw new Error("staged Cursor failure");
      },
    })).rejects.toThrow("staged Cursor failure");
    expect(commands).toEqual([
      ["login"],
      ["sandbox", "enable"],
      ["status"],
    ].slice(0, failureIndex + 1));
  });

  it.each([
    ["ready", true],
    ["login_required", false],
    ["unsupported", false],
    ["unavailable", false],
  ] as const)("reports Cursor doctor status %s without credentials", async (status, ok) => {
    const { body } = await runDoctorWithCursorStatus(status);
    expect(body.adapters.details.cursor).toMatchObject({ status, ok });
    expect(JSON.stringify(body)).not.toMatch(/api.?key|access.?token|refresh.?token/i);
  });

  it("reports a clean dedicated Cursor profile as login_required when the CLI launches", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cursor-clean-doctor-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const config = ensureRuntime({ runtimeDirectory: join(parent, "runtime") });
    openDatabase(config.databasePath).close();
    const missingConfig = join(parent, "missing-config");
    const missingData = join(parent, "missing-data");
    const binDirectory = join(parent, "bin");
    mkdirSync(binDirectory);
    const cursorFixture = join(binDirectory, "fake-agent.mjs");
    copyFileSync(join(process.cwd(), "tests", "fixtures", "fake-agent.mjs"), cursorFixture);
    const cursorAgent = join(binDirectory, "cursor-agent");
    writeFileSync(cursorAgent, `#!/bin/sh\nexec ${process.execPath} ${cursorFixture} cursor-doctor-login-required "$@"\n`);
    chmodSync(cursorAgent, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
    try {
      const { io, output } = testIo();
      await runCliDirect(["doctor"], io, {
        runtime: () => config,
        fetch: globalThis.fetch,
        async openUrl() {},
        doctorPaths: () => ({
          runtimeDirectory: config.runtimeDirectory,
          databasePath: config.databasePath,
          secretPath: config.secretPath,
          cursorConfigDirectory: missingConfig,
          cursorDataDirectory: missingData,
        }),
        async portCheck() { return { ok: true }; },
      });
      expect(JSON.parse(output().stdout).adapters.details.cursor).toMatchObject({
        ok: false,
        status: "login_required",
      });
      expect(existsSync(missingConfig)).toBe(false);
      expect(existsSync(missingData)).toBe(false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it.each([
    ["ready", 0, []],
    ["login_required", 1, ["cursor"]],
    ["unavailable", 1, ["cursor"]],
  ] as const)("binds required Cursor status %s to doctor exit and missing adapters", async (status, expectedCode, missing) => {
    const { code, body } = await runDoctorWithCursorStatus(status, "cursor");
    expect(code).toBe(expectedCode);
    expect(body.adapters).toMatchObject({ required: ["cursor"], missing });
  });

  it("restores absent doctor environment keys after Cursor probing", async () => {
    const originalPath = process.env.PATH;
    const originalRequiredAdapters = process.env.AGENTOS_REQUIRED_ADAPTERS;
    delete process.env.PATH;
    delete process.env.AGENTOS_REQUIRED_ADAPTERS;
    try {
      await runDoctorWithCursorStatus("ready");
      expect(process.env.PATH).toBeUndefined();
      expect(process.env.AGENTOS_REQUIRED_ADAPTERS).toBeUndefined();
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalRequiredAdapters === undefined) delete process.env.AGENTOS_REQUIRED_ADAPTERS;
      else process.env.AGENTOS_REQUIRED_ADAPTERS = originalRequiredAdapters;
    }
  });

  it("opens a one-time pairing URL without putting the install secret in the URL", async () => {
    const pairingToken = "b".repeat(64);
    const installSecret = "cli-open-install-secret";
    const opened: string[] = [];
    const requests: Array<{ url: string; authorization: string }> = [];
    const { io, output } = testIo();
    const code = await runCliDirect(["open"], io, {
      runtime: () => ({
        runtimeDirectory: "/private/agentos",
        databasePath: "/private/agentos/agentos.sqlite",
        secretPath: "/private/agentos/install-secret",
        cursorConfigDirectory: "/private/agentos/providers/cursor/config",
        cursorDataDirectory: "/private/agentos/providers/cursor/data",
        secret: installSecret,
      }),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        requests.push({
          url: url.toString(),
          authorization: new Headers(init?.headers).get("authorization") ?? "",
        });
        if (url.pathname === "/api/health") {
          const nonce = url.searchParams.get("nonce")!;
          return new Response(JSON.stringify({
            service: "agentos",
            nonce,
            proof: createHmac("sha256", installSecret).update(nonce).digest("hex"),
          }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ pairingToken, expiresAt: Date.now() + 60_000 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      async openUrl(url) { opened.push(url); },
    });
    expect(code).toBe(0);
    expect(requests).toEqual([
      {
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:4310\/api\/health\?nonce=[0-9a-f]{64}$/),
        authorization: "",
      },
      {
        url: "http://127.0.0.1:4310/api/session/pairings",
        authorization: `Bearer ${installSecret}`,
      },
    ]);
    expect(opened).toEqual([`http://127.0.0.1:4310/#pair=${pairingToken}`]);
    expect(opened[0]).not.toContain(installSecret);
    expect(output()).toEqual({ stdout: "", stderr: "" });
  });

  it("does not send the install secret or open a URL when service identity verification fails", async () => {
    const installSecret = "hostile-listener-secret";
    const requests: Array<{ url: string; authorization: string }> = [];
    const opened: string[] = [];
    const { io } = testIo();
    let failure: unknown;

    try {
      await runCliDirect(["open"], io, {
        runtime: () => ({
          runtimeDirectory: "/private/agentos",
          databasePath: "/private/agentos/agentos.sqlite",
          secretPath: "/private/agentos/install-secret",
          cursorConfigDirectory: "/private/agentos/providers/cursor/config",
          cursorDataDirectory: "/private/agentos/providers/cursor/data",
          secret: installSecret,
        }),
        fetch: async (input, init) => {
          const url = new URL(String(input));
          requests.push({
            url: url.toString(),
            authorization: new Headers(init?.headers).get("authorization") ?? "",
          });
          return new Response(JSON.stringify({
            service: "agentos",
            nonce: url.searchParams.get("nonce"),
            proof: "0".repeat(64),
            pairingToken: "d".repeat(64),
            expiresAt: Date.now() + 60_000,
          }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        async openUrl(url) { opened.push(url); },
      });
    } catch (error) {
      failure = error;
    }

    expect(requests.some(({ authorization }) => authorization === `Bearer ${installSecret}`)).toBe(false);
    expect(requests.some(({ url }) => new URL(url).pathname === "/api/session/pairings")).toBe(false);
    expect(opened).toEqual([]);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("AgentOS pairing request failed");
  });

  it("does not invoke the opener when the local pairing request fails", async () => {
    let opened = false;
    const { io } = testIo();
    await expect(runCliDirect(["open"], io, {
      runtime: () => ({
        runtimeDirectory: "/private/agentos",
        databasePath: "/private/agentos/agentos.sqlite",
        secretPath: "/private/agentos/install-secret",
        cursorConfigDirectory: "/private/agentos/providers/cursor/config",
        cursorDataDirectory: "/private/agentos/providers/cursor/data",
        secret: "unavailable-secret",
      }),
      fetch: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:4310"); },
      async openUrl() { opened = true; },
    })).rejects.toThrow("AgentOS pairing request failed");
    expect(opened).toBe(false);
  });

  it("constructs platform opener arguments with only the supplied URL", () => {
    const url = `http://127.0.0.1:4310/#pair=${"c".repeat(64)}`;
    expect(platformOpenCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(platformOpenCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
    expect(platformOpenCommand(url, "win32")).toEqual({
      command: "rundll32",
      args: ["url.dll,FileProtocolHandler", url],
    });
  });

  it("captures duplicate articles from stdin into one work item", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-article-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const vaultRoot = join(parent, "vault");
    mkdirSync(vaultRoot);
    const input = JSON.stringify({
      source_url: "HTTPS://Example.COM:443/article#section",
      title: "CLI article",
      raw_markdown: "# CLI article\n\nCaptured once.",
      captured_at: "2026-08-05T14:30:00.000Z",
      requested_engine: "fake",
    });
    const environment = { AGENTOS_VAULT_ROOT: vaultRoot };

    const first = runCli(dataDirectory, ["capture-article", "--json", "-"], input, environment);
    const duplicate = runCli(dataDirectory, ["capture-article", "--json", "-"], input, environment);

    expect(first.status, first.stderr).toBe(0);
    expect(duplicate.status, duplicate.stderr).toBe(0);
    expect(first.stdout.trim()).toMatch(/^[0-9a-f-]{36}$/);
    expect(duplicate.stdout.trim()).toBe(first.stdout.trim());
  });

  it("reads one JSON envelope from stdin and returns its stable work ID", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");

    const first = runCli(dataDirectory, ["ingest", "--json", "-"], JSON.stringify(envelope));
    const duplicate = runCli(dataDirectory, ["ingest", "--json", "-"], JSON.stringify(envelope));

    expect(first.status, first.stderr).toBe(0);
    expect(duplicate.status, duplicate.stderr).toBe(0);
    expect(first.stdout.trim()).toMatch(/^[0-9a-f-]{36}$/);
    expect(duplicate.stdout.trim()).toBe(first.stdout.trim());
  });

  it("registers and lists a local repository from strict stdin JSON without remote output", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-repository-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const repositoryPath = join(parent, "repository");
    mkdirSync(repositoryPath);
    spawnSync("git", ["init", "-b", "main"], { cwd: repositoryPath });
    spawnSync("git", ["-c", "user.name=AgentOS Test", "-c", "user.email=agentos@example.test", "commit", "--allow-empty", "-m", "initial"], { cwd: repositoryPath });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/private.git"], { cwd: repositoryPath });
    const input = JSON.stringify({
      id: "cli-repository",
      canonicalPath: repositoryPath,
      allowedBaseBranches: ["main"],
      targetBranch: "main",
      testCommands: [["npm", "run", "build"]],
    });

    const registered = runCli(dataDirectory, ["repository", "register", "--json", "-"], input);
    const listed = runCli(dataDirectory, ["repository", "list"]);

    expect(registered.status, registered.stderr).toBe(0);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(registered.stdout)).toMatchObject({ id: "cli-repository", canonicalPath: realpathSync(repositoryPath) });
    expect(JSON.parse(listed.stdout)).toEqual([expect.objectContaining({ id: "cli-repository" })]);
    expect(`${registered.stdout}${listed.stdout}`).not.toContain("github.com");
  });

  it("rejects non-strict repository registration JSON", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-repository-strict-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const result = runCli(
      join(parent, "runtime"),
      ["repository", "register", "--json", "-"],
      JSON.stringify({
        id: "invalid",
        canonicalPath: parent,
        allowedBaseBranches: ["main"],
        targetBranch: "main",
        testCommands: [],
        unexpected: true,
      }),
    );

    expect(result.status).toBe(1);
  });

  it("does not persist or print sensitive repository test command values", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-repository-secret-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const repositoryPath = join(parent, "repository");
    const secret = "cli-catalog-secret-value";
    mkdirSync(repositoryPath);
    spawnSync("git", ["init", "-b", "main"], { cwd: repositoryPath });
    spawnSync("git", ["-c", "user.name=AgentOS Test", "-c", "user.email=agentos@example.test", "commit", "--allow-empty", "-m", "initial"], { cwd: repositoryPath });

    const result = runCli(
      dataDirectory,
      ["repository", "register", "--json", "-"],
      JSON.stringify({
        id: "secret-repository",
        canonicalPath: repositoryPath,
        allowedBaseBranches: ["main"],
        targetBranch: "main",
        testCommands: [["npm", "run", "test", secret]],
      }),
      { AGENTOS_CATALOG_SECRET: secret },
    );
    const listed = runCli(dataDirectory, ["repository", "list"], undefined, { AGENTOS_CATALOG_SECRET: secret });

    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}${listed.stdout}${listed.stderr}`).not.toContain(secret);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([]);
  });

  it("redacts the installation secret when CLI ingestion crosses the persistence boundary", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-secret-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory, secret: "exact-installation-secret" });

    const result = runCli(
      dataDirectory,
      ["ingest", "--json", "-"],
      JSON.stringify({
        ...envelope,
        source_event_id: "cli-install-secret",
        payload: { note: "exact-installation-secret" },
      }),
    );

    expect(result.status, result.stderr).toBe(0);
    const database = openDatabase(config.databasePath);
    cleanups.push(() => database.close());
    const stored = JSON.stringify(database.prepare("SELECT payload_json FROM work_items").all());
    expect(stored).not.toContain("exact-installation-secret");
    expect(stored).toContain("[REDACTED]");
  });

  it("makes an inbox item ready and exposes it through list and show", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const ingest = runCli(dataDirectory, ["ingest", "--json", "-"], JSON.stringify(envelope));
    const id = ingest.stdout.trim();

    expect(runCli(dataDirectory, ["ready", id]).status).toBe(0);
    expect(JSON.parse(runCli(dataDirectory, ["show", id]).stdout)).toMatchObject({
      id,
      state: "ready",
      events: [
        { type: "work.ingested" },
        { type: "work.transitioned" },
      ],
    });
    expect(JSON.parse(runCli(dataDirectory, ["list"]).stdout)).toEqual([
      expect.objectContaining({ id, state: "ready" }),
    ]);
  });

  it("shows persisted runs, reviews, and artifacts without exposing the attempt token", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-show-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    const database = openDatabase(config.databasePath);
    const repository = new AgentRepository(database, { sensitiveValues: [config.secret] });
    const item = repository.ingest({
      ...envelope,
      source_event_id: "cli-show-detail",
      workflow: "general",
      mode: "direct",
      yolo: false,
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const reviewPayload = { output: "Persisted CLI output", exit_code: 0 };
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "Persisted CLI output",
      exitCode: 0,
      review: {
        action: "agent.output",
        payload: reviewPayload,
        payloadHash: repository.reviewPayloadHash(reviewPayload),
      },
      artifacts: [{
        kind: "markdown",
        path: "/tmp/agentos-cli-output.md",
        metadata: { label: "CLI output" },
      }],
    });
    const review = repository.listReviews(item.id)[0]!;
    const artifact = repository.listArtifacts(item.id)[0]!;
    database.close();

    const result = runCli(dataDirectory, ["show", item.id]);
    const detail = JSON.parse(result.stdout);

    expect(result.status, result.stderr).toBe(0);
    expect(detail).toMatchObject({
      id: item.id,
      runs: [{
        id: claim.run.id,
        status: "completed",
        workflowId: "general",
        workflowVersion: "2.0.0",
        output: "Persisted CLI output",
        stages: [
          { stageKey: "prepare", kind: "deterministic", position: 0, status: "passed" },
          { stageKey: "plan", kind: "agent", position: 1, status: "skipped" },
          { stageKey: "plan_review", kind: "human_gate", position: 2, status: "skipped" },
          { stageKey: "execute", kind: "agent", position: 3, status: "passed" },
          { stageKey: "review", kind: "human_gate", position: 4, status: "waiting_for_human" },
        ],
      }],
      reviews: [{ id: review.id, status: "pending", payloadHash: review.payloadHash }],
      artifacts: [{ id: artifact.id, runId: claim.run.id, path: "/tmp/agentos-cli-output.md" }],
    });
    expect(result.stdout).not.toContain(claim.run.attemptToken);

    const staleApproval = runCli(dataDirectory, [
      "approve",
      review.id,
      `sha256:${"0".repeat(64)}`,
    ]);
    expect(staleApproval.status).toBe(1);

    const approval = runCli(dataDirectory, ["approve", review.id, review.payloadHash]);
    expect(approval.status, approval.stderr).toBe(0);
    expect(JSON.parse(approval.stdout)).toMatchObject({ id: review.id, status: "approved" });
  });

  it("runs doctor without creating or changing a missing installation", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "missing-runtime");

    const result = runCli(dataDirectory, ["doctor"]);

    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      database: { ok: false },
      secret: { ok: false },
      adapters: expect.any(Object),
    });
    expect(existsSync(dataDirectory)).toBe(false);
  });

  it("routes git.apply approval through the protected dispatcher", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-git-apply-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    const database = openDatabase(config.databasePath);
    const repository = new AgentRepository(database);
    const item = repository.ingest({ ...envelope, source_event_id: "cli-git-apply-dispatch" });
    const payload = { invalid_until_protected_dispatcher_validates_it: true };
    const review = repository.createReview(item.id, {
      action: "git.apply",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });
    database.close();

    const result = runCli(dataDirectory, ["approve", review.id, review.payloadHash]);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Git apply review payload is invalid|Review is not a Git apply review/i);
    expect(result.stderr).not.toMatch(/No trusted dispatcher/i);
  });

  it("reports an arbitrary process occupying the AgentOS port as unhealthy", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-port-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();
    const sockets = new Set<Socket>();
    let capturedRequest = "";
    const listener = createNetServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let request = "";
      socket.on("data", (chunk) => {
        request += chunk.toString("utf8");
        if (!request.includes("\r\n\r\n")) return;
        const requestTarget = request.split("\r\n", 1)[0]!.split(" ")[1]!;
        if (!requestTarget.startsWith("/api/health?")) {
          socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        capturedRequest = request;
        const nonce = new URL(requestTarget, "http://127.0.0.1:4310").searchParams.get("nonce");
        const body = JSON.stringify({ service: "agentos", nonce, proof: "0".repeat(64) });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(4310, "127.0.0.1", resolve);
    });
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      for (const socket of sockets) socket.destroy();
      listener.close((error) => error ? reject(error) : resolve());
    }));

    const result = await runCliAsync(dataDirectory, ["doctor"], {
      AGENTOS_REQUIRED_ADAPTERS: "fake",
    });

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).port).toMatchObject({
      ok: false,
      available: false,
      agentos: false,
    });
    expect(capturedRequest.toLowerCase()).not.toContain("authorization:");
    expect(capturedRequest).not.toContain(config.secret);
  });

  it("recognizes a healthy AgentOS instance occupying its canonical port", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-running-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const running = await startAgentOS({ runtimeDirectory: dataDirectory });
    cleanups.push(() => running.close());

    const result = await runCliAsync(dataDirectory, ["doctor"], {
      AGENTOS_REQUIRED_ADAPTERS: "fake",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).port).toMatchObject({
      ok: true,
      available: false,
      agentos: true,
    });
  });

  it("fails when a configured required adapter is unavailable", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-adapter-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "codex",
      PATH: "",
    });

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      ok: false,
      required: ["codex"],
      missing: ["codex"],
      codex: false,
      details: {
        codex: { ok: false, status: "unavailable" },
      },
    });
  });

  it("fails when a required adapter executable lacks mandatory safety capabilities", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-capabilities-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const binDirectory = join(parent, "bin");
    mkdirSync(binDirectory);
    const codex = join(binDirectory, "codex");
    writeFileSync(codex, "#!/bin/sh\nprintf '%s\\n' '--json --ephemeral'\n");
    chmodSync(codex, 0o755);
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "codex",
      PATH: binDirectory,
    });

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      ok: false,
      required: ["codex"],
      missing: ["codex"],
      codex: false,
      details: {
        codex: { ok: false, status: "unsupported" },
      },
    });
  });

  it("accepts a signed-in Codex subscription without an API key", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-auth-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const binDirectory = join(parent, "bin");
    const codexHome = join(parent, "host-codex");
    mkdirSync(binDirectory);
    mkdirSync(codexHome);
    const codex = join(binDirectory, "codex");
    writeFileSync(codex, `#!/bin/sh
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config'
elif [ "$1" = "login" ] && [ "$2" = "status" ]; then
  printf '%s\\n' 'Logged in using ChatGPT'
elif [ "$1" = "sandbox" ] && [ "$2" = "--permission-profile" ]; then
  exit 0
else
  exit 2
fi
`);
    chmodSync(codex, 0o755);
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "codex",
      CODEX_HOME: codexHome,
      OPENAI_API_KEY: "",
      PATH: binDirectory,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      ok: true,
      required: ["codex"],
      missing: [],
      codex: true,
      details: {
        codex: { ok: true, status: "ready", authMode: "subscription" },
      },
    });
  });

  it("rejects a Codex subscription CLI without named permission-profile support", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-profile-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const binDirectory = join(parent, "bin");
    mkdirSync(binDirectory);
    const codex = join(binDirectory, "codex");
    writeFileSync(codex, `#!/bin/sh
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config'
elif [ "$1" = "login" ] && [ "$2" = "status" ]; then
  printf '%s\\n' 'Logged in using ChatGPT'
elif [ "$1" = "sandbox" ] && [ "$2" = "--permission-profile" ]; then
  printf '%s\\n' 'unknown permission profile configuration' >&2
  exit 2
else
  exit 2
fi
`);
    chmodSync(codex, 0o755);
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "codex",
      OPENAI_API_KEY: "",
      PATH: binDirectory,
    });

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      codex: false,
      details: {
        codex: { ok: false, status: "unsupported" },
      },
    });
  });

  it("reports when Claude subscription login is required", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-claude-auth-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const binDirectory = join(parent, "bin");
    mkdirSync(binDirectory);
    const claude = join(binDirectory, "claude");
    writeFileSync(claude, `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\\n' '--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode'
elif [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '%s\\n' '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
  exit 1
else
  exit 2
fi
`);
    chmodSync(claude, 0o755);
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "claude",
      ANTHROPIC_API_KEY: "",
      PATH: binDirectory,
    });

    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      ok: false,
      required: ["claude"],
      missing: ["claude"],
      claude: false,
      details: {
        claude: { ok: false, status: "login_required" },
      },
    });
  });

  it("accepts API-key authentication without exposing the key", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-api-key-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const binDirectory = join(parent, "bin");
    mkdirSync(binDirectory);
    const codex = join(binDirectory, "codex");
    writeFileSync(codex, "#!/bin/sh\nprintf '%s\\n' '--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config'\n");
    chmodSync(codex, 0o755);
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "codex",
      OPENAI_API_KEY: "doctor-secret-key",
      PATH: binDirectory,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).adapters).toMatchObject({
      codex: true,
      details: {
        codex: { ok: true, status: "ready", authMode: "api_key" },
      },
    });
    expect(result.stdout).not.toContain("doctor-secret-key");
  });

  it("preserves adapter health and reports credential-free profile readiness", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-doctor-readiness-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    openDatabase(config.databasePath).close();

    const result = runCli(dataDirectory, ["doctor"], undefined, {
      AGENTOS_REQUIRED_ADAPTERS: "fake",
      OPENAI_API_KEY: "doctor-profile-secret",
      PATH: "",
    });
    const output = JSON.parse(result.stdout);

    expect(result.status, result.stderr).toBe(0);
    expect(output.adapters).toMatchObject({
      ok: true,
      required: ["fake"],
      missing: [],
      fake: true,
      details: { fake: { ok: true, status: "ready", authMode: "built_in" } },
    });
    expect(output.profiles).toEqual([
      {
        id: "fake",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Adapter fake is not registered",
        capabilities: ["testing", "planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
        providerFamily: "test",
        executionLocation: "local",
        adapter: "fake",
        authMode: "none",
        fixtureOnly: true,
      },
      {
        id: "codex_local",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Codex CLI is unavailable",
        capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
        providerFamily: "openai",
        executionLocation: "local",
        adapter: "codex_cli",
        authMode: "subscription",
        fixtureOnly: false,
      },
      {
        id: "claude_local",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Claude CLI is unavailable",
        capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
        providerFamily: "anthropic",
        executionLocation: "local",
        adapter: "claude_code_cli",
        authMode: "subscription",
        fixtureOnly: false,
      },
      {
        id: "cursor_local",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Cursor CLI is unavailable",
        capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
        providerFamily: "cursor",
        executionLocation: "local",
        adapter: "cursor_agent_cli",
        authMode: "subscription",
        fixtureOnly: false,
      },
      {
        id: "cursor_fixture",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Adapter cursor_fixture is not registered",
        capabilities: ["planning", "coding", "execution"],
        providerFamily: "cursor",
        executionLocation: "local",
        adapter: "cursor_fixture",
        authMode: "fixture",
        fixtureOnly: true,
      },
      {
        id: "cursor_cloud_fixture",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Adapter cursor_fixture is not registered",
        capabilities: ["planning", "coding", "execution", "background", "remote"],
        providerFamily: "cursor",
        executionLocation: "remote",
        adapter: "cursor_fixture",
        authMode: "fixture",
        fixtureOnly: true,
      },
      {
        id: "openrouter_fixture",
        version: "1.0.0",
        readiness: "unavailable",
        reason: "Adapter openrouter_fixture is not registered",
        capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read"],
        providerFamily: "openrouter",
        executionLocation: "local",
        adapter: "openrouter_fixture",
        authMode: "fixture",
        fixtureOnly: true,
      },
    ]);
    expect(result.stdout).not.toContain("doctor-profile-secret");
    expect(output.profiles).not.toHaveProperty("environment");
  });

  it("cancels an active run through the authenticated loopback API", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-cli-cancel-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dataDirectory = join(parent, "runtime");
    const config = ensureRuntime({ runtimeDirectory: dataDirectory });
    const database = openDatabase(config.databasePath);
    const repository = new AgentRepository(database);
    const item = repository.ingest({ ...envelope, requested_engine: "fake" });
    repository.transition(item.id, "ready");
    database.close();

    let adapterSawAbort = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) =>
        new Promise((resolve) => {
          markStarted();
          signal.addEventListener(
            "abort",
            () => {
              adapterSawAbort = true;
              resolve({ status: "cancelled", output: "" });
            },
            { once: true },
          );
        }),
    };
    const running = await startAgentOS({
      runtimeDirectory: dataDirectory,
      worker: { adapters: [adapter], pollMs: 5 },
    });
    cleanups.push(() => running.close());
    await started;

    const result = await runCliAsync(dataDirectory, ["cancel", item.id]);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: item.id, state: "cancelled" });
    expect(adapterSawAbort).toBe(true);
    const verificationDatabase = openDatabase(config.databasePath);
    const verificationRepository = new AgentRepository(verificationDatabase);
    expect(verificationRepository.getWorkItem(item.id)?.state).toBe("cancelled");
    verificationDatabase.close();
  });
});
