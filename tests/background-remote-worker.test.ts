import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type {
  RemoteExecutionObservation,
} from "../src/runner/adapter.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { AGENT_PROFILES, type AgentProfile } from "../src/runner/profile.js";
import { ProfileRegistry } from "../src/runner/profile-registry.js";
import { Worker } from "../src/runner/worker.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const remoteProfile = AGENT_PROFILES.find(({ id }) => id === "cursor_cloud_fixture")!;

type RemoteStep = Omit<RemoteExecutionObservation, "remoteJobId" | "cursor">;

function createPendingRemoteJob(
  repository: AgentRepository,
  profiles: ProfileRegistry,
  runtimeDirectory: string,
  title = "Run in the background",
) {
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title,
    workflow: "general",
    mode: "direct",
    classification: "internal",
    payload: { prompt: title },
    requested_engine: remoteProfile.id,
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: remoteProfile.id })!;
  mkdirSync(join(runtimeDirectory, "runs", claim.run.id, "home"), { recursive: true, mode: 0o700 });
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  const resolvedProfile = profiles.resolve({
    role: "executor",
    requiredCapabilities: ["execution", "background"],
    classification: "internal",
    requestedEngine: remoteProfile.id,
  }, { [remoteProfile.id]: { status: "ready" } });
  const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
    workItemId: item.id,
    stageKey: "execute",
    role: "executor",
    resolvedProfile,
  });
  const job = repository.createOrGetRemoteJob({
    invocationId: invocation.id,
    idempotencyKey: `remote:${invocation.id}`,
    request: {
      idempotencyKey: `remote:${invocation.id}`,
      prompt: title,
      cwd: "/workspace",
      homeDirectory: "/home/fixture",
    },
  });
  repository.pauseRunForRemoteJob(job.id, claim.run.id, claim.run.attemptToken);
  return { claim, invocation, item, job };
}

function remoteTranscript(remoteJobId: string, observations: readonly RemoteStep[]) {
  return observations.map((observation, cursor) => ({ remoteJobId, cursor, ...observation }));
}

function fixture(
  observations: readonly RemoteStep[],
  submitDelayMs = 0,
  failSubmit = false,
  malformedSubmit = false,
  extraProfiles: readonly AgentProfile[] = [],
  availabilityDelayMs = 0,
) {
  const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-background-remote-"));
  const database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
  const profiles = new ProfileRegistry([remoteProfile, ...extraProfiles]);
  const repository = new AgentRepository(database, { profileRegistry: profiles });
  const { claim, invocation, item, job } = createPendingRemoteJob(repository, profiles, runtimeDirectory);
  const transcript = malformedSubmit
    ? [{}]
    : remoteTranscript("fixture-job", observations);
  const adapter = new CursorFixtureAdapter(
    [],
    failSubmit || transcript.length === 0 ? {} : { [job.idempotencyKey]: transcript },
    { availabilityDelayMs, submitDelayMs },
  );
  const adapterRegistry = new AdapterRegistry([adapter]);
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
  return { adapter, adapterRegistry, claim, database, invocation, item, job, profiles, repository, runtimeDirectory, worker };
}

