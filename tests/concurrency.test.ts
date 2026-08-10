import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";

const slackEnvelope = {
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Draft the launch update",
  workflow: "slack_task" as const,
  payload: { channel: "C123", text: "Draft the launch update" },
};

interface ContenderResult {
  id?: string;
  claimed?: boolean;
  opened?: boolean;
}

const contenderSource = String.raw`
  (async () => {
    const [{ openDatabase }, { AgentRepository }] = await Promise.all([
      import(process.env.AGENTOS_DATABASE_MODULE),
      import(process.env.AGENTOS_REPOSITORY_MODULE),
    ]);
    const gate = new Promise((resolve) => process.once("message", resolve));
    process.send({ type: "ready" });
    await gate;

    const database = openDatabase(process.env.AGENTOS_TEST_DATABASE);
    try {
      const repository = new AgentRepository(database);
      const envelope = JSON.parse(process.env.AGENTOS_TEST_ENVELOPE);
      const result = process.env.AGENTOS_TEST_OPERATION === "open"
        ? { opened: true }
        : process.env.AGENTOS_TEST_OPERATION === "ingest"
          ? { id: repository.ingest(envelope).id }
          : process.env.AGENTOS_TEST_OPERATION === "continue"
            ? { claimed: repository.claimInputContinuation() !== undefined }
            : { claimed: repository.claimNext({ engine: process.env.AGENTOS_TEST_ENGINE }) !== undefined };
      process.send({ type: "result", result }, () => process.disconnect());
    } finally {
      database.close();
    }
  })().catch((error) => {
    process.send({
      type: "error",
      message: error instanceof Error ? error.stack ?? error.message : String(error),
    }, () => process.disconnect());
  });
`;

async function runContenders(
  path: string,
  operation: "open" | "ingest" | "claim" | "continue",
): Promise<ContenderResult[]> {
  const databaseUrl = new URL("../src/db/database.ts", import.meta.url).href;
  const repositoryUrl = new URL("../src/db/repository.ts", import.meta.url).href;
  const children = ["codex", "claude"].map((engine) =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", contenderSource], {
      env: {
        ...process.env,
        AGENTOS_DATABASE_MODULE: databaseUrl,
        AGENTOS_REPOSITORY_MODULE: repositoryUrl,
        AGENTOS_TEST_DATABASE: path,
        AGENTOS_TEST_ENGINE: engine,
        AGENTOS_TEST_ENVELOPE: JSON.stringify(slackEnvelope),
        AGENTOS_TEST_OPERATION: operation,
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    }),
  );
  let ready = 0;
  const releaseWhenReady = (): void => {
    ready += 1;
    if (ready === children.length) children.forEach((contender) => contender.send("go"));
  };

  return Promise.all(
    children.map(
      (child) =>
        new Promise<ContenderResult>((resolve, reject) => {
          let settled = false;
          let stderr = "";
          child.stderr?.setEncoding("utf8");
          child.stderr?.on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.on("message", (message: { type: string; result?: ContenderResult; message?: string }) => {
            if (message.type === "ready") {
              releaseWhenReady();
              return;
            }
            if (message.type === "error") {
              settled = true;
              reject(new Error(message.message));
              return;
            }
            settled = true;
            resolve(message.result ?? {});
          });
          child.on("error", reject);
          child.on("exit", (code) => {
            if (!settled) reject(new Error(`Contender exited with code ${code}: ${stderr}`));
          });
        }),
    ),
  );
}

