import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentRequest } from "../src/runner/adapter.js";
import { ClaudeAdapter } from "../src/runner/claude-adapter.js";
import { CodexAdapter } from "../src/runner/codex-adapter.js";
import * as processRunner from "../src/runner/process.js";
import {
  runCapabilityProbe,
  runProcess,
  startProcess,
  terminateOwnedProcessGroup,
} from "../src/runner/process.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agent.mjs");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function adapterRequest(): AgentRequest {
  const directory = mkdtempSync(join(tmpdir(), "agentos-adapter-request-"));
  const homeDirectory = join(directory, "home");
  mkdirSync(homeDirectory);
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return {
    prompt: "prompt",
    cwd: directory,
    homeDirectory,
    timeoutMs: 5_000,
    onProcessStarted: () => {},
    onProcessFinished: () => {},
  };
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Process ${pid} remained alive`);
}

describe("runProcess", () => {
  it("kills capability-probe descendants when the probe times out", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-capability-probe-"));
    const pidFile = join(directory, "child.pid");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const result = await runCapabilityProbe({
      command: process.execPath,
      args: [fixture, "spawn-child", pidFile],
      timeoutMs: 1_000,
    });
    const childPid = Number(readFileSync(pidFile, "utf8"));
    cleanups.push(() => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    });

    expect(result.status).toBe("timed_out");
    await waitForProcessExit(childPid);
  });

  it("passes the prompt through stdin and reports successful output", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "success"],
      stdin: "prompt",
      signal: new AbortController().signal,
    });

    expect(result.status).toBe("completed");
    expect(result.output).toContain("fixture complete: prompt");
    expect(result.exitCode).toBe(0);
  });

  it("reports a nonzero exit and stderr", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "failure"],
      stdin: "prompt",
      signal: new AbortController().signal,
    });

    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(7);
    expect(result.error).toContain("fixture failed");
  });

  it("reports a missing executable as a failed process", async () => {
    const result = await runProcess({
      command: join(tmpdir(), `missing-agent-${crypto.randomUUID()}`),
      args: [],
      stdin: "prompt",
      signal: new AbortController().signal,
    });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("ENOENT");
  });

  it("times out a process", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "wait"],
      stdin: "prompt",
      signal: new AbortController().signal,
      timeoutMs: 20,
      killGraceMs: 20,
    });

    expect(result.status).toBe("timed_out");
  });

  it("reports an aborted process as cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "wait"],
      stdin: "prompt",
      signal: controller.signal,
      killGraceMs: 20,
    });

    expect(result.status).toBe("cancelled");
  });

  it("terminates the spawned process group when cancelled", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-"));
    const pidFile = join(directory, "child.pid");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const controller = new AbortController();
    const resultPromise = runProcess({
      command: process.execPath,
      args: [fixture, "spawn-child", pidFile],
      stdin: "prompt",
      signal: controller.signal,
      killGraceMs: 30,
    });

    while (true) {
      try {
        if (readFileSync(pidFile, "utf8")) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const childPid = Number(readFileSync(pidFile, "utf8"));
    controller.abort();

    expect((await resultPromise).status).toBe("cancelled");
    await waitForProcessExit(childPid);
  });

  it("force-kills a surviving group child after its parent exits on SIGTERM", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-"));
    const pidFile = join(directory, "child.pid");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const controller = new AbortController();
    const resultPromise = runProcess({
      command: process.execPath,
      args: [fixture, "spawn-child-parent-exits", pidFile],
      stdin: "prompt",
      signal: controller.signal,
      killGraceMs: 30,
    });

    while (true) {
      try {
        if (readFileSync(pidFile, "utf8")) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const childPid = Number(readFileSync(pidFile, "utf8"));
    controller.abort();

    expect((await resultPromise).status).toBe("cancelled");
    await waitForProcessExit(childPid);
  });

  it("reaps surviving process-group children before reporting successful completion", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-success-cleanup-"));
    const pidFile = join(directory, "child.pid");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "spawn-child-and-exit", pidFile],
      stdin: "prompt",
      signal: new AbortController().signal,
      killGraceMs: 30,
    });
    const childPid = Number(readFileSync(pidFile, "utf8"));
    cleanups.push(() => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    });

    expect(result.status).toBe("completed");
    await waitForProcessExit(childPid);
  });

  it("lets the persisted wrapper finish descendant cleanup after the worker host crashes", async () => {
    if (process.platform === "win32") return;
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-crash-cleanup-"));
    const pidFile = join(directory, "child.pid");
    const identityFile = join(directory, "identity.json");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const processModule = new URL("../src/runner/process.ts", import.meta.url).href;
    const hostSource = `
      const { writeFileSync } = await import("node:fs");
      const { startProcess } = await import(${JSON.stringify(processModule)});
      const handle = startProcess({
        command: process.execPath,
        args: ${JSON.stringify([fixture, "spawn-child-and-exit", pidFile])},
        stdin: "",
        signal: new AbortController().signal,
        killGraceMs: 500,
        onProcessStarted: (identity) => writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify(identity)),
      });
      await handle.result;
    `;
    const host = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", hostSource], {
      cwd: process.cwd(),
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        host.kill("SIGKILL");
      } catch {}
    });

    const deadline = Date.now() + 2_000;
    while (true) {
      try {
        if (readFileSync(pidFile, "utf8") && readFileSync(identityFile, "utf8")) break;
      } catch {}
      if (Date.now() >= deadline) throw new Error("Worker host did not persist process identity");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const childPid = Number(readFileSync(pidFile, "utf8"));
    cleanups.push(() => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    host.kill("SIGKILL");
    await new Promise<void>((resolve) => host.once("exit", () => resolve()));

    await waitForProcessExit(childPid);
  });

  it("preserves malformed JSON lines as bounded diagnostics", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "malformed"],
      stdin: "prompt",
      signal: new AbortController().signal,
      parseJsonLines: true,
    });

    expect(result.lines).toEqual([
      { stream: "stdout", text: '{"type":"progress","message":"first"}', value: { type: "progress", message: "first" } },
      { stream: "stdout", text: "not-json", malformed: true },
      { stream: "stdout", text: '{"type":"result","result":"done"}', value: { type: "result", result: "done" } },
    ]);
  });

  it("truncates captured output without stopping the child drain", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "large"],
      stdin: "prompt",
      signal: new AbortController().signal,
      maxOutputBytes: 1_024,
    });

    expect(result.status).toBe("completed");
    expect(Buffer.byteLength(result.output)).toBe(1_024);
    expect(result.truncated).toBe(true);
  });

  it("bounds line record overhead when a child emits empty lines", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "empty-lines"],
      stdin: "prompt",
      signal: new AbortController().signal,
      maxOutputBytes: 32,
    });

    expect(result.status).toBe("completed");
    expect(result.truncated).toBe(true);
    expect(result.lines.length).toBeLessThanOrEqual(1);
  });

  it("redacts bearer credentials and exact allowed environment secrets before return or broadcast", async () => {
    const broadcast: unknown[] = [];
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "emit-secrets"],
      stdin: "prompt",
      signal: new AbortController().signal,
      env: {
        OPENAI_API_KEY: "opaque-allowed-secret",
        HOME: "/private/exact-home-marker",
      },
      parseJsonLines: true,
      onLine: (line) => broadcast.push(line),
    });
    const visible = JSON.stringify({ result, broadcast });

    expect(visible).not.toContain("stdout-secret");
    expect(visible).not.toContain("stderr-secret");
    expect(visible).not.toContain("json-secret");
    expect(visible).not.toContain("opaque-allowed-secret");
    expect(visible).not.toContain("/private/exact-home-marker");
    expect(visible).toContain("[REDACTED]");
    expect(processRunner).not.toHaveProperty("rawProcessLineValue");
  });

  it("does not expose the prompt in argv or pass non-allowlisted environment values", async () => {
    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "inspect", "visible"],
      stdin: "private prompt",
      signal: new AbortController().signal,
      env: { AGENTOS_TEST_SECRET: "must-not-leak" },
    });

    expect(JSON.parse(result.output)).toEqual({ args: ["visible"], input: "private prompt" });
  });

  it("passes dedicated Cursor roots while still filtering unrelated environment values", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-cursor-environment-"));
    const outputPath = join(directory, "environment.json");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    await runProcess({
      command: process.execPath,
      args: [fixture, "write-environment", outputPath],
      stdin: "",
      signal: new AbortController().signal,
      env: {
        CURSOR_CONFIG_DIR: "/private/cursor-config",
        CURSOR_DATA_DIR: "/private/cursor-data",
        CURSOR_API_KEY: "must-not-pass",
      },
    });

    expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({
      CURSOR_CONFIG_DIR: "/private/cursor-config",
      CURSOR_DATA_DIR: "/private/cursor-data",
    });
  });

  it("inherits no ambient home, config, SSH agent, or adapter credentials", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-environment-"));
    const outputPath = join(directory, "environment.json");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const original = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    process.env.XDG_CONFIG_HOME = "/ambient/config";
    process.env.SSH_AUTH_SOCK = "/ambient/ssh-agent";
    process.env.ANTHROPIC_API_KEY = "ambient-anthropic-key";
    cleanups.push(() => {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    await runProcess({
      command: process.execPath,
      args: [fixture, "write-environment", outputPath],
      stdin: "",
      signal: new AbortController().signal,
      env: { HOME: "/isolated/home" },
    });

    expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({ HOME: "/isolated/home" });
  });

  it("persists process ownership before releasing the child start gate", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-process-gate-"));
    const outputPath = join(directory, "started.json");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    let identityPersisted = false;

    const result = await runProcess({
      command: process.execPath,
      args: [fixture, "write-environment", outputPath],
      stdin: "",
      signal: new AbortController().signal,
      onProcessStarted: (identity) => {
        expect(identity.ownershipToken).toMatch(/^[0-9a-f-]{36}$/);
        expect(() => readFileSync(outputPath)).toThrow();
        identityPersisted = true;
      },
    });

    expect(identityPersisted).toBe(true);
    expect(result.status).toBe("completed");
    expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({});
  });

  it("refuses to terminate a process group whose persisted start evidence does not match", async () => {
    if (process.platform === "win32") return;
    let identity: Parameters<typeof terminateOwnedProcessGroup>[0] | undefined;
    const handle = startProcess({
      command: process.execPath,
      args: [fixture, "wait"],
      stdin: "",
      signal: new AbortController().signal,
      killGraceMs: 20,
      onProcessStarted: (actual) => {
        identity = actual;
      },
    });
    cleanups.push(() => {
      try {
        process.kill(-handle.pid, "SIGKILL");
      } catch {}
    });
    expect(identity).toBeDefined();
    expect(identity?.ownershipToken).toMatch(/^[0-9a-f-]{36}$/);

    expect(await terminateOwnedProcessGroup(
      { ...identity!, ownershipToken: crypto.randomUUID() },
      { killGraceMs: 20 },
    )).toBe("unverified");
    expect(() => process.kill(handle.pid, 0)).not.toThrow();

    expect(await terminateOwnedProcessGroup(
      { ...identity!, startedAt: "2000-01-01T00:00:00.000Z" },
      { killGraceMs: 20 },
    )).toBe("unverified");
    expect(() => process.kill(handle.pid, 0)).not.toThrow();

    expect(await terminateOwnedProcessGroup(identity!, { killGraceMs: 20 })).toBe("terminated");
    await handle.result;
    await waitForProcessExit(handle.pid);
  });
});

describe("CLI adapters", () => {
  it("reports Codex and Claude API-key fixtures ready after preserving their capability probes", async () => {
    const codex = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex"],
      apiKey: "test-openai-key",
    });
    const claude = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude"],
      apiKey: "test-anthropic-key",
    });

    await expect(codex.availability()).resolves.toEqual({ status: "ready" });
    await expect(claude.availability()).resolves.toEqual({ status: "ready" });
  });

  it("preserves Codex and Claude subscription authentication probes", async () => {
    const codex = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription"],
      apiKey: null,
      authMode: "subscription",
    });
    const claude = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription"],
      apiKey: null,
      authMode: "subscription",
    });

    await expect(codex.availability()).resolves.toEqual({ status: "ready" });
    await expect(claude.availability()).resolves.toEqual({ status: "ready" });
  });

  it("returns credential-free unavailable reasons for failed subscription probes", async () => {
    const codexSecret = "codex-adapter-secret";
    const claudeSecret = "claude-adapter-secret";
    const codex = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription-missing"],
      apiKey: codexSecret,
      authMode: "subscription",
    });
    const claude = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription-missing"],
      apiKey: claudeSecret,
      authMode: "subscription",
    });

    const codexAvailability = await codex.availability();
    const claudeAvailability = await claude.availability();

    expect(codexAvailability).toEqual({ status: "unavailable", reason: "Codex subscription authentication is unavailable" });
    expect(claudeAvailability).toEqual({ status: "unavailable", reason: "Claude subscription authentication is unavailable" });
    expect(JSON.stringify([codexAvailability, claudeAvailability])).not.toContain(codexSecret);
    expect(JSON.stringify([codexAvailability, claudeAvailability])).not.toContain(claudeSecret);
  });

  it("probes and invokes Codex with explicit execution safety flags", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex"],
      apiKey: "test-openai-key",
    });
    const request = adapterRequest();
    const started: string[] = [];
    const finished: string[] = [];
    request.onProcessStarted = (identity) => {
      started.push(identity.ownershipToken);
    };
    request.onProcessFinished = (identity) => {
      finished.push(identity.ownershipToken);
    };
    const result = await adapter.start(request, new AbortController().signal);
    expect(result).toMatchObject({ status: "completed", output: "codex complete", exitCode: 0 });
    expect(started).toHaveLength(2);
    expect(finished).toEqual(started);
  });

  it("returns Codex needs-input envelopes from final agent text", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-needs-input"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toEqual({
      status: "needs_input",
      questions: [{ id: "project", prompt: "Which harness do you mean?" }],
      reason: "The target project changes the research scope.",
      suggestedAssumptions: ["Assume AgentOS"],
    });
  });

  it("preserves escaped planning JSON from a Codex completed envelope", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-planning"],
      apiKey: "test-openai-key",
    });

    await expect(adapter.start(adapterRequest(), new AbortController().signal)).resolves.toMatchObject({
      status: "completed",
      output: '{"decision":"plan","plan":"# Migration\\n\\n1. Test"}',
    });
  });

  it("fails closed when Codex final agent text is malformed", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-malformed-success"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      diagnostics: [expect.stringContaining("Agent result protocol error")],
    });
  });

  it("does not parse non-final Codex events as model envelopes", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-no-final"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      error: "Agent result protocol error",
      transient: false,
    });
  });

  it("rejects a malformed final Codex marker instead of using an earlier valid result", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-malformed-final-marker"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      exitCode: 0,
    });
  });

  it("overwrites Codex model metadata with authoritative process metadata", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-spoof-metadata"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "completed",
      output: "authoritative metadata",
      exitCode: 0,
      diagnostics: [expect.stringContaining("[REDACTED]")],
    });
    expect(JSON.stringify(result)).not.toContain("model diagnostic");
    expect(JSON.stringify(result)).not.toContain("process-diagnostic-secret");
  });

  it("parses Codex envelopes before redacting normalized output", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-secret-output"],
      apiKey: "test-openai-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({ status: "completed", output: "[REDACTED]", exitCode: 0 });
    expect(JSON.stringify(result)).not.toContain("ghp_codex-provider-secret");
  });

  it("does not mistake another Codex flag for approval configuration support", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-no-approval"],
      apiKey: "test-openai-key",
    });
    const result = await adapter.start(
      adapterRequest(),
      new AbortController().signal,
    );
    expect(result.status).toBe("unsupported");
    if (result.status !== "unsupported") throw new Error("Expected unsupported result");
    expect(result.error).toContain("--ask-for-approval or --config");
  });

  it("uses the long Codex config flag when that is the probed capability", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-long-config"],
      apiKey: "test-openai-key",
    });
    const result = await adapter.start(
      adapterRequest(),
      new AbortController().signal,
    );
    expect(result).toMatchObject({ status: "completed", output: "long config used" });
  });

  it("redacts and preserves malformed diagnostics from failed adapters", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-failure-secret"],
      apiKey: "test-openai-key",
    });
    const result = await adapter.start(
      adapterRequest(),
      new AbortController().signal,
    );
    const visible = JSON.stringify(result);

    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("Expected failed result");
    expect(result.diagnostics).toEqual(expect.arrayContaining([expect.stringContaining("malformed")]));
    expect(result.output).not.toContain("malformed");
    expect(visible).not.toContain("diagnostic-secret");
    expect(visible).not.toContain("failure-secret");
  });

  it("returns unsupported when a required Claude capability is absent", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "success"],
      apiKey: "test-anthropic-key",
    });
    const result = await adapter.start(
      adapterRequest(),
      new AbortController().signal,
    );
    expect(result.status).toBe("unsupported");
    if (result.status !== "unsupported") throw new Error("Expected unsupported result");
    expect(result.error).toContain("--print");
  });

  it("invokes Codex with an API key and an empty CODEX_HOME inside the isolated home", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-codex-isolated-"));
    const homeDirectory = join(directory, "home");
    mkdirSync(homeDirectory);
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-isolated"],
      apiKey: "isolated-api-key",
    });

    const result = await adapter.start({
      prompt: "prompt",
      cwd: directory,
      homeDirectory,
      timeoutMs: 1_000,
      onProcessStarted: () => {},
      onProcessFinished: () => {},
    }, new AbortController().signal);
    if (result.status !== "completed") throw new Error("Expected completed result");
    const invocation = JSON.parse(result.output);

    expect(result.status).toBe("completed");
    expect(invocation).toMatchObject({
      cwd: realpathSync(directory),
      env: {
        HOME: "[REDACTED]",
        CODEX_HOME: "[REDACTED]",
        OPENAI_API_KEY: "[REDACTED]",
      },
      authPresent: false,
      configPresent: false,
      codexHomeInsideIsolatedHome: true,
    });
    expect(invocation.env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(invocation.env).not.toHaveProperty("XDG_CONFIG_HOME");
    expect(invocation.args).toEqual(expect.arrayContaining([
      "--sandbox", "read-only", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    ]));
    expect(invocation.args).not.toContain("workspace-write");
    expect(existsSync(join(homeDirectory, ".codex", "auth.json"))).toBe(false);
  });

  it("refuses explicit Codex API-key mode when only host subscription auth exists", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-codex-no-auth-"));
    const homeDirectory = join(directory, "home");
    const hostCodexHome = join(directory, "host-codex");
    mkdirSync(homeDirectory);
    mkdirSync(hostCodexHome);
    writeFileSync(join(hostCodexHome, "auth.json"), "must-not-be-used");
    const originalCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = hostCodexHome;
    cleanups.push(() => {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
    });
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-isolated"],
      apiKey: null,
      authMode: "api_key",
    });

    const result = await adapter.start({
      prompt: "prompt",
      cwd: directory,
      homeDirectory,
      timeoutMs: 1_000,
      onProcessStarted: () => {
        throw new Error("Codex must not start without authentication");
      },
      onProcessFinished: () => {},
    }, new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      error: expect.stringContaining("authentication"),
    });
  });

  it("uses a saved Codex subscription without exposing its home to agent commands", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-codex-subscription-"));
    const homeDirectory = join(directory, "home");
    const codexHome = join(directory, "host-codex");
    mkdirSync(homeDirectory);
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "auth.json"), "fixture-subscription");
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription"],
      apiKey: null,
      authMode: "subscription",
      codexHome,
    });
    const started: string[] = [];
    const finished: string[] = [];

    const result = await adapter.start({
      prompt: "prompt",
      cwd: directory,
      homeDirectory,
      timeoutMs: 5_000,
      onProcessStarted: (identity) => started.push(identity.ownershipToken),
      onProcessFinished: (identity) => finished.push(identity.ownershipToken),
    }, new AbortController().signal);
    if (result.status !== "completed") throw new Error("Expected completed result");
    const invocation = JSON.parse(result.output);

    expect(result.status).toBe("completed");
    expect(invocation).toMatchObject({
      env: {
        HOME: "[REDACTED]",
        CODEX_HOME: "[REDACTED]",
      },
      authPresent: true,
      codexHomeInsideIsolatedHome: false,
    });
    expect(invocation.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(invocation.env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(invocation.args).toEqual(expect.arrayContaining([
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
      'default_permissions="agentos-readonly"',
      'permissions.agentos-readonly={ filesystem = { ":root" = "deny", ":minimal" = "read", ":workspace_roots" = { "." = "read" } }, network = { enabled = false } }',
    ]));
    expect(invocation.args).not.toContain("--sandbox");
    expect(started).toHaveLength(4);
    expect(finished).toEqual(started);
  });

  it("blocks Codex subscription work when CLI login is required", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription-missing"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("codex login"),
    });
  });

  it("blocks Codex subscription work without retry when its usage limit is exhausted", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription-quota"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("Usage limit"),
    });
  });

  it("blocks Codex without retry when subscription authentication expires after preflight", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription-auth-expired"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("codex login"),
    });
  });

  it("rejects Codex subscription execution when permission profiles are unsupported", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-subscription-profile-unsupported"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("permission profile"),
    });
  });

  it("keeps API-key Codex throttling retryable", async () => {
    const adapter = new CodexAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-codex-api-throttle"],
      apiKey: "test-openai-key",
      authMode: "api_key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({ status: "failed", transient: true });
    if (result.status !== "failed") throw new Error("Expected failed result");
    expect(result.error).toContain("429 rate limit");
  });

  it("refuses explicit Claude API-key mode without an API key", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude"],
      apiKey: null,
      authMode: "api_key",
    });
    const request = adapterRequest();
    request.onProcessStarted = () => {
      throw new Error("Claude must not start without authentication");
    };

    const result = await adapter.start(request, new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      error: expect.stringContaining("authentication"),
    });
  });

  it("returns Claude needs-input envelopes from final agent text", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-needs-input"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toEqual({
      status: "needs_input",
      questions: [{ id: "project", prompt: "Which harness do you mean?" }],
      reason: "The target project changes the research scope.",
      suggestedAssumptions: ["Assume AgentOS"],
    });
  });

  it("preserves escaped planning JSON from a Claude completed envelope", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-planning"],
      apiKey: "test-anthropic-key",
    });

    await expect(adapter.start(adapterRequest(), new AbortController().signal)).resolves.toMatchObject({
      status: "completed",
      output: '{"decision":"direct"}',
    });
  });

  it("fails closed when Claude final agent text is malformed", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-malformed-success"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      diagnostics: [expect.stringContaining("Agent result protocol error")],
    });
  });

  it("does not parse non-final Claude events as model envelopes", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-no-final"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      error: "Agent result protocol error",
      transient: false,
    });
  });

  it("rejects a malformed final Claude marker instead of using an earlier valid result", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-malformed-final-marker"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      exitCode: 0,
    });
  });

  it("overwrites Claude model metadata with authoritative process metadata", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-spoof-metadata"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "completed",
      output: "authoritative metadata",
      exitCode: 0,
      diagnostics: [expect.stringContaining("[REDACTED]")],
    });
    expect(JSON.stringify(result)).not.toContain("model diagnostic");
    expect(JSON.stringify(result)).not.toContain("process-diagnostic-secret");
  });

  it("parses Claude envelopes before redacting normalized output", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-secret-output"],
      apiKey: "test-anthropic-key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({ status: "completed", output: "[REDACTED]", exitCode: 0 });
    expect(JSON.stringify(result)).not.toContain("ghp_claude-provider-secret");
  });

  it("uses a saved Claude subscription with isolated tools and configuration", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-claude-subscription-"));
    const homeDirectory = join(directory, "home");
    mkdirSync(homeDirectory);
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription"],
      apiKey: null,
      authMode: "subscription",
    });
    const started: string[] = [];
    const finished: string[] = [];

    const result = await adapter.start({
      prompt: "prompt",
      cwd: directory,
      homeDirectory,
      timeoutMs: 5_000,
      onProcessStarted: (identity) => started.push(identity.ownershipToken),
      onProcessFinished: (identity) => finished.push(identity.ownershipToken),
    }, new AbortController().signal);
    if (result.status !== "completed") throw new Error("Expected completed result");
    const invocation = JSON.parse(result.output);

    expect(result.status).toBe("completed");
    expect(invocation.env).toMatchObject({
      HOME: "[REDACTED]",
      CLAUDE_CONFIG_DIR: "[REDACTED]",
    });
    expect(invocation.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(invocation.env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(invocation.args).toEqual(expect.arrayContaining([
      "--no-session-persistence",
      "--strict-mcp-config",
      "--tools",
      "",
      "--permission-mode",
      "plan",
    ]));
    expect(started).toHaveLength(3);
    expect(finished).toEqual(started);
  });

  it("blocks Claude subscription work when CLI login is required", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription-missing"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("claude"),
    });
    if (result.status !== "unsupported") throw new Error("Expected unsupported result");
    expect(result.error).toContain("/login");
  });

  it("blocks Claude subscription work without retry when its usage limit is exhausted", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription-quota"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("usage limit"),
    });
  });

  it("blocks Claude without retry when subscription authentication expires after preflight", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-subscription-auth-expired"],
      apiKey: null,
      authMode: "subscription",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({
      status: "unsupported",
      transient: false,
      error: expect.stringContaining("/login"),
    });
  });

  it("keeps API-key Claude throttling retryable", async () => {
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-api-throttle"],
      apiKey: "test-anthropic-key",
      authMode: "api_key",
    });

    const result = await adapter.start(adapterRequest(), new AbortController().signal);

    expect(result).toMatchObject({ status: "failed", transient: true });
    if (result.status !== "failed") throw new Error("Expected failed result");
    expect(result.error).toContain("not your usage limit");
  });

  it("invokes Claude with verbose stream output, no tools, no MCP, and no session persistence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-claude-isolated-"));
    const homeDirectory = join(directory, "home");
    mkdirSync(homeDirectory);
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      commandPrefix: [fixture, "probe-claude-isolated"],
      apiKey: "test-anthropic-key",
    });

    const started: string[] = [];
    const finished: string[] = [];
    const result = await adapter.start({
      prompt: "prompt",
      cwd: directory,
      homeDirectory,
      timeoutMs: 1_000,
      onProcessStarted: (identity) => started.push(identity.ownershipToken),
      onProcessFinished: (identity) => finished.push(identity.ownershipToken),
    }, new AbortController().signal);
    if (result.status !== "completed") throw new Error("Expected completed result");
    const invocation = JSON.parse(result.output);

    expect(result.status).toBe("completed");
    expect(invocation).toMatchObject({
      cwd: realpathSync(directory),
      env: { HOME: "[REDACTED]", CLAUDE_CONFIG_DIR: "[REDACTED]" },
    });
    expect(invocation.env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(invocation.env).not.toHaveProperty("XDG_CONFIG_HOME");
    expect(invocation.args).toEqual(expect.arrayContaining([
      "--verbose",
      "--no-session-persistence",
      "--safe-mode",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--permission-mode",
      "plan",
      "--tools",
      "",
    ]));
    expect(started).toHaveLength(2);
    expect(finished).toEqual(started);
  });

  it("returns unsupported when the Codex executable is absent", async () => {
    const adapter = new CodexAdapter({
      command: join(tmpdir(), `missing-codex-${crypto.randomUUID()}`),
      apiKey: "test-openai-key",
    });
    const result = await adapter.start(
      adapterRequest(),
      new AbortController().signal,
    );
    expect(result.status).toBe("unsupported");
  });
});
