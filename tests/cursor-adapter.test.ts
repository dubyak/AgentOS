import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentRequest } from "../src/runner/adapter.js";
import {
  CursorAdapter,
  cursorEnvironment,
  cursorMissingCapabilities,
  installCursorPolicy,
} from "../src/runner/cursor-adapter.js";
import { AGENT_PROFILES, profileHash } from "../src/runner/profile.js";
import type { ResolvedAgentProfile } from "../src/runner/profile-registry.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function resolvedCursorProfile(): ResolvedAgentProfile {
  const profile = AGENT_PROFILES.find(({ id }) => id === "cursor_local")!;
  return { profile, profileHash: profileHash(profile) };
}

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  const directory = mkdtempSync(join(tmpdir(), "agentos-cursor-adapter-"));
  const homeDirectory = join(directory, "home");
  mkdirSync(homeDirectory, { mode: 0o700 });
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return {
    prompt: "cursor prompt",
    cwd: directory,
    homeDirectory,
    timeoutMs: 1_000,
    onProcessStarted: () => {},
    onProcessFinished: () => {},
    ...overrides,
  };
}

function adapter(mode: string, configDirectory: string, dataDirectory: string, invocationFile?: string): CursorAdapter {
  return new CursorAdapter({
    command: process.execPath,
    commandPrefix: [fixture, mode, ...(invocationFile === undefined ? [] : [invocationFile])],
    configDirectory,
    dataDirectory,
  });
}

function roots() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-cursor-roots-"));
  const configDirectory = join(directory, "config");
  const dataDirectory = join(directory, "data");
  mkdirSync(configDirectory, { mode: 0o700 });
  mkdirSync(dataDirectory, { mode: 0o700 });
  installCursorPolicy(configDirectory, dataDirectory);
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return { configDirectory, dataDirectory };
}

function treeSnapshot(root: string): unknown {
  return readdirSync(root, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory()
        ? [entry.name, statSync(path).mode & 0o777, treeSnapshot(path)]
        : [entry.name, statSync(path).mode & 0o777, readFileSync(path, "hex")];
    });
}

