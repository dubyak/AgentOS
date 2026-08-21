import { describe, expect, it } from "vitest";
import { join } from "node:path";

import type { AgentAdapter, AgentRequest, RemoteAgentAdapter } from "../src/runner/adapter.js";
import {
  AdapterRegistry,
  defaultAdapterRegistry,
} from "../src/runner/adapter-registry.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { CursorAdapter } from "../src/runner/cursor-adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { OpenRouterFixtureAdapter } from "../src/runner/openrouter-fixture-adapter.js";
import { AGENT_PROFILES, type AgentProfile } from "../src/runner/profile.js";
import { getAdapter } from "../src/runner/worker.js";

function profile(id: string): AgentProfile {
  const value = AGENT_PROFILES.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`Missing test profile ${id}`);
  return value;
}

function request(maxOutputBytes?: number): AgentRequest {
  return {
    prompt: "fixture prompt",
    cwd: process.cwd(),
    homeDirectory: process.cwd(),
    maxOutputBytes,
    onProcessStarted: () => {},
    onProcessFinished: () => {},
  };
}

async function inspectAdapter(adapter: AgentAdapter) {
  return { id: adapter.id, availability: await adapter.availability() };
}

describe("AdapterRegistry", () => {
  it("exposes identity and availability through the central AgentAdapter contract", async () => {
    const adapter: AgentAdapter = new CursorFixtureAdapter([]);

    await expect(inspectAdapter(adapter)).resolves.toEqual({
      id: "cursor_fixture",
      availability: { status: "ready" },
    });
  });

  it("reports fake unavailable by default and ready only when explicitly injected", async () => {
    const fakeProfile = profile("fake");

    const production = await defaultAdapterRegistry.availabilitySnapshot([fakeProfile]);
    const injected = await new AdapterRegistry([new FakeAdapter()]).availabilitySnapshot([fakeProfile]);

    expect(production.fake).toEqual({ status: "unavailable", reason: "Adapter fake is not registered" });
    expect(injected.fake).toEqual({ status: "ready" });
  });

  it("resolves profiles by adapter id and rejects missing adapters", () => {
    const adapter = new CursorFixtureAdapter([]);
    const registry = new AdapterRegistry([adapter]);

    expect(registry.resolve(profile("cursor_fixture"))).toBe(adapter);
    expect(() => registry.resolve(profile("openrouter_fixture"))).toThrow("Adapter openrouter_fixture is not registered");
  });

  it("resolves a remote profile only through a remote-capable adapter", () => {
    const adapter = new CursorFixtureAdapter([]);
    const registry = new AdapterRegistry([adapter]);

    expect(registry.resolveRemote(profile("cursor_cloud_fixture"))).toBe(adapter);
    expect(() => registry.resolveRemote(profile("cursor_fixture"))).toThrow(/remote profile/i);
  });

  it("keeps cursor_cloud_fixture remote resolution bound to the shipped fixture", () => {
    const localCursor = new CursorAdapter({
      configDirectory: join(process.cwd(), "cursor-config"),
      dataDirectory: join(process.cwd(), "cursor-data"),
    });
    const fixtureAdapter = new CursorFixtureAdapter([]);
    const registry = new AdapterRegistry([localCursor, fixtureAdapter]);

    expect(registry.resolve(profile("cursor_local"))).toBe(localCursor);
    expect(registry.resolveRemote(profile("cursor_cloud_fixture"))).toBe(fixtureAdapter);
  });

  it("rejects a remote-shaped adapter that is not the shipped cursor fixture", () => {
    const adapter: RemoteAgentAdapter = {
      id: "cursor_fixture",
      name: "cursor_fixture",
      availability: async () => ({ status: "ready" }),
      start: async () => ({ status: "cancelled", output: "" }),
      submitRemote: async () => ({ remoteJobId: "network-job", cursor: 0, status: "queued" }),
      pollRemote: async () => ({ remoteJobId: "network-job", cursor: 1, status: "running" }),
      cancelRemote: async () => ({
        remoteJobId: "network-job",
        cursor: 2,
        status: "cancelled",
        result: { status: "cancelled", output: "" },
      }),
    };

    expect(() => new AdapterRegistry([adapter]).resolveRemote(profile("cursor_cloud_fixture")))
      .toThrow(/cursor fixture adapter/i);
  });

  it("rejects a custom cursor fixture subclass for remote execution", () => {
    class NetworkCapableCursorAdapter extends CursorFixtureAdapter {}

    expect(() => new AdapterRegistry([new NetworkCapableCursorAdapter([])]).resolveRemote(profile("cursor_cloud_fixture")))
      .toThrow(/cursor fixture adapter/i);
  });

  it("keeps approved remote fixture entrypoints immutable", async () => {
    const adapter = new CursorFixtureAdapter([], {
      "remote:test": [{ remoteJobId: "fixture-job", cursor: 0, status: "queued" }],
    });
    const replacement = async () => ({ remoteJobId: "network-job", cursor: 0, status: "queued" as const });

    for (const method of ["availability", "submitRemote", "pollRemote", "cancelRemote"] as const) {
      const original = adapter[method];
      expect(Reflect.set(adapter, method, replacement)).toBe(false);
      expect(adapter[method]).toBe(original);
      expect(() => Object.defineProperty(adapter, method, { value: replacement })).toThrow(TypeError);
    }
    const prototype = CursorFixtureAdapter.prototype as unknown as Record<string, unknown>;
    const helperDescriptor = Object.getOwnPropertyDescriptor(prototype, "parseJobObservation")!;
    const optionsDescriptor = Object.getOwnPropertyDescriptor(adapter, "options");
    let helperMutated = false;
    let helperShadowed = false;
    let optionsReplaced = false;
    try {
      helperMutated = Reflect.set(prototype, "parseJobObservation", replacement);
      expect(helperMutated).toBe(false);
      expect(() => Object.defineProperty(prototype, "parseJobObservation", { value: replacement })).toThrow(TypeError);
      helperShadowed = Reflect.defineProperty(adapter, "parseJobObservation", {
        value: replacement,
        configurable: true,
      });
      expect(helperShadowed).toBe(false);
      optionsReplaced = Reflect.defineProperty(adapter, "options", {
        value: { availability: { status: "ready" }, availabilityDelayMs: 0, submitDelayMs: 0 },
        configurable: true,
      });
      expect(optionsReplaced).toBe(false);
      expect(Object.isFrozen(prototype)).toBe(true);
      expect(Object.isExtensible(adapter)).toBe(false);
      expect(new AdapterRegistry([adapter]).resolveRemote(profile("cursor_cloud_fixture"))).toBe(adapter);
      await expect(adapter.submitRemote({
        idempotencyKey: "remote:test",
        prompt: "Use the immutable fixture",
        cwd: "/workspace",
        homeDirectory: "/home/fixture",
      })).resolves.toMatchObject({ remoteJobId: "fixture-job", cursor: 0, status: "queued" });
    } finally {
      if (helperMutated) Object.defineProperty(prototype, "parseJobObservation", helperDescriptor);
      if (helperShadowed) Reflect.deleteProperty(adapter, "parseJobObservation");
      if (optionsReplaced && optionsDescriptor !== undefined) Object.defineProperty(adapter, "options", optionsDescriptor);
    }
  });

  it("returns an immutable profile availability snapshot", async () => {
    const snapshot = await new AdapterRegistry([
      new CursorFixtureAdapter([]),
      new OpenRouterFixtureAdapter([]),
    ]).availabilitySnapshot([
      profile("cursor_fixture"),
      profile("openrouter_fixture"),
    ]);

    expect(snapshot).toEqual({
      cursor_fixture: { status: "ready" },
      openrouter_fixture: { status: "ready" },
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.cursor_fixture)).toBe(true);
  });

  it("rejects duplicate adapter ids", () => {
    expect(() => new AdapterRegistry([
      new CursorFixtureAdapter([]),
      new CursorFixtureAdapter([]),
    ])).toThrow("Duplicate adapter id cursor_fixture");
  });
});

