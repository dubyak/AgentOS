import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { migrate } from "../src/db/migrations.js";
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

  it("claims due work, records heartbeat and cancellation, and schedules stale jobs for polling", () => {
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
    expect(reconciled[0]).toMatchObject({ retryCount: 0, nextAttemptAt: "2026-08-13T12:01:07.000Z" });
  });

  it("preserves claim leases, reconciles only due work, and retries expired initial dispatches at 1s, 2s, and 4s", () => {
    const { repository, invocation } = createRemoteFixture();
    const input = {
      invocationId: invocation.id,
      idempotencyKey: "dispatch-lease",
      request: { idempotencyKey: "dispatch-lease", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    };
    const job = repository.createOrGetRemoteJob(input, new Date("2026-08-13T12:00:00.000Z"));
    const firstClaim = repository.claimDueRemoteJob(new Date("2026-08-13T12:00:00.000Z"), 10_000)!;
    expect(firstClaim).toMatchObject({
      nextAttemptAt: "2026-08-13T12:00:00.000Z",
      leaseExpiresAt: "2026-08-13T12:00:10.000Z",
    });
    expect(repository.reconcileRemoteJobs(new Date("2026-08-13T12:00:09.000Z"))).toEqual([]);

    const firstRetry = repository.reconcileRemoteJobs(new Date("2026-08-13T12:00:11.000Z"));
    expect(firstRetry[0]).toMatchObject({ retryCount: 1, nextAttemptAt: "2026-08-13T12:00:12.000Z", leaseExpiresAt: undefined });
    expect(repository.claimDueRemoteJob(new Date("2026-08-13T12:00:11.000Z"))).toBeUndefined();
    expect(repository.claimDueRemoteJob(new Date("2026-08-13T12:00:12.000Z"), 10_000)?.id).toBe(job.id);
    const secondRetry = repository.reconcileRemoteJobs(new Date("2026-08-13T12:00:23.000Z"));
    expect(secondRetry[0]).toMatchObject({ retryCount: 2, nextAttemptAt: "2026-08-13T12:00:25.000Z" });
    repository.claimDueRemoteJob(new Date("2026-08-13T12:00:25.000Z"), 10_000);
    const thirdRetry = repository.reconcileRemoteJobs(new Date("2026-08-13T12:00:36.000Z"));
    expect(thirdRetry[0]).toMatchObject({ retryCount: 3, nextAttemptAt: "2026-08-13T12:00:40.000Z" });
    repository.claimDueRemoteJob(new Date("2026-08-13T12:00:40.000Z"), 10_000);
    expect(repository.reconcileRemoteJobs(new Date("2026-08-13T12:00:51.000Z"))[0]).toMatchObject({
      status: "failed",
      retryCount: 3,
      failureReason: "Remote dispatch retry limit exhausted",
    });
  });

  it("does not reconcile stale remote work before its next attempt is due", () => {
    const { repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-not-due",
      request: { idempotencyKey: "dispatch-not-due", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-not-due", cursor: 0, status: "running",
    }, { now: new Date("2026-08-13T12:00:00.000Z"), nextAttemptAt: "2026-08-13T12:10:00.000Z" });

    expect(repository.reconcileRemoteJobs(new Date("2026-08-13T12:02:00.000Z"))).toEqual([]);
    expect(repository.reconcileRemoteJobs(new Date("2026-08-13T12:10:00.000Z"))[0]).toMatchObject({
      retryCount: 0,
      nextAttemptAt: "2026-08-13T12:10:00.000Z",
    });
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

  it("hash-binds terminal results and cross-checks them against their terminal observation", () => {
    const { database, repository, invocation } = createRemoteFixture();
    const input = {
      invocationId: invocation.id,
      idempotencyKey: "dispatch-result-hash",
      request: { idempotencyKey: "dispatch-result-hash", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    };
    const job = repository.createOrGetRemoteJob(input);
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-result-hash", cursor: 0, status: "running",
    });
    repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-result-hash",
      cursor: 1,
      status: "completed",
      result: { status: "completed", output: "bound", artifacts: [] },
    });
    const row = database.prepare("SELECT result_json, result_hash FROM remote_jobs WHERE id = ?").get(job.id)!;
    expect(row.result_hash).toBe(`sha256:${createHash("sha256").update(String(row.result_json)).digest("hex")}`);
    expect(() => database.prepare("UPDATE remote_jobs SET result_json = ? WHERE id = ?").run(
      JSON.stringify({ status: "completed", output: "tampered", artifacts: [] }),
      job.id,
    )).toThrow(/immutable/i);

    const tamperedObservation = {
      remoteJobId: "provider-result-hash",
      cursor: 1,
      status: "completed",
      result: { status: "completed", output: "different", artifacts: [] },
    };
    const tamperedJson = JSON.stringify(tamperedObservation);
    database.prepare(`
      UPDATE remote_job_observations SET observation_json = ?, observation_hash = ?
      WHERE remote_job_id = ? AND observation_cursor = 1
    `).run(
      tamperedJson,
      `sha256:${createHash("sha256").update(tamperedJson).digest("hex")}`,
      job.id,
    );
    expect(() => repository.createOrGetRemoteJob(input)).toThrow(/terminal observation|result/i);
  });

  it("cannot clear a terminal sentinel to mutate terminal state or provenance", () => {
    const { database, repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-terminal-immutable",
      request: { idempotencyKey: "dispatch-terminal-immutable", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-terminal-immutable", cursor: 0, status: "running",
    });
    repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-terminal-immutable",
      cursor: 1,
      status: "completed",
      result: { status: "completed", output: "original", artifacts: [] },
    }, { now: new Date("2026-08-13T12:00:00.000Z") });
    const before = database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(job.id);
    const alteredResult = JSON.stringify({ status: "completed", output: "altered", artifacts: [] });
    const alteredHash = `sha256:${createHash("sha256").update(alteredResult).digest("hex")}`;

    expect(() => {
      database.exec("BEGIN IMMEDIATE");
      try {
        database.prepare("UPDATE remote_jobs SET terminal_at = NULL WHERE id = ?").run(job.id);
        database.prepare("UPDATE remote_jobs SET result_json = ?, result_hash = ? WHERE id = ?")
          .run(alteredResult, alteredHash, job.id);
        database.prepare("UPDATE remote_jobs SET terminal_at = ? WHERE id = ?")
          .run("2026-08-13T12:05:00.000Z", job.id);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    }).toThrow(/immutable/i);
    expect(database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(job.id)).toEqual(before);

    for (const [column, value] of [
      ["status", "failed"],
      ["provider_job_id", "other-provider"],
      ["observation_cursor", 99],
      ["result_hash", `sha256:${"0".repeat(64)}`],
    ] as const) {
      expect(() => database.prepare(`UPDATE remote_jobs SET ${column} = ? WHERE id = ?`).run(value, job.id))
        .toThrow(/immutable/i);
    }
    expect(database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(job.id)).toEqual(before);
  });

  it("keeps duplicate cancellation requests as exact no-ops", () => {
    const { database, repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-cancel-noop",
      request: { idempotencyKey: "dispatch-cancel-noop", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    const first = repository.requestRemoteCancellation(job.id, new Date("2026-08-13T12:00:00.000Z"));
    const persistedFirst = database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(job.id);
    const duplicate = repository.requestRemoteCancellation(job.id, new Date("2026-08-13T12:05:00.000Z"));
    const persistedDuplicate = database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(job.id);

    expect(duplicate).toEqual(first);
    expect(persistedDuplicate).toEqual(persistedFirst);
  });

  it("accepts monotonic queued observations that do not change status", () => {
    const { repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-queued-twice",
      request: { idempotencyKey: "dispatch-queued-twice", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-queued-twice", cursor: 0, status: "queued",
    });

    expect(repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-queued-twice", cursor: 1, status: "queued",
    })).toMatchObject({ status: "queued", observationCursor: 1 });
  });

  it("upgrades populated migration-12 remote results and notifications without data loss", () => {
    const { database, repository, invocation, item } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-v12-upgrade",
      request: { idempotencyKey: "dispatch-v12-upgrade", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-v12-upgrade", cursor: 0, status: "running",
    });
    repository.recordRemoteObservation(job.id, {
      remoteJobId: "provider-v12-upgrade",
      cursor: 1,
      status: "completed",
      result: { status: "completed", output: "preserved", artifacts: [] },
    });
    const notification = repository.enqueueNotification({
      kind: "approval_requested",
      workItemId: item.id,
      runId: job.runId,
      dedupeKey: "v12-notification",
      payload: { preserved: true },
    });

    database.exec("PRAGMA foreign_keys=OFF");
    database.exec(`
      DROP TRIGGER remote_jobs_terminal_result_immutable;
      DROP TRIGGER remote_jobs_terminal_result_pair;
      ALTER TABLE remote_jobs DROP COLUMN result_hash;
      ALTER TABLE remote_jobs DROP COLUMN lease_expires_at;
      DROP INDEX notification_outbox_claim_token;
      ALTER TABLE notification_outbox DROP COLUMN claim_token;
      DROP INDEX notification_outbox_due;
      ALTER TABLE notification_outbox RENAME TO notification_outbox_v13;
      CREATE TABLE notification_outbox (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        remote_job_id TEXT REFERENCES remote_jobs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        lease_expires_at TEXT,
        last_error TEXT,
        settled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO notification_outbox SELECT * FROM notification_outbox_v13;
      DROP TABLE notification_outbox_v13;
      CREATE INDEX notification_outbox_due ON notification_outbox(next_attempt_at, created_at, id);
      DELETE FROM schema_migrations WHERE version IN (13, 14, 15);
    `);
    database.exec("PRAGMA foreign_keys=ON");

    migrate(database);

    const upgraded = database.prepare("SELECT result_json, result_hash FROM remote_jobs WHERE id = ?").get(job.id)!;
    expect(upgraded.result_hash).toBe(`sha256:${createHash("sha256").update(String(upgraded.result_json)).digest("hex")}`);
    expect(database.prepare("SELECT id FROM notification_outbox WHERE id = ?").get(notification.id)).toEqual({ id: notification.id });
    expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 13").get()).toEqual({ version: 13 });
    expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 14").get()).toEqual({ version: 14 });
    expect(database.prepare("SELECT version FROM schema_migrations WHERE version = 15").get()).toEqual({ version: 15 });
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps repeatedly stale observed jobs pollable without consuming retry budget", () => {
    const { repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-5",
      request: { idempotencyKey: "dispatch-5", prompt: "Run", cwd: "/workspace", homeDirectory: "/home/fixture" },
    });
    repository.markRemoteDispatch(job.id, {
      remoteJobId: "provider-job-5", cursor: 0, status: "running",
    }, { now: new Date("2026-08-13T12:00:00.000Z") });

    const first = repository.reconcileRemoteJobs(new Date("2026-08-13T12:01:01.000Z"));
    expect(first[0]).toMatchObject({ status: "running", retryCount: 0, nextAttemptAt: "2026-08-13T12:01:01.000Z" });
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:01:01.000Z") });
    const second = repository.reconcileRemoteJobs(new Date("2026-08-13T12:02:02.000Z"));
    expect(second[0]).toMatchObject({ status: "running", retryCount: 0, nextAttemptAt: "2026-08-13T12:02:02.000Z" });
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:02:02.000Z") });
    const third = repository.reconcileRemoteJobs(new Date("2026-08-13T12:03:03.000Z"));
    expect(third[0]).toMatchObject({
      status: "running",
      retryCount: 0,
      nextAttemptAt: "2026-08-13T12:03:03.000Z",
    });
    repository.markRemoteHeartbeat(job.id, { now: new Date("2026-08-13T12:03:03.000Z") });
    const fourth = repository.reconcileRemoteJobs(new Date("2026-08-13T12:04:04.000Z"));
    expect(fourth[0]).toMatchObject({
      status: "running",
      retryCount: 0,
      nextAttemptAt: "2026-08-13T12:04:04.000Z",
    });
    expect(fourth[0]?.terminalAt).toBeUndefined();
    expect(repository.listActiveNotifications()).toEqual([]);
  });

  it("makes retry-exhausted failure provenance immutable before worker settlement", () => {
    const { database, repository, invocation } = createRemoteFixture();
    const job = repository.createOrGetRemoteJob({
      invocationId: invocation.id,
      idempotencyKey: "dispatch-immutable-retry-failure",
      request: {
        idempotencyKey: "dispatch-immutable-retry-failure",
        prompt: "Run",
        cwd: "/workspace",
        homeDirectory: "/home/fixture",
      },
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      repository.recordRemoteAttemptFailure(job.id, "fixture unavailable", new Date(1_000 * attempt));
    }
    expect(repository.listRemoteJobs()[0]).toMatchObject({
      status: "failed",
      failureReason: "fixture unavailable",
    });

    expect(() => database.prepare("UPDATE remote_jobs SET failure_reason = ? WHERE id = ?")
      .run("tampered failure", job.id)).toThrow(/immutable/i);
    expect(repository.listRemoteJobs()[0]?.failureReason).toBe("fixture unavailable");
  });
});