describe("SQLite repository coordination", () => {
  it("opens and migrates a new database under concurrent startup", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-startup-"));

    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const path = join(directory, `agentos-${attempt}.sqlite`);
        const results = await runContenders(path, "open");
        expect(results.map((result) => result.opened)).toEqual([true, true]);

        const verificationDatabase = openDatabase(path);
        expect(verificationDatabase.prepare("SELECT version FROM schema_migrations").all()).toEqual([
          { version: 1 },
          { version: 2 },
          { version: 3 },
          { version: 4 },
          { version: 5 },
        ]);
        verificationDatabase.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves populated migration-2 data while concurrent startup applies migration 3", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-upgrade-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const migration2Database = openDatabase(path);
      const migration2Repository = new AgentRepository(migration2Database);
      const item = migration2Repository.ingest(slackEnvelope);
      migration2Repository.transition(item.id, "ready");
      const claim = migration2Repository.claimNext({ engine: "codex" })!;
      migration2Database.exec(`
        DROP TABLE run_stages;
        DROP TABLE workflow_versions;
        ALTER TABLE runs DROP COLUMN workflow_version;
        ALTER TABLE runs DROP COLUMN workflow_id;
        DELETE FROM schema_migrations WHERE version = 3;
      `);
      migration2Database.close();

      const results = await runContenders(path, "open");
      expect(results.map((result) => result.opened)).toEqual([true, true]);

      const verificationDatabase = openDatabase(path);
      const verificationRepository = new AgentRepository(verificationDatabase);
      expect(verificationDatabase.prepare("SELECT version FROM schema_migrations").all()).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
      ]);
      expect(verificationRepository.getWorkItem(item.id)).toMatchObject({ state: "running" });
      expect(verificationRepository.listRuns(item.id)).toEqual([
        expect.objectContaining({ id: claim.run.id, workflowId: undefined, workflowVersion: undefined }),
      ]);
      expect(verificationRepository.listRunStages(claim.run.id)).toEqual([]);
      verificationDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("deduplicates ingestion and grants one claim under concurrent writers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-concurrency-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const initialDatabase = openDatabase(path);
      initialDatabase.close();

      const ingests = await runContenders(path, "ingest");
      expect(new Set(ingests.map((result) => result.id))).toHaveProperty("size", 1);

      const preparationDatabase = openDatabase(path);
      const preparationRepo = new AgentRepository(preparationDatabase);
      const [item] = preparationRepo.listWorkItems();
      expect(preparationRepo.listWorkItems()).toHaveLength(1);
      preparationRepo.transition(item!.id, "ready");
      preparationDatabase.close();

      const claims = await runContenders(path, "claim");
      expect(claims.map((result) => result.claimed).sort()).toEqual([false, true]);

      const verificationDatabase = openDatabase(path);
      const verificationRepo = new AgentRepository(verificationDatabase);
      expect(
        verificationRepo.events(item!.id).filter((event) => event.type === "run.claimed"),
      ).toHaveLength(1);
      verificationDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("grants one same-run continuation claim under concurrent writers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-continuation-concurrency-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const database = openDatabase(path);
      const repository = new AgentRepository(database);
      const item = repository.ingest({ ...slackEnvelope, source_event_id: "continuation-race" });
      repository.transition(item.id, "ready");
      const originalClaim = repository.claimNext({ engine: "codex" })!;
      const paused = repository.pauseRunForInput(originalClaim.run.id, originalClaim.run.attemptToken, {
        questions: [{ id: "project", prompt: "Which project?" }],
        reason: "No project was named.",
        suggestedAssumptions: ["Use AgentOS"],
      });
      if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");
      repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "AgentOS");
      database.close();

      const claims = await runContenders(path, "continue");
      expect(claims.map((result) => result.claimed).sort()).toEqual([false, true]);

      const verificationDatabase = openDatabase(path);
      const verificationRepo = new AgentRepository(verificationDatabase);
      expect(verificationRepo.listRuns(item.id)).toEqual([
        expect.objectContaining({
          id: originalClaim.run.id,
          attemptNumber: originalClaim.run.attemptNumber,
          status: "running",
          leaseExpiresAt: expect.any(String),
        }),
      ]);
      expect(verificationRepo.listRuns(item.id)[0]?.attemptToken)
        .not.toBe(originalClaim.run.attemptToken);
      expect(verificationRepo.events(item.id).filter((event) => event.type === "run.continued"))
        .toHaveLength(1);
      verificationDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
