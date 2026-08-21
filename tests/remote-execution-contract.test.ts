import { describe, expect, it } from "vitest";

import {
  remoteExecutionObservationSchema,
  type RemoteAgentAdapter,
  type RemoteExecutionRequest,
} from "../src/runner/adapter.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { CursorAdapter } from "../src/runner/cursor-adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { AGENT_PROFILES } from "../src/runner/profile.js";

const request: RemoteExecutionRequest = {
  idempotencyKey: "dispatch-1",
  prompt: "Run the fixture task",
  cwd: "/workspace",
  homeDirectory: "/home/fixture",
};

describe("remote execution contract", () => {
  it("never routes the local Cursor subscription adapter through remote execution", () => {
    const profile = AGENT_PROFILES.find(({ id }) => id === "cursor_local")!;
    const adapter = new CursorAdapter({
      configDirectory: "/private/agentos/providers/cursor/config",
      dataDirectory: "/private/agentos/providers/cursor/data",
    });

    expect(() => new AdapterRegistry([adapter]).resolveRemote(profile)).toThrow("not an approved remote profile");
    expect("submitRemote" in adapter).toBe(false);
    expect("pollRemote" in adapter).toBe(false);
    expect("cancelRemote" in adapter).toBe(false);
  });

  it("keeps the shipped remote Cursor fixture entrypoints immutable", () => {
    const adapter = new CursorFixtureAdapter([], {
      "dispatch-1": [{ remoteJobId: "job-1", cursor: 0, status: "queued" }],
    });

    expect(Object.isExtensible(adapter)).toBe(false);
    expect(() => Object.defineProperty(adapter, "submitRemote", { value: async () => ({}) }))
      .toThrow();
  });

  it("uses the exact remote statuses and rejects malformed observations", () => {
    for (const status of ["queued", "running", "waiting_for_human", "completed", "failed", "cancelled"] as const) {
      const result = status === "completed"
        ? { status: "completed" as const, output: "done", artifacts: [] }
        : status === "failed"
          ? { status: "failed" as const, output: "", error: "failed", transient: false }
          : status === "cancelled"
            ? { status: "cancelled" as const, output: "" }
            : status === "waiting_for_human"
              ? {
                  status: "needs_input" as const,
                  questions: [{ id: "scope", prompt: "Which scope?" }],
                  reason: "Scope is required",
                  suggestedAssumptions: [],
                }
              : undefined;
      expect(remoteExecutionObservationSchema.parse({
        remoteJobId: "job-1",
        cursor: 0,
        status,
        ...(result === undefined ? {} : { result }),
      }).status).toBe(status);
    }

    expect(() => remoteExecutionObservationSchema.parse({
      remoteJobId: "job-1",
      cursor: 0,
      status: "unknown",
    })).toThrow();
    expect(() => remoteExecutionObservationSchema.parse({
      remoteJobId: "job-1",
      cursor: 0,
      status: "completed",
    })).toThrow();
  });

  it("returns one remote identity for duplicate submissions and advances only by the requested cursor", async () => {
    const adapter: RemoteAgentAdapter = new CursorFixtureAdapter([], {
      "dispatch-1": [
        { remoteJobId: "job-1", cursor: 0, status: "queued" },
        { remoteJobId: "job-1", cursor: 1, status: "running" },
        {
          remoteJobId: "job-1",
          cursor: 2,
          status: "completed",
          result: { status: "completed", output: "done", artifacts: [] },
        },
      ],
    });

    const first = await adapter.submitRemote(request);
    const duplicate = await adapter.submitRemote(request);
    expect(duplicate).toEqual(first);
    expect(duplicate.remoteJobId).toBe("job-1");

    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 1 })).resolves.toMatchObject({
      cursor: 1,
      status: "running",
    });
    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 1 })).rejects.toThrow(/observation cursor/i);
    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 2 })).resolves.toMatchObject({
      cursor: 2,
      status: "completed",
    });
  });

  it("rehydrates a persisted remote identity in a fresh fixture adapter instance", async () => {
    const transcript = {
      "dispatch-1": [
        { remoteJobId: "job-1", cursor: 0, status: "queued" },
        { remoteJobId: "job-1", cursor: 1, status: "running" },
        {
          remoteJobId: "job-1",
          cursor: 2,
          status: "completed",
          result: { status: "completed", output: "done", artifacts: [] },
        },
      ],
    } as const;
    const firstAdapter = new CursorFixtureAdapter([], transcript);

    await firstAdapter.submitRemote(request);

    const restartedAdapter = new CursorFixtureAdapter([], transcript);
    await expect(restartedAdapter.pollRemote({ remoteJobId: "job-1", cursor: 999 }))
      .rejects.toThrow(/observation/i);
    await expect(restartedAdapter.pollRemote({ remoteJobId: "job-1", cursor: 2 })).resolves.toMatchObject({
      remoteJobId: "job-1",
      cursor: 2,
      status: "completed",
    });
  });

  it("rejects malformed or out-of-order fixture observations without consuming a job", async () => {
    const adapter = new CursorFixtureAdapter([], {
      "dispatch-1": [
        { remoteJobId: "job-1", cursor: 0, status: "queued" },
        { remoteJobId: "wrong-job", cursor: 1, status: "running" },
      ],
    });
    await adapter.submitRemote(request);

    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 2 })).rejects.toThrow(/observation cursor/i);
    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 1 })).rejects.toThrow(/observation/i);
    await expect(adapter.pollRemote({ remoteJobId: "job-1", cursor: 1 })).rejects.toThrow(/observation/i);
  });

  it("cancels idempotently with a matching scripted observation", async () => {
    const adapter = new CursorFixtureAdapter([], {
      "dispatch-1": [
        { remoteJobId: "job-1", cursor: 0, status: "running" },
        {
          remoteJobId: "job-1",
          cursor: 1,
          status: "cancelled",
          result: { status: "cancelled", output: "" },
        },
      ],
    });
    await adapter.submitRemote(request);

    const cancelled = await adapter.cancelRemote({ remoteJobId: "job-1", idempotencyKey: "cancel-1" });
    await expect(adapter.cancelRemote({ remoteJobId: "job-1", idempotencyKey: "cancel-1" })).resolves.toEqual(cancelled);
    expect(cancelled).toMatchObject({ cursor: 1, status: "cancelled" });
  });

  it("rehydrates cancellation after an observed cursor in a fresh fixture adapter", async () => {
    const transcript = {
      "dispatch-1": [
        { remoteJobId: "job-1", cursor: 0, status: "queued" },
        { remoteJobId: "job-1", cursor: 1, status: "running" },
        {
          remoteJobId: "job-1",
          cursor: 2,
          status: "cancelled",
          result: { status: "cancelled", output: "" },
        },
      ],
    } as const;
    const firstAdapter = new CursorFixtureAdapter([], transcript);
    await firstAdapter.submitRemote(request);
    await firstAdapter.pollRemote({ remoteJobId: "job-1", cursor: 1 });

    const restartedAdapter = new CursorFixtureAdapter([], transcript);
    await expect(restartedAdapter.cancelRemote({ remoteJobId: "job-1", idempotencyKey: "cancel-1" }))
      .resolves.toMatchObject({ cursor: 2, status: "cancelled" });
  });
});
