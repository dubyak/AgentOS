import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { AdapterRegistry } from "../src/runner/adapter-registry.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { AGENT_PROFILES } from "../src/runner/profile.js";
import { ProfileRegistry } from "../src/runner/profile-registry.js";
import { Worker } from "../src/runner/worker.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("CursorFixtureAdapter remote restart", () => {
  it("rehydrates a schema-normalized provider job id", async () => {
    const transcripts = {
      "dispatch-1": [
        { remoteJobId: " provider-job ", cursor: 0, status: "queued" },
        {
          remoteJobId: " provider-job ",
          cursor: 1,
          status: "completed",
          result: { status: "completed", output: "rehydrated", artifacts: [] },
        },
      ],
    } as const;
    const request = {
      idempotencyKey: "dispatch-1",
      prompt: "Normalize the provider identity",
      cwd: "/workspace",
      homeDirectory: "/home/fixture",
    };
    const submitted = await new CursorFixtureAdapter([], transcripts).submitRemote(request);

    await expect(new CursorFixtureAdapter([], transcripts).pollRemote({
      remoteJobId: submitted.remoteJobId,
      cursor: 1,
    })).resolves.toMatchObject({
      remoteJobId: "provider-job",
      cursor: 1,
      status: "completed",
    });
  });

  it("continues a persisted remote job through fresh databases, repositories, and fixture adapters", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "agentos-cursor-fixture-restart-"));
    const databasePath = join(runtimeDirectory, "agentos.sqlite");
    const profile = AGENT_PROFILES.find(({ id }) => id === "cursor_cloud_fixture")!;
    const profiles = new ProfileRegistry([profile]);
    let database = openDatabase(databasePath);
    let repository = new AgentRepository(database, { profileRegistry: profiles });
    cleanups.push(() => {
      database.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    });
    const item = repository.ingest({
      source: "test",
      source_event_id: crypto.randomUUID(),
      title: "Persisted cursor fixture job",
      workflow: "general",
      mode: "direct",
      classification: "internal",
      payload: { prompt: "Persisted cursor fixture job" },
      requested_engine: profile.id,
    });
    repository.transition(item.id, "ready");
    const firstAdapter = new CursorFixtureAdapter([]);
    const firstWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([firstAdapter]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });

    await firstWorker.tick();
    await firstWorker.tick();
    await firstWorker.tick();
    const remoteJob = database.prepare("SELECT idempotency_key FROM remote_jobs").get() as { idempotency_key: string };
    const transcripts = {
      [remoteJob.idempotency_key]: [
        { remoteJobId: "persisted-fixture-job", cursor: 0, status: "queued" },
        { remoteJobId: "persisted-fixture-job", cursor: 1, status: "running" },
        {
          remoteJobId: "persisted-fixture-job",
          cursor: 2,
          status: "completed",
          result: { status: "completed", output: "rehydrated", artifacts: [] },
        },
      ],
    } as const;
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL")
      .run(new Date(0).toISOString());
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    const secondWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], transcripts)]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });
    await secondWorker.tick();
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    const thirdWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], transcripts)]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });
    await thirdWorker.tick();
    database.close();

    database = openDatabase(databasePath);
    repository = new AgentRepository(database, { profileRegistry: profiles });
    const finalWorker = new Worker(repository, {
      adapterRegistry: new AdapterRegistry([new CursorFixtureAdapter([], transcripts)]),
      profileRegistry: profiles,
      runtimeDirectory,
      pollMs: 1,
    });
    await finalWorker.tick();

    expect(database.prepare("SELECT status, observation_cursor FROM remote_jobs").get()).toEqual({
      status: "completed",
      observation_cursor: 2,
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listAgentInvocations(item.id).filter(({ status }) => status === "finished")).toHaveLength(1);
  });
});
