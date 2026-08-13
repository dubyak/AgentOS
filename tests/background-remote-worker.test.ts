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
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { AGENT_PROFILES, parseAgentProfile } from "../src/runner/profile.js";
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
  extraProfiles: readonly ReturnType<typeof parseAgentProfile>[] = [],
) {
  const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-background-remote-"));
  const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
  const profiles = new ProfileRegistry([remoteProfile, ...extraProfiles]);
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
  return { adapter, adapterRegistry, database, item, profiles, repository, runtimeDirectory, worker };
}

type RemoteStep = Omit<RemoteExecutionObservation, "remoteJobId" | "cursor">;

class RestartableRemoteService {
  readonly jobs = new Map<string, { remoteJobId: string; transcript: readonly RemoteStep[] }>();
  readonly submissions: string[] = [];
  private nextJob = 0;

  constructor(private readonly transcripts: readonly (readonly RemoteStep[])[]) {}

  submit(request: RemoteExecutionRequest): RemoteExecutionObservation {
    let job = this.jobs.get(request.idempotencyKey);
    if (!job) {
      const transcript = this.transcripts[this.nextJob];
      if (!transcript) throw new Error("No restartable remote transcript");
      job = { remoteJobId: `restartable-job-${this.nextJob + 1}`, transcript };
      this.nextJob += 1;
      this.jobs.set(request.idempotencyKey, job);
      this.submissions.push(request.idempotencyKey);
    }
    return { remoteJobId: job.remoteJobId, cursor: 0, ...job.transcript[0]! };
  }

  poll(remoteJobId: string, cursor: number): RemoteExecutionObservation {
    const job = [...this.jobs.values()].find((candidate) => candidate.remoteJobId === remoteJobId);
    if (!job?.transcript[cursor]) throw new Error("No restartable remote observation");
    return { remoteJobId, cursor, ...job.transcript[cursor]! };
  }

  cancel(remoteJobId: string): RemoteExecutionObservation {
    const job = [...this.jobs.values()].find((candidate) => candidate.remoteJobId === remoteJobId);
    const cursor = job?.transcript.findIndex(({ status }) => status === "cancelled") ?? -1;
    if (!job || cursor < 0) throw new Error("No restartable remote cancellation");
    return { remoteJobId, cursor, ...job.transcript[cursor]! };
  }
}

class RestartableRemoteAdapter implements RemoteAgentAdapter {
  readonly id = "cursor_fixture";
  readonly name = "cursor_fixture";

  constructor(
    private readonly service: RestartableRemoteService,
    private readonly availabilityFailure?: Error,
    private readonly pollCursorOffset = 0,
  ) {}

  async availability(): Promise<AdapterAvailability> {
    if (this.availabilityFailure) throw this.availabilityFailure;
    return { status: "ready" };
  }

  async start(): Promise<AgentResult> {
    throw new Error("Remote profiles must not use local start");
  }

  async submitRemote(request: RemoteExecutionRequest): Promise<RemoteExecutionObservation> {
    return this.service.submit(request);
  }

  async pollRemote(request: { remoteJobId: string; cursor: number }): Promise<RemoteExecutionObservation> {
    const observation = this.service.poll(request.remoteJobId, request.cursor);
    return { ...observation, cursor: observation.cursor + this.pollCursorOffset };
  }

  async cancelRemote(request: { remoteJobId: string }): Promise<RemoteExecutionObservation> {
    return this.service.cancel(request.remoteJobId);
  }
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

