import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/api/server.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-health-api-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  const repository = new AgentRepository(database, { sensitiveValues: ["provider-secret"] });
  const item = repository.ingest({
    source: "test",
    source_event_id: "remote-health",
    title: "Remote health",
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
  const job = repository.createOrGetRemoteJob({
    invocationId: invocation.id,
    idempotencyKey: "health-dispatch",
    request: {
      idempotencyKey: "health-dispatch",
      prompt: "Use provider-secret",
      cwd: "/workspace/provider-secret",
      homeDirectory: "/home/fixture",
    },
  }, new Date("2026-08-13T12:00:00.000Z"));
  repository.markRemoteDispatch(job.id, {
    remoteJobId: "provider-secret-job",
    cursor: 0,
    status: "waiting_for_human",
    result: {
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "Scope is ambiguous",
      suggestedAssumptions: [],
    },
  }, { now: new Date("2026-08-13T12:00:01.000Z"), nextAttemptAt: "2026-08-13T12:01:01.000Z" });
  const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
    questions: [{ id: "scope", prompt: "Which scope?" }],
    reason: "Scope is ambiguous",
    suggestedAssumptions: [],
  });
  if (paused.kind !== "waiting") throw new Error("Expected input pause");
  const server = buildServer({
    repository,
    runtimeDirectory: directory,
    secret: "install-secret",
    csrfToken: "csrf-token",
    allowedOrigins: ["http://127.0.0.1:4310"],
    now: () => Date.parse("2026-08-13T12:02:02.000Z"),
  });
  cleanups.push(async () => {
    await server.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { item, paused, repository, server };
}

const readHeaders = {
  host: "127.0.0.1:4310",
  authorization: "Bearer install-secret",
};

describe("background health API", () => {
  it("returns stale remote lifecycle and one sanitized active attention summary", async () => {
    const { item, server } = fixture();

    const response = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().remoteJobs).toEqual([expect.objectContaining({
      status: "waiting_for_human",
      stale: true,
      heartbeatAt: "2026-08-13T12:00:01.000Z",
    })]);
    expect(response.json().notifications).toEqual([expect.objectContaining({
      kind: "input_requested",
      status: "pending",
    })]);
    const serialized = JSON.stringify(response.json());
    for (const forbidden of [
      "provider-secret",
      "health-dispatch",
      "attemptToken",
      "profileSnapshot",
      "\"binding\"",
      "bindingHash",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("removes only the matching consumed gate notification from the projection", async () => {
    const { item, paused, repository, server } = fixture();
    repository.respondToInputGate(
      paused.gate.id,
      paused.gate.requestHash,
      "Use the fixture scope",
      "test-user",
      paused.gate.binding,
    );

    const response = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });

    expect(repository.listActiveNotifications()).toHaveLength(1);
    expect(response.json().notifications).toEqual([]);
  });
});
