import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  runId?: string;
  attemptNumber?: number;
  attemptToken?: string;
  sequence?: number;
}

const contenderSource = String.raw`
  (async () => {
    const [{ openDatabase }, { AgentRepository }, { defaultProfileRegistry }] = await Promise.all([
      import(process.env.AGENTOS_DATABASE_MODULE),
      import(process.env.AGENTOS_REPOSITORY_MODULE),
      import(process.env.AGENTOS_PROFILE_REGISTRY_MODULE),
    ]);
    const gate = new Promise((resolve) => process.once("message", resolve));
    process.send({ type: "ready" });
    await gate;

    const database = openDatabase(process.env.AGENTOS_TEST_DATABASE);
    try {
      const repository = new AgentRepository(database);
      const envelope = JSON.parse(process.env.AGENTOS_TEST_ENVELOPE);
      const resolvedProfile = defaultProfileRegistry.resolve({
        role: "executor",
        requiredCapabilities: ["testing"],
        classification: "internal",
        requestedEngine: "fake",
      }, { fake: { status: "ready" } });
      const planContinuation = process.env.AGENTOS_TEST_OPERATION === "plan_continue"
        ? repository.claimPlanContinuation()
        : undefined;
      const result = process.env.AGENTOS_TEST_OPERATION === "open"
        ? { opened: true }
        : process.env.AGENTOS_TEST_OPERATION === "ingest"
          ? { id: repository.ingest(envelope).id }
          : process.env.AGENTOS_TEST_OPERATION === "invocation_start"
            ? repository.startAgentInvocation(envelope.runId, envelope.attemptToken, {
                workItemId: envelope.workItemId,
                stageKey: envelope.stageKey,
                role: "executor",
                resolvedProfile,
              })
          : process.env.AGENTOS_TEST_OPERATION === "plan_continue"
            ? {
                claimed: planContinuation !== undefined,
                runId: planContinuation?.run.id,
                attemptNumber: planContinuation?.run.attemptNumber,
                attemptToken: planContinuation?.run.attemptToken,
              }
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
  operation: "open" | "ingest" | "claim" | "continue" | "plan_continue" | "invocation_start",
  envelope: typeof slackEnvelope | Record<string, unknown> = slackEnvelope,
): Promise<ContenderResult[]> {
  const databaseUrl = new URL("../src/db/database.ts", import.meta.url).href;
  const repositoryUrl = new URL("../src/db/repository.ts", import.meta.url).href;
  const profileRegistryUrl = new URL("../src/runner/profile-registry.ts", import.meta.url).href;
  const children = ["codex", "claude"].map((engine) =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", contenderSource], {
      env: {
        ...process.env,
        AGENTOS_DATABASE_MODULE: databaseUrl,
        AGENTOS_REPOSITORY_MODULE: repositoryUrl,
        AGENTOS_PROFILE_REGISTRY_MODULE: profileRegistryUrl,
        AGENTOS_TEST_DATABASE: path,
        AGENTOS_TEST_ENGINE: engine,
        AGENTOS_TEST_ENVELOPE: JSON.stringify(envelope),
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
          { version: 6 },
          { version: 7 },
          { version: 8 },
          { version: 9 },
          { version: 10 },
          { version: 11 },
          { version: 12 },
          { version: 13 },
          { version: 14 },
          { version: 15 },
          { version: 16 },
          { version: 17 },
          { version: 18 },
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
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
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

  it("atomically freezes one policy and grants one claim under concurrent writers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-concurrency-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const initialDatabase = openDatabase(path);
      initialDatabase.close();

      const envelope = {
        ...slackEnvelope,
        workflow: "general",
        mode: "plan",
        yolo: false,
      };
      const ingests = await runContenders(path, "ingest", envelope);
      expect(new Set(ingests.map((result) => result.id))).toHaveProperty("size", 1);

      const preparationDatabase = openDatabase(path);
      const preparationRepo = new AgentRepository(preparationDatabase);
      const [item] = preparationRepo.listWorkItems();
      expect(preparationRepo.listWorkItems()).toHaveLength(1);
      preparationRepo.transition(item!.id, "ready");
      preparationDatabase.close();

      const claims = await runContenders(path, "claim", envelope);
      expect(claims.map((result) => result.claimed).sort()).toEqual([false, true]);

      const verificationDatabase = openDatabase(path);
      const verificationRepo = new AgentRepository(verificationDatabase);
      expect(
        verificationRepo.events(item!.id).filter((event) => event.type === "run.claimed"),
      ).toHaveLength(1);
      expect(verificationRepo.listRuns(item!.id)).toEqual([
        expect.objectContaining({
          workflowId: "general",
          workflowVersion: "2.0.0",
          selectedMode: "plan",
          resolvedMode: "plan",
          policySnapshotHash: "8a77f2e859147ea5300a4671a908587895c4a0a3ebbe64e9ef588023aa5c7bfe",
        }),
      ]);
      expect(verificationRepo.listRunStages(verificationRepo.listRuns(item!.id)[0]!.id)).toHaveLength(5);
      expect(verificationDatabase.prepare("SELECT workflow_id, version FROM workflow_versions").all()).toEqual([
        { workflow_id: "general", version: "2.0.0" },
      ]);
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

  it("grants one same-run plan continuation with a rotated token under concurrent writers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-plan-continuation-concurrency-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const database = openDatabase(path);
      const repository = new AgentRepository(database);
      const item = repository.ingest({
        ...slackEnvelope,
        source_event_id: "plan-continuation-race",
        workflow: "general",
        mode: "plan",
      });
      repository.transition(item.id, "ready");
      const originalClaim = repository.claimNext({ engine: "codex" })!;
      repository.transitionRunStage(
        originalClaim.run.id,
        originalClaim.run.attemptToken,
        "prepare",
        "running",
      );
      repository.transitionRunStage(
        originalClaim.run.id,
        originalClaim.run.attemptToken,
        "prepare",
        "passed",
      );
      repository.transitionRunStage(
        originalClaim.run.id,
        originalClaim.run.attemptToken,
        "plan",
        "running",
      );
      const plan = "# Plan\n\nExecute safely.";
      const planPath = join(directory, "plan.md");
      writeFileSync(planPath, plan, { encoding: "utf8", mode: 0o600 });
      chmodSync(planPath, 0o400);
      const artifactHash = createHash("sha256").update(plan, "utf8").digest("hex");
      const artifact = repository.recordRunArtifact(
        originalClaim.run.id,
        originalClaim.run.attemptToken,
        {
          kind: "agent.plan",
          path: planPath,
          metadata: {
            sha256: artifactHash,
            bytes: Buffer.byteLength(plan, "utf8"),
            media_type: "text/markdown",
          },
        },
      );
      const paused = repository.pauseRunForPlanReview(
        originalClaim.run.id,
        originalClaim.run.attemptToken,
        { artifactId: artifact.id, artifactHash },
      );
      repository.approvePlanReview(paused.review.id, paused.review.payloadHash, "reviewer");
      database.close();

      const claims = await runContenders(path, "plan_continue");
      expect(claims.map((result) => result.claimed).sort()).toEqual([false, true]);
      const winner = claims.find((result) => result.claimed)!;
      expect(winner).toMatchObject({
        runId: originalClaim.run.id,
        attemptNumber: originalClaim.run.attemptNumber,
        attemptToken: expect.any(String),
      });
      expect(winner.attemptToken).not.toBe(originalClaim.run.attemptToken);

      const verificationDatabase = openDatabase(path);
      const verificationRepo = new AgentRepository(verificationDatabase);
      expect(verificationRepo.listRuns(item.id)).toEqual([
        expect.objectContaining({
          id: originalClaim.run.id,
          attemptNumber: originalClaim.run.attemptNumber,
          attemptToken: winner.attemptToken,
          status: "running",
          leaseExpiresAt: expect.any(String),
        }),
      ]);
      expect(verificationRepo.events(item.id).filter((event) => event.type === "run.continued"))
        .toHaveLength(1);
      verificationDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("assigns monotonic invocation sequences under concurrent writers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-invocation-concurrency-"));
    const path = join(directory, "agentos.sqlite");

    try {
      const database = openDatabase(path);
      const repository = new AgentRepository(database);
      const item = repository.ingest({
        ...slackEnvelope,
        source_event_id: "invocation-sequence-race",
        workflow: "general",
        mode: "direct",
      });
      repository.transition(item.id, "ready");
      const claim = repository.claimNext({ engine: "fake" })!;
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
      database.close();

      const invocations = await runContenders(path, "invocation_start", {
        runId: claim.run.id,
        attemptToken: claim.run.attemptToken,
        workItemId: item.id,
        stageKey: "execute",
      });
      expect(invocations.map(({ sequence }) => sequence).sort()).toEqual([1, 2]);
      expect(new Set(invocations.map(({ id }) => id))).toHaveProperty("size", 2);

      const verificationDatabase = openDatabase(path);
      const verificationRepository = new AgentRepository(verificationDatabase);
      expect(verificationRepository.listAgentInvocations(item.id, claim.run.id).map((invocation) => ({
        sequence: invocation.sequence,
        stageKey: invocation.stageKey,
        profileHash: invocation.profileHash,
      }))).toEqual([
        { sequence: 1, stageKey: "execute", profileHash: expect.any(String) },
        { sequence: 2, stageKey: "execute", profileHash: expect.any(String) },
      ]);
      verificationDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