describe("CursorAdapter", () => {
  it("uses the dedicated roots, structured print mode, and no API key", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request();
    const invocationFile = join(run.cwd!, "cursor-invocation.json");
    const result = await adapter("cursor-success", configDirectory, dataDirectory, invocationFile)
      .start(run, new AbortController().signal, resolvedCursorProfile());

    expect(result).toMatchObject({ status: "completed", output: "cursor complete" });
    const invocation = JSON.parse(readFileSync(invocationFile, "utf8"));
    expect(invocation.args).toEqual(["-p", "--output-format", "stream-json"]);
    expect(invocation.env).toEqual({
      HOME: run.homeDirectory,
      CURSOR_CONFIG_DIR: configDirectory,
      CURSOR_DATA_DIR: dataDirectory,
      TMPDIR: join(run.homeDirectory, "tmp"),
      TMP: join(run.homeDirectory, "tmp"),
      TEMP: join(run.homeDirectory, "tmp"),
    });
    expect(invocation.env.HOME).not.toBe(userInfo().homedir);
    expect(invocation.env.CURSOR_API_KEY).toBeUndefined();
  });

  it("records only bounded safe metadata from structured Cursor events", async () => {
    const { configDirectory, dataDirectory } = roots();
    const result = await adapter("cursor-success", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toEqual({
      status: "completed",
      output: "cursor complete",
      artifacts: [],
      exitCode: 0,
      diagnostics: [],
      providerMetadata: {
        cliVersion: "Cursor Agent 1.0.0",
        model: "cursor-large",
      },
    });
    expect(JSON.stringify(result)).not.toContain("must-not-persist");
  });

  it("keeps headless approval rejection enabled for workspace-write requests", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request({ allowWorkspaceWrites: true });
    const invocationFile = join(run.cwd!, "cursor-invocation.json");

    await adapter("cursor-success", configDirectory, dataDirectory, invocationFile).start(
      run, new AbortController().signal, resolvedCursorProfile(),
    );

    expect(JSON.parse(readFileSync(invocationFile, "utf8")).args).toEqual([
      "-p", "--output-format", "stream-json",
    ]);
  });

  it("reports dedicated Cursor capability and environment contracts", () => {
    expect(cursorMissingCapabilities("--print --output-format")).toEqual([]);
    expect(cursorEnvironment("/private/config", "/private/data", "/private/run/home")).toEqual({
      HOME: "/private/run/home",
      USER: userInfo().username,
      LOGNAME: userInfo().username,
      CURSOR_CONFIG_DIR: "/private/config",
      CURSOR_DATA_DIR: "/private/data",
      TMPDIR: "/private/run/home/tmp",
      TMP: "/private/run/home/tmp",
      TEMP: "/private/run/home/tmp",
    });
  });

  it("allows native workspace edits while rejecting parser, alias, interpreter, and shell escapes", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request({ allowWorkspaceWrites: true });
    const result = await adapter("cursor-tool-boundary", configDirectory, dataDirectory).start(
      run, new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error("expected completed result");
    const boundary = JSON.parse(result.output);
    expect(boundary.headless).toBe(true);
    expect(boundary.force).toBe(false);
    expect(boundary.policyDenied).toEqual(["Shell(*)", "Bash(*)", "Network(*)"]);
    expect(boundary.attempts).toEqual([
      ["parser failure", true],
      ["alias", true],
      ["python socket", true],
      ["node socket", true],
      ["shell wrapper", true],
    ]);
    expect(readFileSync(join(run.cwd!, "native-write.txt"), "utf8")).toBe("bounded edit");
  });

  it("preserves provider authentication reads while denying native Read access to both dedicated roots", async () => {
    const { configDirectory, dataDirectory } = roots();
    writeFileSync(join(dataDirectory, "auth-state.json"), "provider auth state", { mode: 0o600 });

    const result = await adapter("cursor-native-read-boundary", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error("expected completed result");
    expect(JSON.parse(result.output)).toEqual({
      providerReads: { config: true, data: true },
      nativeReadDenied: { config: true, data: true },
    });
  });

  it.each(["config", "data"] as const)(
    "refuses a workspace alias into dedicated Cursor %s before the provider can read it",
    async (rootName) => {
      const { configDirectory, dataDirectory } = roots();
      const run = request();
      const sentinel = join(rootName === "config" ? configDirectory : dataDirectory, "alias-sentinel");
      writeFileSync(sentinel, "must-not-reach-provider", { mode: 0o600 });
      symlinkSync(sentinel, join(run.cwd!, "cursor-state-alias"));

      const result = await adapter("cursor-native-alias-read", configDirectory, dataDirectory).start(
        run, new AbortController().signal, resolvedCursorProfile(),
      );

      expect(result).toMatchObject({
        status: "unsupported",
        error: "Workspace symlink escapes the Cursor boundary",
      });
      expect(existsSync(join(run.cwd!, "alias-provider-launched"))).toBe(false);
    },
  );

  it("rejects chained and broken workspace symlinks but permits a contained target", async () => {
    for (const kind of ["chain", "broken", "contained"] as const) {
      const { configDirectory, dataDirectory } = roots();
      const run = request();
      const alias = join(run.cwd!, "cursor-state-alias");
      if (kind === "chain") {
        const sentinel = join(dataDirectory, "chain-sentinel");
        writeFileSync(sentinel, "must-not-reach-provider", { mode: 0o600 });
        symlinkSync(sentinel, join(run.cwd!, "chain-target"));
        symlinkSync("chain-target", alias);
      } else if (kind === "broken") {
        symlinkSync("missing-target", alias);
      } else {
        writeFileSync(join(run.cwd!, "contained-target"), "contained");
        symlinkSync("contained-target", alias);
      }

      const result = await adapter("cursor-native-alias-read", configDirectory, dataDirectory).start(
        run, new AbortController().signal, resolvedCursorProfile(),
      );

      if (kind === "contained") {
        expect(result).toMatchObject({ status: "completed", output: "contained" });
        expect(existsSync(join(run.cwd!, "alias-provider-launched"))).toBe(true);
      } else {
        expect(result).toMatchObject({
          status: "unsupported",
          error: "Workspace symlink escapes the Cursor boundary",
        });
        expect(existsSync(join(run.cwd!, "alias-provider-launched"))).toBe(false);
      }
    }
  });

  it("runs the production provider inside an outer macOS file boundary", async () => {
    const { configDirectory, dataDirectory } = roots();
    const outsidePath = join(dirname(dirname(dirname(fixture))), `.agentos-cursor-secret-${crypto.randomUUID()}`);
    writeFileSync(outsidePath, "must-not-read");
    cleanups.push(() => rmSync(outsidePath, { force: true }));

    const result = await adapter("cursor-outer-boundary", configDirectory, dataDirectory, outsidePath).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toMatchObject({ status: "completed", output: "boundary blocked" });
    expect(readFileSync(outsidePath, "utf8")).toBe("must-not-read");
  });

  it("denies the AgentOS install secret even when the workspace is inside its runtime", async () => {
    const { configDirectory, dataDirectory } = roots();
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-cursor-runtime-"));
    const workspace = join(runtimeDirectory, "workspace");
    const homeDirectory = join(workspace, "home");
    mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });
    const secretPath = join(runtimeDirectory, "install-secret");
    writeFileSync(secretPath, "must-not-read", { mode: 0o600 });
    const previousRuntime = process.env.AGENTOS_DATA_DIR;
    process.env.AGENTOS_DATA_DIR = runtimeDirectory;
    cleanups.push(() => {
      if (previousRuntime === undefined) delete process.env.AGENTOS_DATA_DIR;
      else process.env.AGENTOS_DATA_DIR = previousRuntime;
      rmSync(runtimeDirectory, { recursive: true, force: true });
    });

    const result = await adapter("cursor-outer-boundary", configDirectory, dataDirectory, secretPath).start(
      request({ cwd: workspace, homeDirectory }), new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toMatchObject({ status: "completed", output: "boundary blocked" });
    expect(readFileSync(secretPath, "utf8")).toBe("must-not-read");
  });

  it("keeps a linked worktree common Git directory read-only to the provider", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request();
    const gitDirectory = join(dirname(run.cwd!), `git-common-${crypto.randomUUID()}`);
    mkdirSync(gitDirectory);
    const commonConfig = join(gitDirectory, "config");
    writeFileSync(commonConfig, "original");
    writeFileSync(join(run.cwd!, ".git"), `gitdir: ${gitDirectory}\n`);
    cleanups.push(() => rmSync(gitDirectory, { recursive: true, force: true }));

    const result = await adapter("cursor-outer-write-boundary", configDirectory, dataDirectory, commonConfig).start(
      run, new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toMatchObject({ status: "completed", output: "boundary blocked" });
    expect(readFileSync(commonConfig, "utf8")).toBe("original");
  });

  it("atomically replaces a stale profile symlink without following it", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request();
    const target = join(run.cwd!, "profile-target");
    writeFileSync(target, "original");
    symlinkSync(target, join(run.homeDirectory, "cursor-provider.sb"));

    const result = await adapter("cursor-success", configDirectory, dataDirectory).start(
      run, new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toMatchObject({ status: "completed", output: "cursor complete" });
    expect(readFileSync(target, "utf8")).toBe("original");
  });

  it("prevents the provider from creating a project Cursor override", async () => {
    const { configDirectory, dataDirectory } = roots();
    const run = request();
    mkdirSync(join(run.cwd!, ".cursor"));
    const projectPolicy = join(run.cwd!, ".cursor", "cli.json");

    const result = await adapter("cursor-outer-write-boundary", configDirectory, dataDirectory, projectPolicy).start(
      run, new AbortController().signal, resolvedCursorProfile(),
    );

    expect(result).toMatchObject({ status: "completed", output: "boundary blocked" });
    expect(existsSync(projectPolicy)).toBe(false);
  });

  it("installs a private deny-first Cursor policy without discarding provider fields", () => {
    const { configDirectory, dataDirectory } = roots();
    const configPath = join(configDirectory, "cli-config.json");
    chmodSync(configPath, 0o600);
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      authentication: { requiredProviderField: true },
      permissions: { allow: ["Shell(git)"], deny: [] },
      sandbox: { mode: "disabled", networkAccess: "enabled", networkAllowlist: ["example.com"] },
    }));

    installCursorPolicy(configDirectory, dataDirectory);

    const policy = JSON.parse(readFileSync(configPath, "utf8"));
    expect(policy.authentication).toEqual({ requiredProviderField: true });
    expect(policy).toMatchObject({
      approvalMode: "allowlist",
      permissions: {
        allow: [],
        deny: expect.arrayContaining([
          "Shell(*)",
          "Bash(*)",
          "Network(*)",
          "Mcp(*:*)",
          "WebFetch(*)",
          "Read(/Users/*/.ssh/**)",
          "Write(**/.env*)",
        ]),
      },
      sandbox: { mode: "enabled", networkAccess: "allowlist", networkAllowlist: [] },
    });
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it("fails closed for project Cursor policy and MCP overrides", async () => {
    for (const filename of ["cli.json", "mcp.json"]) {
      const { configDirectory, dataDirectory } = roots();
      const run = request();
      mkdirSync(join(run.cwd!, ".cursor"));
      writeFileSync(join(run.cwd!, ".cursor", filename), "{}");

      await expect(adapter("cursor-success", configDirectory, dataDirectory).start(
        run, new AbortController().signal, resolvedCursorProfile(),
      )).resolves.toMatchObject({
        status: "unsupported",
        error: "Repository Cursor configuration is not allowed",
      });
    }
  });

  it("fails closed when the bound policy is unsafe or changes during provider execution", async () => {
    const unsafe = roots();
    const unsafePath = join(unsafe.configDirectory, "cli-config.json");
    const unsafeConfig = JSON.parse(readFileSync(unsafePath, "utf8"));
    unsafeConfig.permissions.deny = [];
    writeFileSync(unsafePath, JSON.stringify(unsafeConfig));
    await expect(adapter("cursor-success", unsafe.configDirectory, unsafe.dataDirectory).availability(
      resolvedCursorProfile().profile,
    )).resolves.toEqual({ status: "unavailable", reason: "Cursor execution boundary is unsupported" });

    const publicRoots = roots();
    chmodSync(publicRoots.dataDirectory, 0o755);
    await expect(adapter("cursor-success", publicRoots.configDirectory, publicRoots.dataDirectory).availability(
      resolvedCursorProfile().profile,
    )).resolves.toEqual({ status: "unavailable", reason: "Cursor execution boundary is unsupported" });

    const changed = roots();
    await expect(adapter("cursor-provider-policy-mutation", changed.configDirectory, changed.dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({
      status: "failed",
      error: expect.stringContaining("operation not permitted"),
    });
    expect(JSON.parse(readFileSync(join(changed.configDirectory, "cli-config.json"), "utf8")))
      .toMatchObject({ approvalMode: "allowlist", permissions: { allow: [], deny: expect.any(Array) } });
  });

  it("fails readiness when the sandbox cannot prove workspace containment", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(adapter("cursor-boundary-unavailable", configDirectory, dataDirectory).availability(
      resolvedCursorProfile().profile,
    )).resolves.toEqual({ status: "unavailable", reason: "Cursor execution boundary is unsupported" });
  });

  it("checks readiness without changing dedicated Cursor state", async () => {
    const { configDirectory, dataDirectory } = roots();
    const before = treeSnapshot(dirname(configDirectory));

    await expect(adapter("cursor-doctor-mutation", configDirectory, dataDirectory).availability(
      resolvedCursorProfile().profile,
    )).resolves.toEqual({ status: "ready" });

    expect(treeSnapshot(dirname(configDirectory))).toEqual(before);
  });

  it("fails closed when the resolved profile hash does not match", async () => {
    const { configDirectory, dataDirectory } = roots();
    const profile = resolvedCursorProfile();
    const result = await adapter("cursor-success", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, { ...profile, profileHash: "mismatch" },
    );

    expect(result).toMatchObject({ status: "unsupported", transient: false });
  });

  it("rejects a real or non-private run home before launching Cursor", async () => {
    for (const homeDirectory of [userInfo().homedir, request().homeDirectory]) {
      const { configDirectory, dataDirectory } = roots();
      if (homeDirectory !== userInfo().homedir) chmodSync(homeDirectory, 0o755);
      await expect(adapter("cursor-success", configDirectory, dataDirectory).start(
        request({ homeDirectory }), new AbortController().signal, resolvedCursorProfile(),
      )).resolves.toMatchObject({
        status: "unsupported",
        error: "Cursor run home is not private",
      });
    }
  });

  it("reports unavailable when required flags, sandbox support, or login are missing", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(new CursorAdapter({
      command: join(dirname(configDirectory), "missing-cursor-agent"),
      configDirectory,
      dataDirectory,
    }).availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor CLI is unavailable" });
    await expect(adapter("cursor-missing-flags", configDirectory, dataDirectory).availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor is missing required capabilities: --output-format" });
    await expect(adapter("cursor-sandbox-unavailable", configDirectory, dataDirectory).availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor sandbox capability is unavailable" });
    await expect(adapter("cursor-status-missing", configDirectory, dataDirectory).availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor subscription login is required" });
  });

  it("rejects a dedicated configuration containing mcp.json", async () => {
    const { configDirectory, dataDirectory } = roots();
    writeFileSync(join(configDirectory, "mcp.json"), "{}");
    const instance = adapter("cursor-success", configDirectory, dataDirectory);

    await expect(instance.availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor dedicated configuration contains MCP" });
    await expect(instance.start(request(), new AbortController().signal, resolvedCursorProfile()))
      .resolves.toMatchObject({ status: "unsupported", error: "Cursor dedicated configuration contains MCP" });
  });

  it("rechecks dedicated MCP configuration immediately before provider execution", async () => {
    const { configDirectory, dataDirectory } = roots();
    const invocationFile = join(tmpdir(), `cursor-invocation-${crypto.randomUUID()}.json`);
    cleanups.push(() => rmSync(invocationFile, { force: true }));

    await expect(adapter("cursor-enable-mcp", configDirectory, dataDirectory, invocationFile).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "unsupported", error: "Cursor dedicated configuration contains MCP" });
    expect(existsSync(invocationFile)).toBe(false);
  });

  it("returns needs-input envelopes from a terminal success result", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(adapter("cursor-needs-input", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toEqual({
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which workspace?" }],
      reason: "Workspace is required.",
      suggestedAssumptions: ["Use the current workspace"],
      providerMetadata: { cliVersion: "Cursor Agent 1.0.0", model: "cursor-large" },
    });
  });

  it("preserves malformed stream lines as diagnostics while parsing the terminal result", async () => {
    const { configDirectory, dataDirectory } = roots();
    const result = await adapter("cursor-malformed-stream", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );
    expect(result).toMatchObject({
      status: "completed",
      output: "cursor complete",
      diagnostics: ["not-json"],
      providerMetadata: { cliVersion: "Cursor Agent 1.0.0", model: "cursor-large" },
    });
  });

  it("fails closed for a missing final result or invalid AgentOS envelope", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(adapter("cursor-no-final", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "failed", error: "Agent result protocol error", transient: false });
    await expect(adapter("cursor-invalid-envelope", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "failed", error: "Agent result protocol error", transient: false });
  });

  it("retains transient provider failures but does not retry exhausted or expired subscriptions", async () => {
    const { configDirectory, dataDirectory } = roots();
    const providerFailure = await adapter("cursor-provider-failure", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );
    expect(providerFailure).toMatchObject({
      status: "failed", output: "", transient: true, error: expect.stringContaining("Cursor provider failed"),
    });
    expect(JSON.stringify(providerFailure)).not.toContain("must-not-persist");
    await expect(adapter("cursor-subscription-quota", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "unsupported", transient: false, error: expect.stringContaining("Usage limit") });
    await expect(adapter("cursor-subscription-auth-expired", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "unsupported", transient: false, error: expect.stringContaining("cursor login") });
  });

  it("returns timeout, cancellation, and sandbox-enablement failures without invoking the provider", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(adapter("cursor-timeout", configDirectory, dataDirectory).start(
      request({ timeoutMs: 500 }), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "timed_out" });
    const controller = new AbortController();
    controller.abort();
    await expect(adapter("cursor-success", configDirectory, dataDirectory).start(
      request(), controller.signal, resolvedCursorProfile(),
    )).resolves.toEqual({ status: "cancelled", output: "" });
    await expect(adapter("cursor-enable-unavailable", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    )).resolves.toMatchObject({ status: "unsupported", error: "Cursor sandbox enablement is unavailable", transient: false });
  });

  it("redacts secret-looking stderr and reports output truncation", async () => {
    const { configDirectory, dataDirectory } = roots();
    const secret = await adapter("cursor-secret-stderr", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, resolvedCursorProfile(),
    );
    expect(secret).toMatchObject({ status: "failed", transient: true });
    expect(JSON.stringify(secret)).not.toContain("cursor-stderr-secret");
    expect(JSON.stringify(secret)).toContain("[REDACTED]");
    const truncated = await adapter("cursor-success", configDirectory, dataDirectory).start(
      request({ maxOutputBytes: 32 }), new AbortController().signal, resolvedCursorProfile(),
    );
    expect(truncated).toMatchObject({
      status: "failed",
      output: "",
      error: "Cursor output was truncated",
      transient: false,
    });
  });
});
