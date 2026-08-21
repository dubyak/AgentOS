import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentRequest } from "../src/runner/adapter.js";
import { CursorAdapter, cursorEnvironment, cursorMissingCapabilities } from "../src/runner/cursor-adapter.js";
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
  mkdirSync(homeDirectory);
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
  mkdirSync(configDirectory);
  mkdirSync(dataDirectory);
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return { configDirectory, dataDirectory };
}

describe("CursorAdapter", () => {
  it("uses the dedicated roots, structured print mode, and no API key", async () => {
    const { configDirectory, dataDirectory } = roots();
    const invocationFile = join(tmpdir(), `cursor-invocation-${crypto.randomUUID()}.json`);
    cleanups.push(() => rmSync(invocationFile, { force: true }));
    const result = await adapter("cursor-success", configDirectory, dataDirectory, invocationFile)
      .start(request(), new AbortController().signal, resolvedCursorProfile());

    expect(result).toMatchObject({ status: "completed", output: "cursor complete" });
    const invocation = JSON.parse(readFileSync(invocationFile, "utf8"));
    expect(invocation.args).toEqual(["-p", "--output-format", "stream-json"]);
    expect(invocation.env).toEqual({ CURSOR_CONFIG_DIR: configDirectory, CURSOR_DATA_DIR: dataDirectory });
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

  it("adds --force only for a workspace-write request", async () => {
    const { configDirectory, dataDirectory } = roots();
    const invocationFile = join(tmpdir(), `cursor-invocation-${crypto.randomUUID()}.json`);
    cleanups.push(() => rmSync(invocationFile, { force: true }));

    await adapter("cursor-success", configDirectory, dataDirectory, invocationFile).start(
      request({ allowWorkspaceWrites: true }), new AbortController().signal, resolvedCursorProfile(),
    );

    expect(JSON.parse(readFileSync(invocationFile, "utf8")).args).toEqual([
      "-p", "--output-format", "stream-json", "--force",
    ]);
  });

  it("reports dedicated Cursor capability and environment contracts", () => {
    expect(cursorMissingCapabilities("--print --output-format")).toEqual(["--force"]);
    expect(cursorEnvironment("/private/config", "/private/data")).toMatchObject({
      CURSOR_CONFIG_DIR: "/private/config",
      CURSOR_DATA_DIR: "/private/data",
    });
  });

  it("fails closed when the resolved profile hash does not match", async () => {
    const { configDirectory, dataDirectory } = roots();
    const profile = resolvedCursorProfile();
    const result = await adapter("cursor-success", configDirectory, dataDirectory).start(
      request(), new AbortController().signal, { ...profile, profileHash: "mismatch" },
    );

    expect(result).toMatchObject({ status: "unsupported", transient: false });
  });

  it("reports unavailable when required flags, sandbox support, or login are missing", async () => {
    const { configDirectory, dataDirectory } = roots();
    await expect(adapter("cursor-missing-flags", configDirectory, dataDirectory).availability(resolvedCursorProfile().profile))
      .resolves.toEqual({ status: "unavailable", reason: "Cursor is missing required capabilities: --force" });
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