  it("does not let a remote input wait starve local work", async () => {
    const localProfile = AGENT_PROFILES.find(({ id }) => id === "fake")!;
    const { adapter, item, profiles, repository, runtimeDirectory } = fixture([{
      status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required",
        suggestedAssumptions: [],
      },
    }], undefined, false, false, [localProfile]);
    const worker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([
        adapter,
        new FakeAdapter([{ status: "completed", output: "local result", artifacts: [] }]),
      ]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });
    await worker.tick();
    const local = repository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Local work",
      workflow: "general",
      mode: "direct",
      classification: "internal",
      payload: { prompt: "Local work" },
      requested_engine: "fake",
    });
    repository.transition(local.id, "ready");

    await worker.tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.getWorkItem(local.id)?.state).toBe("needs_review");
  });

  it("does not stale-reconcile an unanswered remote input wait or starve local work", async () => {
    const localProfile = AGENT_PROFILES.find(({ id }) => id === "fake")!;
    const { adapter, database, item, profiles, repository, runtimeDirectory } = fixture([{
      status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required",
        suggestedAssumptions: [],
      },
    }], undefined, false, false, [localProfile]);
    const worker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([
        adapter,
        new FakeAdapter([{ status: "completed", output: "local after old wait", artifacts: [] }]),
      ]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });
    await worker.tick();
    database.prepare(`
      UPDATE remote_jobs
      SET heartbeat_at = ?, next_attempt_at = ?, lease_expires_at = NULL
    `).run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
    const local = repository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Local work after old remote wait",
      workflow: "general",
      mode: "direct",
      classification: "internal",
      payload: { prompt: "Local work after old remote wait" },
      requested_engine: "fake",
    });
    repository.transition(local.id, "ready");

    await worker.tick();

    expect(database.prepare("SELECT status, retry_count FROM remote_jobs").get()).toEqual({
      status: "waiting_for_human",
      retry_count: 0,
    });
    expect(repository.listActiveNotifications().filter(({ kind }) => kind === "job_failed")).toEqual([]);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.getWorkItem(local.id)?.state).toBe("needs_review");
  });

  it("resumes answered remote input once after database, repository, and adapter restart", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-remote-input-restart-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const service = new RestartableRemoteService([
      [{
        status: "waiting_for_human",
        result: {
          status: "needs_input",
          questions: [{ id: "scope", prompt: "Which scope?" }],
          reason: "Scope is required",
          suggestedAssumptions: [],
        },
      }, { status: "cancelled", result: { status: "cancelled", output: "" } }],
      [{ status: "completed", result: { status: "completed", output: "answered once", artifacts: [] } }],
    ]);
    const profiles = new ProfileRegistry([remoteProfile]);
    let database = openDatabase(databasePath);
    let repository = new AgentRepository(database, { profileRegistry: profiles });
    const item = repository.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Remote input",
      workflow: "general", mode: "direct", classification: "internal",
      payload: { prompt: "Remote input" }, requested_engine: remoteProfile.id,
    });
    repository.transition(item.id, "ready");
    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    }).tick();
    const gate = repository.listHumanGates(item.id)[0]!;
    repository.respondToInputGate(gate.id, gate.requestHash, "all projects", "tester", gate.binding);
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    });
    const restarted = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    });
    await restarted.tick();
    await restarted.tick();
    await restarted.tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(service.submissions).toHaveLength(2);
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(2);
  });

  it("recovers a terminal remote result after crashing immediately after continuation claim", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-remote-claim-crash-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const service = new RestartableRemoteService([[
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "recovered terminal", artifacts: [] } },
    ]]);
    const profiles = new ProfileRegistry([remoteProfile]);
    let database = openDatabase(databasePath);
    let repository = new AgentRepository(database, { profileRegistry: profiles });
    const item = repository.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Crash boundary",
      workflow: "general", mode: "direct", classification: "internal",
      payload: { prompt: "Crash boundary" }, requested_engine: remoteProfile.id,
    });
    repository.transition(item.id, "ready");
    const first = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1, leaseMs: 60_000,
    });
    await first.tick();
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
      .run(new Date(0).toISOString());
    const finishInvocation = repository.finishAgentInvocation.bind(repository);
    repository.finishAgentInvocation = () => { throw new Error("injected crash after remote continuation claim"); };
    const crashingWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1, leaseMs: 60_000,
    });
    await expect(crashingWorker.tick()).rejects.toThrow(/injected crash/);
    repository.finishAgentInvocation = finishInvocation;
    database.prepare("UPDATE runs SET lease_expires_at = ?").run(new Date(0).toISOString());
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    });
    const restarted = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1, leaseMs: 60_000,
    });

    await expect(restarted.tick()).resolves.toBe(true);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(1);
  });

  it.each([
    ["duplicate", -1],
    ["reordered", 1],
  ] as const)("records a %s worker observation before failing closed", async (_label, cursorOffset) => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-remote-invalid-order-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const service = new RestartableRemoteService([[
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "invalid order", artifacts: [] } },
    ]]);
    const profiles = new ProfileRegistry([remoteProfile]);
    const database = openDatabase(databasePath);
    const repository = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    });
    const item = repository.ingest({
      source: "test", source_event_id: crypto.randomUUID(), title: "Invalid order",
      workflow: "general", mode: "direct", classification: "internal",
      payload: { prompt: "Invalid order" }, requested_engine: remoteProfile.id,
    });
    repository.transition(item.id, "ready");
    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    }).tick();
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
      .run(new Date(0).toISOString());

    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new RestartableRemoteAdapter(service, undefined, cursorOffset)]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    }).tick();

    expect(database.prepare("SELECT status, observation_cursor FROM remote_jobs").get()).toEqual({
      status: "failed",
      observation_cursor: 1,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
  });

  it.each(["missing", "wrong_shape", "throwing_availability"] as const)(
    "persists bounded retries when the remote adapter is %s",
    async (failure) => {
      const { database, item, profiles, repository, runtimeDirectory, worker } = fixture([{ status: "running" }]);
      await worker().tick();
      const wrongShape = {
        id: "cursor_fixture" as const,
        name: "cursor_fixture" as const,
        availability: async () => ({ status: "ready" as const }),
        start: async () => ({ status: "failed" as const, output: "", error: "wrong shape", transient: false }),
      };
      const service = new RestartableRemoteService([]);
      const adapters = failure === "missing"
        ? []
        : failure === "wrong_shape"
          ? [wrongShape]
          : [new RestartableRemoteAdapter(service, new Error("availability exploded"))];
      const failingWorker = new Worker(repository, {
        adapterRegistry: new AdapterRegistry(adapters),
        profileRegistry: profiles,
        runtimeDirectory,
        pollMs: 1,
      });

      for (const retryCount of [1, 2, 3, 3]) {
        database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
          .run(new Date(0).toISOString());
        await expect(failingWorker.tick()).resolves.toBe(true);
        expect(database.prepare("SELECT retry_count, lease_expires_at FROM remote_jobs").get()).toEqual({
          retry_count: retryCount,
          lease_expires_at: null,
        });
      }
      expect(repository.getWorkItem(item.id)?.state).toBe("failed");
    },
  );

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
