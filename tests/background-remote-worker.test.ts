import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type {
  AdapterAvailability,
  AgentRequest,
  AgentResult,
  RemoteAgentAdapter,
  RemoteExecutionObservation,
  RemoteExecutionRequest,
} from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { parseAgentProfile } from "../src/runner/profile.js";
import { ProfileRegistry } from "../src/runner/profile-registry.js";
import { Worker } from "../src/runner/worker.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const remoteProfile = parseAgentProfile({
  id: "remote_worker_fixture",
  version: "1.0.0",
  adapter: "cursor_fixture",
  providerFamily: "cursor",
  authMode: "fixture",
  executionLocation: "remote",
  capabilities: ["execution", "background", "remote"],
  classifications: ["internal"],
  fixtureOnly: true,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

class RemoteServiceAdapter implements RemoteAgentAdapter {
  readonly id = "cursor_fixture";
  readonly name = "cursor_fixture";
  readonly submissions: RemoteExecutionRequest[] = [];
  readonly cancellations: string[] = [];
  private cursor = 0;

  constructor(
    private readonly observations: readonly Omit<RemoteExecutionObservation, "remoteJobId" | "cursor">[],
    private readonly submitGate?: ReturnType<typeof deferred<void>>,
    private readonly failSubmit = false,
    private readonly malformedSubmit = false,
  ) {}

  async availability(): Promise<AdapterAvailability> {
    return { status: "ready" };
  }

  async start(_request: AgentRequest, _signal: AbortSignal): Promise<AgentResult> {
    throw new Error("Remote profiles must not use the local adapter start method");
  }

  async submitRemote(request: RemoteExecutionRequest): Promise<RemoteExecutionObservation> {
    this.submissions.push(request);
    await this.submitGate?.promise;
    if (this.failSubmit) throw new Error("fixture remote unavailable");
    if (this.malformedSubmit) return {} as RemoteExecutionObservation;
    return this.observation(0);
  }

  async pollRemote(request: { remoteJobId: string; cursor: number }): Promise<RemoteExecutionObservation> {
    expect(request).toEqual({ remoteJobId: "fixture-job", cursor: this.cursor + 1 });
    return this.observation(request.cursor);
  }

  async cancelRemote(request: { remoteJobId: string; idempotencyKey: string }): Promise<RemoteExecutionObservation> {
    this.cancellations.push(request.idempotencyKey);
    return {
      remoteJobId: request.remoteJobId,
      cursor: this.cursor + 1,
      status: "cancelled",
      result: { status: "cancelled", output: "" },
    };
  }

  private observation(cursor: number): RemoteExecutionObservation {
    const observation = this.observations[cursor];
    if (!observation) throw new Error(`No fixture observation at cursor ${cursor}`);
    this.cursor = cursor;
    return { remoteJobId: "fixture-job", cursor, ...observation };
  }
}

function fixture(
  observations: ConstructorParameters<typeof RemoteServiceAdapter>[0],
  submitGate?: ReturnType<typeof deferred<void>>,
  failSubmit = false,
  malformedSubmit = false,
) {
  const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-background-remote-"));
  const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
  const profiles = new ProfileRegistry([remoteProfile]);
  const repository = new AgentRepository(database, { profileRegistry: profiles });
  const adapter = new RemoteServiceAdapter(observations, submitGate, failSubmit, malformedSubmit);
  const adapterRegistry = new AdapterRegistry([adapter]);
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Run in the background",
    workflow: "general",
    mode: "direct",
    classification: "internal",
    payload: { prompt: "Run in the background" },
    requested_engine: remoteProfile.id,
  });
  repository.transition(item.id, "ready");
  cleanups.push(() => {
    database.close();
    rmSync(runtimeDirectory, { recursive: true, force: true });
  });
  const worker = () => new Worker(repository, {
    adapterRegistry,
    profileRegistry: profiles,
    runtimeDirectory,
    pollMs: 1,
  });
  return { adapter, database, item, repository, worker };
}

describe("background remote worker", () => {
  it("survives a worker restart while a remote job waits and completes once", async () => {
    const { adapter, item, repository, worker } = fixture([
      { status: "queued" },
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "remote result", artifacts: [] } },
    ]);

    await worker().tick();
    await worker().tick();
    await worker().tick();

    expect(adapter.submissions).toHaveLength(1);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(1);
  });

  it("reconciles a due remote job before claiming new local work", async () => {
    const { adapter, item, repository, worker } = fixture([
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "remote first", artifacts: [] } },
    ]);
    await worker().tick();
    const local = repository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Local work stays queued",
      workflow: "general",
      mode: "direct",
      payload: { prompt: "Local work stays queued" },
      requested_engine: "fake",
    });
    repository.transition(local.id, "ready");

    await worker().tick();

    expect(adapter.submissions).toHaveLength(1);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.getWorkItem(local.id)?.state).toBe("ready");
  });

  it("persists cancellation before a pending remote dispatch returns", async () => {
    const gate = deferred<void>();
    const { adapter, database, item, repository, worker } = fixture([
      { status: "running" },
    ], gate);
    const firstWorker = worker();
    const tick = firstWorker.tick();
    await expect.poll(() => database.prepare("SELECT status FROM remote_jobs").get()).toEqual({ status: "pending_dispatch" });

    const cancellation = firstWorker.cancel(item.id);
    await expect.poll(() => database.prepare("SELECT cancellation_requested_at FROM remote_jobs").get())
      .toMatchObject({ cancellation_requested_at: expect.any(String) });
    gate.resolve();
    await tick;
    await cancellation;

    expect(adapter.cancellations).toHaveLength(1);
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("bounds adapter errors with persisted 1/2/4-second retry state", async () => {
    const { adapter, database, item, repository, worker } = fixture([], undefined, true);
    const activeWorker = worker();

    await activeWorker.tick();
    expect(database.prepare("SELECT retry_count FROM remote_jobs").get()).toEqual({ retry_count: 1 });
    for (const expectedRetryCount of [2, 3, 3]) {
      database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
        .run(new Date(0).toISOString());
      await activeWorker.tick();
      expect(database.prepare("SELECT retry_count FROM remote_jobs").get()).toEqual({
        retry_count: expectedRetryCount,
      });
    }

    expect(adapter.submissions).toHaveLength(4);
    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
  });

  it("fails closed after persisting a malformed remote observation", async () => {
    const { adapter, database, item, repository, worker } = fixture([], undefined, false, true);

    await worker().tick();

    expect(adapter.submissions).toHaveLength(1);
    expect(database.prepare("SELECT status, retry_count FROM remote_jobs").get()).toEqual({
      status: "failed",
      retry_count: 0,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
  });

  it.each([
    ["running", [{ status: "running" }] as const],
    ["waiting_for_human", [{
      status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required",
        suggestedAssumptions: [],
      },
    }, {
      status: "cancelled",
      result: { status: "cancelled", output: "" },
    }] as const],
  ])("cancels remote work while %s", async (_point, observations) => {
    const { adapter, item, repository, worker } = fixture(observations);
    const activeWorker = worker();
    await activeWorker.tick();

    expect(await activeWorker.cancel(item.id)).toBe(true);
    expect(adapter.cancellations).toHaveLength(1);
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repository.listHumanGates(item.id).every(({ status }) => status !== "pending")).toBe(true);
    expect(repository.listReviews(item.id).every(({ status }) => status !== "pending")).toBe(true);
  });
});