describe("background remote worker", () => {
  it("cancels a persisted pending dispatch after restart without submitting it", async () => {
    const { item, job, repository, worker } = fixture([
      { status: "running" },
      { status: "cancelled", result: { status: "cancelled", output: "" } },
    ]);
    repository.requestRemoteCancellation(job.id);

    await worker().tick();

    expect(repository.listRemoteJobs(item.id)[0]).toMatchObject({
      providerJobId: `local-cancel:${job.id}`,
      status: "cancelled",
      dispatchedAt: undefined,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("survives a worker restart while a remote job waits and completes once", async () => {
    const { database, item, repository, worker } = fixture([
      { status: "queued" },
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "remote result", artifacts: [] } },
    ]);

    await worker().tick();
    await worker().tick();
    await worker().tick();

    expect(database.prepare("SELECT COUNT(*) AS count FROM remote_job_observations").get()).toEqual({ count: 3 });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(1);
  });

  it("reconciles a due remote job before claiming new local work", async () => {
    const { item, repository, worker } = fixture([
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

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.getWorkItem(local.id)?.state).toBe("ready");
  });

  it("polls a stale running job before applying retry exhaustion", async () => {
    const { database, item, repository, worker } = fixture([
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "polled after stale heartbeat", artifacts: [] } },
    ]);
    const activeWorker = worker();
    await activeWorker.tick();
    database.prepare(`
      UPDATE remote_jobs
      SET heartbeat_at = ?, next_attempt_at = ?, lease_expires_at = NULL
    `).run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");

    await activeWorker.tick();

    expect(database.prepare(`
      SELECT provider_job_id, observation_cursor FROM remote_job_observations
      WHERE observation_cursor = 1
    `).get()).toEqual({ provider_job_id: "fixture-job", observation_cursor: 1 });
    expect(repository.listRemoteJobs(item.id)[0]).toMatchObject({ status: "completed", retryCount: 0 });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
  });

  it("persists cancellation before a pending remote dispatch returns", async () => {
    const { database, item, repository, worker } = fixture([
      { status: "running" },
      { status: "cancelled", result: { status: "cancelled", output: "" } },
    ], 25);
    const firstWorker = worker();
    const tick = firstWorker.tick();
    await expect.poll(() => database.prepare("SELECT dispatched_at FROM remote_jobs").get())
      .toMatchObject({ dispatched_at: expect.any(String) });

    const cancellation = firstWorker.cancel(item.id);
    await expect.poll(() => database.prepare("SELECT cancellation_requested_at FROM remote_jobs").get())
      .toMatchObject({ cancellation_requested_at: expect.any(String) });
    await tick;
    await expect(cancellation).resolves.toBe(true);

    expect(database.prepare("SELECT status, observation_cursor FROM remote_jobs").get()).toEqual({
      status: "cancelled",
      observation_cursor: 1,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("does not submit when cancellation arrives during remote availability", async () => {
    const { item, job, repository, worker } = fixture(
      [{ status: "running" }],
      0,
      false,
      false,
      [],
      25,
    );
    const activeWorker = worker();
    const tick = activeWorker.tick();
    const cancellation = activeWorker.cancel(item.id);
    await tick;
    await expect(cancellation).resolves.toBe(true);

    const cancelledJob = repository.listRemoteJobs(item.id)[0]!;
    expect(cancelledJob).toMatchObject({
      providerJobId: `local-cancel:${job.id}`,
      status: "cancelled",
      cancellationRequestedAt: expect.any(String),
      dispatchedAt: undefined,
      terminalAt: expect.any(String),
    });
    expect(Date.parse(cancelledJob.terminalAt!))
      .toBeGreaterThanOrEqual(Date.parse(cancelledJob.cancellationRequestedAt!));
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("bounds adapter errors with persisted 1/2/4-second retry state", async () => {
    const { database, item, repository, worker } = fixture([], 0, true);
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

    expect(database.prepare("SELECT COUNT(*) AS count FROM remote_job_observations").get()).toEqual({ count: 0 });
    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
  });

  it("fails closed after persisting a malformed remote observation", async () => {
    const { database, item, repository, worker } = fixture([], 0, false, true);

    await worker().tick();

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
    }], 0, false, false, [localProfile]);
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
    }], 0, false, false, [localProfile]);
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

  it("fences an input continuation behind the terminal old provider job", async () => {
    const { item, repository, worker } = fixture([{
      status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required",
        suggestedAssumptions: [],
      },
    }]);
    await worker().tick();
    const gate = repository.listHumanGates(item.id)[0]!;
    repository.respondToInputGate(gate.id, gate.requestHash, "all projects", "tester", gate.binding);
    const oldJob = repository.claimDueRemoteJob(new Date(), 60_000)!;

    expect(repository.claimInputContinuation({ leaseMs: 60_000 })).toBeUndefined();

    repository.recordRemoteObservation(oldJob.id, {
      remoteJobId: oldJob.providerJobId!,
      cursor: oldJob.observationCursor! + 1,
      status: "cancelled",
      result: { status: "cancelled", output: "" },
    });
    expect(repository.claimInputContinuation({ leaseMs: 60_000 })).toBeDefined();
    expect(repository.claimInputContinuation({ leaseMs: 60_000 })).toBeUndefined();
  });

  it("resumes answered remote input once after database, repository, and adapter restart", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-remote-input-restart-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const oldSteps = [{
        status: "waiting_for_human",
        result: {
          status: "needs_input",
          questions: [{ id: "scope", prompt: "Which scope?" }],
          reason: "Scope is required",
          suggestedAssumptions: [],
        },
      }, { status: "cancelled", result: { status: "cancelled", output: "" } }] as const;
    const profiles = new ProfileRegistry([remoteProfile]);
    let database = openDatabase(databasePath);
    let repository = new AgentRepository(database, { profileRegistry: profiles });
    const { item, job: oldJob } = createPendingRemoteJob(repository, profiles, runtimeDirectory, "Remote input");
    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [oldJob.idempotencyKey]: remoteTranscript("restartable-job-1", oldSteps),
      })]),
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
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [oldJob.idempotencyKey]: remoteTranscript("restartable-job-1", oldSteps),
      })]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    });
    await restarted.tick();
    await restarted.tick();
    const continuationJob = repository.listRemoteJobs(item.id).find(({ id }) => id !== oldJob.id)!;
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL WHERE id = ?")
      .run(new Date(0).toISOString(), continuationJob.id);
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [continuationJob.idempotencyKey]: remoteTranscript("restartable-job-2", [{
          status: "completed",
          result: { status: "completed", output: "answered once", artifacts: [] },
        }]),
      })]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    }).tick();

    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(2);
    expect(repository.listRemoteJobs(item.id).map(({ status }) => status)).toEqual(["cancelled", "completed"]);
  });

  it("recovers a terminal remote result after crashing immediately after continuation claim", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-remote-claim-crash-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const steps = [
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "recovered terminal", artifacts: [] } },
    ] as const;
    const profiles = new ProfileRegistry([remoteProfile]);
    let database = openDatabase(databasePath);
    let repository = new AgentRepository(database, { profileRegistry: profiles });
    const { item, job } = createPendingRemoteJob(repository, profiles, runtimeDirectory, "Crash boundary");
    const first = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [job.idempotencyKey]: remoteTranscript("restartable-job-1", steps),
      })]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1, leaseMs: 60_000,
    });
    await first.tick();
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
      .run(new Date(0).toISOString());
    const finishInvocation = repository.finishAgentInvocation.bind(repository);
    repository.finishAgentInvocation = () => { throw new Error("injected crash after remote continuation claim"); };
    const crashingWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [job.idempotencyKey]: remoteTranscript("restartable-job-1", steps),
      })]),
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
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([])]),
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
    const { database, item, job, profiles, repository, runtimeDirectory, worker } = fixture([
      { status: "running" },
      { status: "completed", result: { status: "completed", output: "invalid order", artifacts: [] } },
    ]);
    await worker().tick();
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
      .run(new Date(0).toISOString());
    const invalidTranscript = [
      { remoteJobId: "fixture-job", cursor: 0, status: "running" },
      {
        remoteJobId: "fixture-job",
        cursor: 1 + cursorOffset,
        status: "completed",
        result: { status: "completed", output: "invalid order", artifacts: [] },
      },
    ];

    await new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], {
        [job.idempotencyKey]: invalidTranscript,
      })]),
      profileRegistry: profiles, runtimeDirectory, pollMs: 1,
    }).tick();

    expect(database.prepare("SELECT status, observation_cursor FROM remote_jobs").get()).toEqual({
      status: "failed",
      observation_cursor: 1,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("failed");
  });

  it.each(["missing", "wrong_shape", "unavailable"] as const)(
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
      const adapters = failure === "missing"
        ? []
        : failure === "wrong_shape"
          ? [wrongShape]
          : [new CursorFixtureAdapter([], {}, {
              availability: { status: "unavailable", reason: "availability unavailable" },
            })];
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
    ["running", [
      { status: "running" },
      { status: "cancelled", result: { status: "cancelled", output: "" } },
    ] as const],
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
    const { item, repository, worker } = fixture(observations);
    const activeWorker = worker();
    await activeWorker.tick();

    expect(await activeWorker.cancel(item.id)).toBe(true);
    expect(repository.listRemoteJobs(item.id)[0]).toMatchObject({ status: "cancelled", observationCursor: 1 });
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repository.listHumanGates(item.id).every(({ status }) => status !== "pending")).toBe(true);
    expect(repository.listReviews(item.id).every(({ status }) => status !== "pending")).toBe(true);
  });

  it("cancels a remote output review with its repository-owned binding", async () => {
    const { item, repository, worker } = fixture([
      { status: "completed", result: { status: "completed", output: "review me", artifacts: [] } },
    ]);
    const activeWorker = worker();
    await activeWorker.tick();

    await expect(activeWorker.cancel(item.id)).resolves.toBe(true);

    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(repository.listReviews(item.id).every(({ status }) => status !== "pending")).toBe(true);
  });
});
