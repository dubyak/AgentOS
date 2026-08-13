import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createRemoteFixture(sensitiveValues: readonly string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-remote-job-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database, { sensitiveValues });
  const item = repository.ingest({
    source: "test",
    source_event_id: `remote-${crypto.randomUUID()}`,
    title: "Run remotely",
    workflow: "general",
    mode: "direct",
    payload: { instructions: "Run remotely" },
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "cursor_cloud_fixture" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
  const resolvedProfile = defaultProfileRegistry.resolve({
    role: "executor",
    requiredCapabilities: ["execution", "background"],
    classification: "internal",
    requestedEngine: "cursor_cloud_fixture",
  }, { cursor_cloud_fixture: { status: "ready" } });
  const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
    workItemId: item.id,
    stageKey: "execute",
    role: "executor",
    resolvedProfile,
  });
  return { database, repository, item, claim, invocation };
}

describe("remote job repository", () => {
  it("creates one redacted remote job for duplicate dispatch keys", () => {
    const { database, repository, invocation } = createRemoteFixture(["secret-value"]);
    const input = {
      invocationId: invocation.id,
      idempotencyKey: "dispatch-1",
      request: {
        idempotencyKey: "dispatch-1",
        prompt: "Use secret-value",
        cwd: "/workspace/secret-value",
        homeDirectory: "/home/fixture",
      },
    };
    const first = repository.createOrGetRemoteJob(input, new Date("2026-08-13T12:00:00.000Z"));
    const second = repository.createOrGetRemoteJob(input, new Date("2026-08-13T12:00:01.000Z"));
    expect(second.id).toBe(first.id);
    expect(second.request).toMatchObject({ prompt: "Use [REDACTED]" });
    expect(JSON.stringify(database.prepare("SELECT * FROM remote_jobs").all())).not.toContain("secret-value");
  });

  it("persists monotonic observations and rejects replayed or illegal transitions", () => {
    const { repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-2",
      request: { idempotencyKey: "dispatch-2", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    const queued = repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-job-2", cursor: 0, status: "queued",
    }, { now: new Date("2026-08-13T12:00:00.000Z"), nextAttemptAt: "2026-08-13T12:00:01.000Z" });
    expect(queued).toMatchObject({ providerJobId: "provider-job-2", observationCursor: 0, status: "queued" });

    const running = repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-job-2", cursor: 1, status: "running",
    }, { now: new Date("2026-08-13T12:00:01.000Z"), nextAttemptAt: "2026-08-13T12:00:02.000Z" });
    expect(running.status).toBe("running");
    expect(() => repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-job-2", cursor: 1, status: "running",
    })).toThrow(/cursor|observation/i);
    expect(() => repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-job-2", cursor: 2, status: "queued",
    })).toThrow(/transition|observation/i);
  });

  it("claims due work, records heartbeat and cancellation, and reconciles stale jobs with bounded backoff", () => {
    const { repository, invocation } = createRemoteFixture();
    const created = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-3",
      request: { idempotencyKey: "dispatch-3", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    }, new Date("2026-08-13T12:00:00.000Z"));

    expect(repository.claimDueRemoteJob(new Date("2026-08-13T12:00:00.000Z"), 5_000)?.id).toBe(created.id);
    expect(repository.claimDueRemoteJob(new Date("2026-08-13T12:00:01.000Z"), 5_000)).toBeUndefined();
    repository.markRemoteDispatch(created.id, {
      remoteJobId: "provider-job-3", cursor: 0, status: "running",
    }, { now: new Date("2026-08-13T12:00:05.000Z"), nextAttemptAt: "2026-08-13T12:00:06.000Z" });
    const heartbeat = repository.markRemoteHeartbeat(created.id, {
      now: new Date("2026-08-13T12:00:06.000Z"), nextAttemptAt: "2026-08-13T12:01:06.000Z",
    });
    expect(heartbeat.heartbeatAt).toBe("2026-08-13T12:00:06.000Z");
    expect(repository.requestRemoteCancellation(created.id, new Date("2026-08-13T12:00:07.000Z")).cancellationRequestedAt)
      .toBe("2026-08-13T12:00:07.000Z");

    const reconciled = repository.reconcileRemoteJobs(new Date("2026-08-13T12:01:07.000Z"));
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({ retryCount: 1, nextAttemptAt: "2026-08-13T12:01:08.000Z" });
  });

  it("settles a terminal job once and enqueues one redacted completion notification", () => {
    const { database, repository, invocation } = createRemoteFixture(["secret-value"]);
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-4",
      request: { idempotencyKey: "dispatch-4", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-job-4", cursor: 0, status: "running",
    });
    const completed = repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-job-4",
      cursor: 1,
      status: "completed",
      result: { status: "completed", output: "secret-value", artifacts: [] },
    });
    expect(completed).toMatchObject({ status: "completed", result: { output: "[REDACTED]" } });
    expect(repository.listActiveNotifications()).toHaveLength(1);
    expect(repository.listActiveNotifications()[0]).toMatchObject({ kind: "job_completed", remoteJobId: job.id });
    expect(JSON.stringify(database.prepare("SELECT * FROM remote_job_observations").all())).not.toContain("secret-value");
    expect(() => repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-job-4",
      cursor: 2,
      status: "completed",
      result: { status: "completed", output: "again", artifacts: [] },
    })).toThrow(/terminal|transition|observation/i);
    expect(repository.listActiveNotifications()).toHaveLength(1);
  });

  it("uses 1s, 2s, and 4s backoff before failing a stale job and notifying once", () => {
    const { repository, invocation } = createRemoteFixture(["secret-value"]);
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-5",
      request: { idempotencyKey: "dispatch-5", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-job-5", cursor: 0, status: "running",
    }, { now: new Date("2026-08-13T12:00:00.000Z") });

    repository.reconcileRemoteJobs(new Date("2026-08-13T12:01:01.000Z"));
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:01:01.000Z") });
    repository.reconcileRemoteJobs(new Date("2026-08-13T12:02:02.000Z"));
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:02:02.000Z") });
    const third = repository.reconcileRemoteJobs(new Date("2026-08-13T12:03:03.000Z"));
    expect(third[0]).toMatchObject({
      status: "running",
      retryCount: 3,
      nextAttemptAt: "2026-08-13T12:03:07.000Z",
    });
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:03:03.000Z") });
    const exhausted = repository.reconcileRemoteJobs(new Date("2026-08-13T12:04:04.000Z"));

    expect(exhausted[0]).toMatchObject({
      status: "failed",
      retryCount: 3,
      failureReason: "Remote heartbeat retry limit exhausted",
    });
    expect(exhausted[0]?.terminalAt).toBe("2026-08-13T12:04:04.000Z");
    expect(repository.listActiveNotifications()).toEqual([
      expect.objectContaining({ kind: "job_failed", remoteJobId: job.id }),
    ]);
    expect(repository.reconcileRemoteJobs(new Date("2026-08-13T12:05:05.000Z"))).toEqual([]);
    expect(repository.listActiveNotifications()).toHaveLength(1);
  });
});