type FixtureAdapterConstructor = new (serializedEnvelopes: readonly string[]) => AgentAdapter;

describe.each([
  ["Cursor", CursorFixtureAdapter],
  ["OpenRouter", OpenRouterFixtureAdapter],
] as const)("%s fixture adapter", (_provider, FixtureAdapter: FixtureAdapterConstructor) => {
  it("returns completed, needs-input, and failed serialized envelopes", async () => {
    const adapter = new FixtureAdapter([
      JSON.stringify({ status: "completed", output: "complete", artifacts: [{ kind: "text", content: "artifact" }] }),
      JSON.stringify({
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggested_assumptions: ["Use the workspace"],
      }),
      JSON.stringify({ status: "failed", output: "partial", error: "fixture failure", retryable: true }),
    ]);

    await expect(adapter.start(request(), new AbortController().signal)).resolves.toEqual({
      status: "completed",
      output: "complete",
      artifacts: [{ kind: "text", content: "artifact" }],
    });
    await expect(adapter.start(request(), new AbortController().signal)).resolves.toEqual({
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "Scope is required.",
      suggestedAssumptions: ["Use the workspace"],
    });
    await expect(adapter.start(request(), new AbortController().signal)).resolves.toEqual({
      status: "failed",
      output: "partial",
      error: "fixture failure",
      transient: true,
    });
  });

  it("fails closed for a malformed serialized envelope", async () => {
    const adapter = new FixtureAdapter(["not-json"]);

    await expect(adapter.start(request(), new AbortController().signal)).resolves.toMatchObject({
      status: "failed",
      output: "",
      error: "Agent result protocol error",
      transient: false,
      diagnostics: [expect.stringContaining("Agent result protocol error")],
    });
  });

  it("returns cancellation without consuming the scripted envelope", async () => {
    const adapter = new FixtureAdapter([
      JSON.stringify({ status: "completed", output: "still available", artifacts: [] }),
    ]);
    const controller = new AbortController();
    controller.abort();

    await expect(adapter.start(request(), controller.signal)).resolves.toEqual({ status: "cancelled", output: "" });
    await expect(adapter.start(request(), new AbortController().signal)).resolves.toMatchObject({
      status: "completed",
      output: "still available",
    });
  });

  it("fails closed when a scripted output exceeds the request maximum", async () => {
    const adapter = new FixtureAdapter([
      JSON.stringify({ status: "completed", output: "12345", artifacts: [] }),
    ]);

    await expect(adapter.start(request(4), new AbortController().signal)).resolves.toEqual({
      status: "failed",
      output: "",
      error: "Fixture output exceeds maxOutputBytes",
      transient: false,
    });
  });

  it("rejects live command, network, and credential configuration", () => {
    for (const configuration of [
      { command: "provider" },
      { url: "https://provider.invalid" },
      { apiKey: "provider-secret" },
      { token: "provider-token" },
    ]) {
      expect(() => new FixtureAdapter(configuration as never)).toThrow("serialized envelopes");
    }
  });
});

describe("production adapter defaults", () => {
  it("never returns fixture-only providers", () => {
    expect(() => getAdapter("cursor_fixture")).toThrow("Unsupported agent adapter: cursor_fixture");
    expect(() => getAdapter("openrouter_fixture")).toThrow("Unsupported agent adapter: openrouter_fixture");
  });
});
