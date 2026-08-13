import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ARTICLE_MANIFEST_END, ARTICLE_MANIFEST_START } from "../src/article/manifest.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository, RunAttemptNotActiveError } from "../src/db/repository.js";
import type { AgentAdapter, AgentResult } from "../src/runner/adapter.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { defaultProfileRegistry, ProfileRegistry } from "../src/runner/profile-registry.js";
import { profileHash } from "../src/runner/profile.js";
import { parseAgentResultEnvelope } from "../src/runner/result-contract.js";
import { Worker } from "../src/runner/worker.js";
import { ArticleWorkflow } from "../src/workflows/article-workflow.js";
import { ARTICLE_WORKFLOW_PACK } from "../src/workflows/pack.js";

const SOURCE_EVENT_ID = `url:${"a".repeat(64)}`;
const RAW_BASENAME = "article--aaaaaaaaaaaa.md";
const RAW_RELATIVE_PATH = `Research/karpathy-llm-wiki/raw/${RAW_BASENAME}`;
const SOURCE_PATH = `wiki/sources/${RAW_BASENAME}`;
const ORIGINAL_INDEX = "# Index\n\nExisting entries.\n";
const UPDATED_INDEX = `# Index\n\n- [Article](${SOURCE_PATH})\n`;
const SOURCE_CONTENT = `# Article\n\nRaw: \`../../raw/${RAW_BASENAME}\`\n`;
const readyFakeAdapter = {
  id: "fake" as const,
  async availability() { return { status: "ready" as const }; },
};
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function createFixture(
  sensitiveValues: readonly string[] = [],
  profileRegistry?: ProfileRegistry,
) {
  const root = mkdtempSync(join(tmpdir(), "agentos-article-workflow-"));
  const database = openDatabase(join(root, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  const vaultRoot = join(root, "vault");
  const wikiRoot = join(vaultRoot, "Research", "karpathy-llm-wiki");
  const runtimeDirectory = join(root, "runtime");
  mkdirSync(runtimeDirectory);
  writeFile(join(wikiRoot, "AGENTS.md"), "# Wiki instructions\n");
  writeFile(join(wikiRoot, "index.md"), ORIGINAL_INDEX);
  writeFile(join(wikiRoot, "wiki", "overview.md"), "# Overview\n");
  writeFile(join(wikiRoot, "raw", RAW_BASENAME), "# Agent Harnesses at Anthropic\n\nDurable article body.\n");
  const repository = new AgentRepository(database, { sensitiveValues, profileRegistry });
  const item = repository.ingest({
    source: "openclaw_article",
    source_event_id: SOURCE_EVENT_ID,
    title: "Agent Harnesses at Anthropic",
    workflow: "article",
    payload: {
      raw_relative_path: RAW_RELATIVE_PATH,
      canonical_url: "https://example.com/article",
      captured_at: "2026-08-05T14:30:00.000Z",
      capture_channel: "openclaw",
    },
    source_url: "https://example.com/article",
    requested_engine: "fake",
    classification: "internal",
    project: "personal-knowledge",
  });
  repository.transition(item.id, "ready");
  return { root, vaultRoot, wikiRoot, runtimeDirectory, database, repository, item };
}

function manifestOutput(options: {
  sourceEventId?: string;
  indexExpectedHash?: string | null;
  sourceExpectedHash?: string | null;
  writesOrder?: "source_first" | "index_first";
} = {}): string {
  const sourceWrite = {
    path: SOURCE_PATH,
    mode: "create_or_replace",
    expected_sha256: options.sourceExpectedHash ?? null,
    content: SOURCE_CONTENT,
  };
  const indexWrite = {
    path: "index.md",
    mode: "create_or_replace",
    expected_sha256: options.indexExpectedHash === undefined
      ? sha256(ORIGINAL_INDEX)
      : options.indexExpectedHash,
    content: UPDATED_INDEX,
  };
  return [
    "Published article knowledge.",
    ARTICLE_MANIFEST_START,
    JSON.stringify({
      source_event_id: options.sourceEventId ?? SOURCE_EVENT_ID,
      summary: "Agent harnesses at Anthropic",
      writes: options.writesOrder === "index_first"
        ? [indexWrite, sourceWrite]
        : [sourceWrite, indexWrite],
      log_entry: "Added a durable source page.",
    }),
    ARTICLE_MANIFEST_END,
  ].join("\n");
}

class StubAdapter extends FakeAdapter {
  calls = 0;
  requests: Parameters<AgentAdapter["start"]>[0][] = [];

  constructor(results: readonly AgentResult[]) {
    super(results);
  }

  override async start(
    request: Parameters<AgentAdapter["start"]>[0],
    signal: Parameters<AgentAdapter["start"]>[1],
  ): Promise<AgentResult> {
    this.requests.push(request);
    this.calls += 1;
    return super.start(request, signal);
  }
}

class SerializedEnvelopeAdapter implements AgentAdapter {
  readonly id = readyFakeAdapter.id;
  readonly name = "fake";
  readonly availability = readyFakeAdapter.availability;
  calls = 0;
  requests: Parameters<AgentAdapter["start"]>[0][] = [];

  constructor(private readonly envelopes: readonly string[]) {}

  async start(request: Parameters<AgentAdapter["start"]>[0]): Promise<AgentResult> {
    this.requests.push(request);
    const envelope = this.envelopes[this.calls++]!;
    return parseAgentResultEnvelope(envelope);
  }
}

function workerFor(
  fixture: ReturnType<typeof createFixture>,
  adapter: AgentAdapter,
  articleContextMaxBytes = 160_000,
  options: { profileRegistry?: ProfileRegistry } = {},
): Worker {
  return new Worker(fixture.repository, {
    adapters: [adapter],
    runtimeDirectory: fixture.runtimeDirectory,
    article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes },
    ...options,
  });
}

function startArticleProviderInvocation(
  fixture: ReturnType<typeof createFixture>,
  run: { id: string; attemptToken: string },
) {
  const stages = fixture.repository.listRunStages(run.id);
  const execute = stages.find(({ stageKey }) => stageKey === "execute")!;
  for (const stage of stages.filter(({ position }) => position < execute.position)) {
    if (stage.status === "pending" || stage.status === "retrying") {
      fixture.repository.transitionRunStage(run.id, run.attemptToken, stage.stageKey, "running");
      fixture.repository.transitionRunStage(run.id, run.attemptToken, stage.stageKey, "passed");
    }
  }
  if (execute.status === "pending" || execute.status === "retrying") {
    fixture.repository.transitionRunStage(run.id, run.attemptToken, "execute", "running");
  }
  const profile = defaultProfileRegistry.profiles.find(({ id }) => id === "fake")!;
  return fixture.repository.startAgentInvocation(run.id, run.attemptToken, {
    workItemId: fixture.item.id,
    stageKey: "execute",
    role: "executor",
    resolvedProfile: { profile, profileHash: profileHash(profile) },
  });
}

describe("article workflow orchestration", () => {
  it("blocks an execution-only profile before Article provider launch", async () => {
    const profileRegistry = new ProfileRegistry([{
      id: "generic_fake",
      version: "1.0.0",
      adapter: "fake",
      providerFamily: "test",
      authMode: "fixture",
      executionLocation: "local",
      capabilities: ["execution"],
      classifications: ["internal"],
      fixtureOnly: true,
    }]);
    const fixture = createFixture([], profileRegistry);
    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: manifestOutput() }]);
    fixture.database.prepare("UPDATE work_items SET requested_engine = ? WHERE id = ?")
      .run("generic_fake", fixture.item.id);

    await workerFor(fixture, adapter, 160_000, { profileRegistry }).tick();

    expect(adapter.calls).toBe(0);
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
  });

  it("freezes the Article pack contract and exact provider prompt in immutable context", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }]);

    await workerFor(fixture, adapter).tick();

    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    const context = JSON.parse(readFileSync(
      join(fixture.runtimeDirectory, "runs", run.id, "article-context.json"),
      "utf8",
    )) as Record<string, unknown>;
    const providerPrompt = JSON.parse(readFileSync(
      join(
        fixture.runtimeDirectory,
        "runs",
        run.id,
        "article-context",
        "provider-prompts",
        readdirSync(join(
          fixture.runtimeDirectory,
          "runs",
          run.id,
          "article-context",
          "provider-prompts",
        ))[0]!,
      ),
      "utf8",
    )) as Record<string, unknown>;

    expect(context.workflow_pack_contract_sha256).toBe(ARTICLE_WORKFLOW_PACK.contractHash);
    expect(context.workflow_instructions).toEqual(expect.any(String));
    expect(providerPrompt.workflow_pack_contract_sha256).toBe(ARTICLE_WORKFLOW_PACK.contractHash);
    expect(providerPrompt.prompt_sha256).toBe(sha256(adapter.requests[0]!.prompt));
    expect(providerPrompt.prompt).toBe(adapter.requests[0]!.prompt);
  });

  it("blocks recovery when the frozen Article pack contract no longer matches", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput() },
    ]);
    const worker = workerFor(fixture, adapter);

    await worker.tick();

    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    const manifestPath = join(fixture.runtimeDirectory, "runs", run.id, "article-context.json");
    chmodSync(manifestPath, 0o600);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.workflow_pack_contract_sha256 = "b".repeat(64);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    chmodSync(manifestPath, 0o400);
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await worker.tick();

    expect(adapter.calls).toBe(1);
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
  });

  it("reconciles a persisted Article context after a pre-recorder crash before provider launch", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }]);
    const originalRecordArtifact = fixture.repository.recordRunArtifact.bind(fixture.repository);
    let interrupted = false;
    fixture.repository.recordRunArtifact = (runId, attemptToken, input) => {
      if (!interrupted && input.kind === "article.context") {
        interrupted = true;
        throw new RunAttemptNotActiveError();
      }
      return originalRecordArtifact(runId, attemptToken, input);
    };

    await workerFor(fixture, adapter).tick();

    fixture.repository.recordRunArtifact = originalRecordArtifact;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    expect(existsSync(join(fixture.runtimeDirectory, "runs", staleRun.id, "article-context.json"))).toBe(true);
    expect(fixture.repository.listArtifacts(fixture.item.id)).toEqual([]);
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);

    await new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    }).tick();

    expect(adapter.calls).toBe(1);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
    ]);
    expect(fixture.repository.events(fixture.item.id).filter(({ type }) => type === "article.context_selected"))
      .toHaveLength(1);
  });

  it.each(["swapped_commitment", "deleted"] as const)(
    "blocks recovered Article provider launch when its prompt snapshot is %s",
    async (change) => {
      const fixture = createFixture();
      const adapter = new StubAdapter([{
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      }]);
      const originalRecordArtifact = fixture.repository.recordRunArtifact.bind(fixture.repository);
      let interrupted = false;
      fixture.repository.recordRunArtifact = (runId, attemptToken, input) => {
        if (!interrupted && input.kind === "article.context") {
          interrupted = true;
          throw new RunAttemptNotActiveError();
        }
        return originalRecordArtifact(runId, attemptToken, input);
      };

      await workerFor(fixture, adapter).tick();

      fixture.repository.recordRunArtifact = originalRecordArtifact;

      const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
      const firstInvocation = startArticleProviderInvocation(fixture, staleRun);
      const secondInvocation = change === "swapped_commitment"
        ? startArticleProviderInvocation(fixture, staleRun)
        : undefined;
      const runDirectory = join(fixture.runtimeDirectory, "runs", staleRun.id);
      const prepared = new ArticleWorkflow({
        vaultRoot: fixture.vaultRoot,
        wikiRoot: fixture.wikiRoot,
        contextMaxBytes: 160_000,
      }).prepare(fixture.item, runDirectory, {
        assertActive: () => fixture.repository.assertRunAttemptActive(staleRun.id, staleRun.attemptToken),
        event: () => {},
        artifact: (input) => fixture.repository.recordRunArtifact(
          staleRun.id,
          staleRun.attemptToken,
          input,
        ),
      }, {
        snapshot: "required",
        workflowPackContractHash: ARTICLE_WORKFLOW_PACK.contractHash,
        resultContractVersion: ARTICLE_WORKFLOW_PACK.resultContractVersion,
        resultContractFingerprint: ARTICLE_WORKFLOW_PACK.resultContractFingerprint,
      });
      new ArticleWorkflow({
        vaultRoot: fixture.vaultRoot,
        wikiRoot: fixture.wikiRoot,
        contextMaxBytes: 160_000,
      }).freezeProviderPrompt(
        runDirectory,
        prepared.prompt,
        ARTICLE_WORKFLOW_PACK.contractHash,
        firstInvocation.id,
      );
      const promptDirectory = join(
        fixture.runtimeDirectory,
        "runs",
        staleRun.id,
        "article-context",
        "provider-prompts",
      );
      const invocationDirectory = join(
        fixture.runtimeDirectory,
        "runs",
        staleRun.id,
        "article-context",
        "provider-prompt-invocations",
      );
      if (change === "swapped_commitment") {
        new ArticleWorkflow({
          vaultRoot: fixture.vaultRoot,
          wikiRoot: fixture.wikiRoot,
          contextMaxBytes: 160_000,
        }).freezeProviderPrompt(
          runDirectory,
          prepared.prompt,
          ARTICLE_WORKFLOW_PACK.contractHash,
          secondInvocation!.id,
        );
        const firstPath = join(invocationDirectory, `${firstInvocation.id}.json`);
        const secondPath = join(invocationDirectory, `${secondInvocation!.id}.json`);
        const temporaryPath = join(invocationDirectory, "swap.json");
        renameSync(firstPath, temporaryPath);
        renameSync(secondPath, firstPath);
        renameSync(temporaryPath, secondPath);
      } else {
        rmSync(promptDirectory, { recursive: true, force: true });
        rmSync(invocationDirectory, { recursive: true, force: true });
      }
      fixture.database.prepare(`
        UPDATE run_stages
        SET attempt_count = 0
        WHERE run_id = ? AND stage_key = 'execute'
      `).run(staleRun.id);
      fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", staleRun.id);

      await new Worker(fixture.repository, {
        adapters: [adapter],
        runtimeDirectory: fixture.runtimeDirectory,
        article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
        recoverProcess: async () => "not_running",
      }).tick();

      expect(adapter.calls).toBe(0);
      expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    },
  );

  it("continues an actual legacy unversioned Article run from its persisted context", async () => {
    const fixture = createFixture();
    const now = "2026-08-12T00:00:00.000Z";
    const runId = crypto.randomUUID();
    const attemptToken = crypto.randomUUID();
    fixture.database.prepare("UPDATE work_items SET state = 'running' WHERE id = ?")
      .run(fixture.item.id);
    fixture.database.prepare(`
      INSERT INTO runs (
        id, work_item_id, status, engine, attempt_number, attempt_token, lease_expires_at, started_at,
        created_at, updated_at
      ) VALUES (?, ?, 'running', 'fake', 1, ?, '2099-01-01T00:00:00.000Z', ?, ?, ?)
    `).run(runId, fixture.item.id, attemptToken, now, now, now);
    mkdirSync(join(fixture.runtimeDirectory, "runs", runId, "home"), { recursive: true, mode: 0o700 });
    const recorder = {
      assertActive: () => fixture.repository.assertRunAttemptActive(runId, attemptToken),
      event: (type: string, data: unknown) => fixture.repository.recordRunEvent(runId, attemptToken, type, data),
      artifact: (input: Parameters<AgentRepository["recordRunArtifact"]>[2]) => (
        fixture.repository.recordRunArtifact(runId, attemptToken, input)
      ),
    };
    new ArticleWorkflow({
      vaultRoot: fixture.vaultRoot,
      wikiRoot: fixture.wikiRoot,
      contextMaxBytes: 160_000,
    }).prepare(fixture.item, join(fixture.runtimeDirectory, "runs", runId), recorder);
    fixture.repository.ensureSyntheticAgentStage(runId, attemptToken);
    fixture.repository.transitionRunStage(runId, attemptToken, "execute", "running");
    const paused = fixture.repository.pauseRunForInput(runId, attemptToken, {
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    });
    if (paused.kind !== "waiting") throw new Error("Expected legacy Article input gate");
    fixture.repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "captured article");

    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: manifestOutput() }]);
    await workerFor(fixture, adapter).tick();

    expect(fixture.repository.listRuns(fixture.item.id)[0]).toMatchObject({
      id: runId,
      workflowId: undefined,
      workflowVersion: undefined,
    });
    expect(adapter.calls).toBe(1);
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("completed");
  });

  it("redacts configured credentials from the Article context prompt", async () => {
    const credential = "article-credential-secret";
    const fixture = createFixture([credential]);
    writeFileSync(
      join(fixture.wikiRoot, "raw", RAW_BASENAME),
      `# Agent Harnesses at Anthropic\n\nCredential: ${credential}\n`,
    );
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }]);

    await workerFor(fixture, adapter).tick();

    expect(adapter.requests[0]?.prompt).toContain("Credential: [REDACTED]");
    expect(adapter.requests[0]?.prompt).not.toContain(credential);
  });

  it("freezes Article direct intake on the staged rail with the bounded context prompt", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }]);

    await workerFor(fixture, adapter).tick();

    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    expect(run).toMatchObject({
      workflowId: "article",
      workflowVersion: "1.0.0",
      resolvedMode: "direct",
    });
    expect(fixture.repository.listRunStages(run.id).map(({ stageKey }) => stageKey)).toEqual([
      "prepare", "execute", "review",
    ]);
    expect(adapter.requests[0]?.prompt).toContain("Durable article body.");
  });

  it("resumes from the original context snapshot and records preparation once", async () => {
    const fixture = createFixture();
    const adapter = new SerializedEnvelopeAdapter([
      JSON.stringify({
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggested_assumptions: ["Use the captured article"],
      }),
      JSON.stringify({ status: "completed", artifacts: [], output: manifestOutput() }),
    ]);
    const worker = workerFor(fixture, adapter);

    await worker.tick();

    const parkedRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    const parkedToken = parkedRun.attemptToken;
    const runDirectory = join(fixture.runtimeDirectory, "runs", parkedRun.id);
    const manifestPath = join(runDirectory, "article-context.json");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const rawSnapshotBefore = readFileSync(join(runDirectory, "article-context", "raw.md"), "utf8");
    writeFileSync(join(fixture.wikiRoot, "AGENTS.md"), "# Changed live instructions\n");
    writeFileSync(join(fixture.wikiRoot, "raw", RAW_BASENAME), "# Changed live article\n");
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article", "tester");

    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listRuns(fixture.item.id)).toHaveLength(1);
    expect(fixture.repository.listRuns(fixture.item.id)[0]).toMatchObject({
      id: parkedRun.id,
      attemptNumber: 1,
      status: "completed",
    });
    expect(fixture.repository.listRuns(fixture.item.id)[0]?.attemptToken).not.toBe(parkedToken);
    expect(adapter.calls).toBe(2);
    expect(adapter.requests[1]?.prompt).toContain("Durable article body.");
    expect(adapter.requests[1]?.prompt).not.toContain("Changed live");
    expect(adapter.requests[1]?.prompt).toContain("### Clarification 1");
    expect(adapter.requests[1]?.prompt).toContain("Response: captured article");
    expect(adapter.requests[1]?.prompt).toContain("Continue the interrupted execution stage.");
    expect(adapter.requests[1]?.prompt).toContain(
      '{"status":"completed","output":"<article result>","artifacts":[]}',
    );
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(readFileSync(join(runDirectory, "article-context", "raw.md"), "utf8")).toBe(
      rawSnapshotBefore,
    );
    expect(fixture.repository.listArtifacts(fixture.item.id).filter(
      ({ kind }) => kind === "article.context",
    )).toHaveLength(1);
    expect(fixture.repository.events(fixture.item.id).filter(
      ({ type }) => type === "article.context_selected",
    )).toHaveLength(1);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(fixture.repository.listReviews(fixture.item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
  });

  it("blocks continuation when any finished Article invocation lacks its exact launch commitment", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }, { status: "completed", artifacts: [], output: manifestOutput() }]);
    await workerFor(fixture, adapter).tick();
    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    rmSync(join(
      fixture.runtimeDirectory,
      "runs",
      run.id,
      "article-context",
      "provider-prompt-invocations",
    ), { recursive: true, force: true });
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await workerFor(fixture, adapter).tick();

    expect(adapter.calls).toBe(1);
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("verifies the recorded Article context artifact hash before continuation", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }, { status: "completed", artifacts: [], output: manifestOutput() }]);
    await workerFor(fixture, adapter).tick();
    const artifact = fixture.repository.listArtifacts(fixture.item.id)
      .find(({ kind }) => kind === "article.context")!;
    fixture.database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?").run(
      JSON.stringify({ ...(artifact.metadata as object), sha256: "0".repeat(64) }),
      artifact.id,
    );
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await workerFor(fixture, adapter).tick();

    expect(adapter.calls).toBe(1);
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("validates continued publication against the original context hashes", async () => {
    const fixture = createFixture();
    const changedIndex = "# Index\n\nExternal live-vault edit.\n";
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      {
        status: "completed",
        artifacts: [],
        output: manifestOutput({
          indexExpectedHash: sha256(changedIndex),
          writesOrder: "index_first",
        }),
        exitCode: 0,
      },
    ]);
    const worker = workerFor(fixture, adapter);
    await worker.tick();
    writeFileSync(join(fixture.wikiRoot, "index.md"), changedIndex);
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(adapter.calls).toBe(2);
    expect(adapter.requests[1]?.prompt).toContain(ORIGINAL_INDEX.trim());
    expect(adapter.requests[1]?.prompt).not.toContain("External live-vault edit");
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(changedIndex);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("blocks a continuation when its complete recorded context snapshot is missing", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    const worker = workerFor(fixture, adapter);
    await worker.tick();
    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    const runDirectory = join(fixture.runtimeDirectory, "runs", run.id);
    rmSync(join(runDirectory, "article-context.json"));
    rmSync(join(runDirectory, "article-context"), { recursive: true });
    writeFileSync(join(fixture.wikiRoot, "AGENTS.md"), "# Changed live instructions\n");
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(adapter.calls).toBe(1);
    expect(fixture.repository.listArtifacts(fixture.item.id).filter(
      ({ kind }) => kind === "article.context",
    )).toHaveLength(1);
    expect(fixture.repository.events(fixture.item.id).filter(
      ({ type }) => type === "article.context_selected",
    )).toHaveLength(1);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("blocks oversized Article continuation history before a second adapter call", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    const worker = workerFor(fixture, adapter);
    await worker.tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "x".repeat(160_000));

    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(adapter.calls).toBe(1);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("recovers a stale claimed Article continuation with its persisted response", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const stale = fixture.repository.claimInputContinuation({
      leaseMs: 1,
      now: new Date("2026-01-01T00:00:00.000Z"),
    })!;
    const recoveryWorker = new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    });

    await recoveryWorker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listRuns(fixture.item.id)).toEqual([
      expect.objectContaining({ id: stale.run.id, attemptNumber: 1, status: "completed" }),
    ]);
    expect(fixture.repository.listRuns(fixture.item.id)[0]?.attemptToken).not.toBe(
      stale.run.attemptToken,
    );
    expect(adapter.calls).toBe(2);
    expect(adapter.requests[1]?.prompt).toContain("Response: captured article");
    expect(fixture.repository.listArtifacts(fixture.item.id).filter(
      ({ kind }) => kind === "article.context",
    )).toHaveLength(1);
  });

  it("resumes from a persisted Article manifest checkpoint without duplicating artifacts", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const originalRecordRunEvent = fixture.repository.recordRunEvent.bind(fixture.repository);
    const originalFinishRun = fixture.repository.finishRun.bind(fixture.repository);
    fixture.repository.recordRunEvent = (runId, attemptToken, type, data, now) => {
      if (type === "article.manifest_validated") throw new Error("simulated manifest crash");
      return originalRecordRunEvent(runId, attemptToken, type, data, now);
    };
    fixture.repository.finishRun = () => {
      throw new Error("simulated worker exit");
    };

    await expect(workerFor(fixture, adapter).tick()).rejects.toThrow("simulated worker exit");

    fixture.repository.recordRunEvent = originalRecordRunEvent;
    fixture.repository.finishRun = originalFinishRun;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    const checkpointArtifactIds = fixture.repository.listArtifacts(fixture.item.id)
      .map(({ id }) => id);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
      "agent.final_text",
      "article.publication_manifest",
    ]);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);
    const recoveryWorker = new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    });

    await recoveryWorker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listRuns(fixture.item.id)).toEqual([
      expect.objectContaining({ id: staleRun.id, attemptNumber: 1, status: "completed" }),
    ]);
    expect(adapter.calls).toBe(2);
    expect(fixture.repository.listArtifacts(fixture.item.id).slice(0, 3).map(({ id }) => id))
      .toEqual(checkpointArtifactIds);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
      "agent.final_text",
      "article.publication_manifest",
      "obsidian.markdown",
      "obsidian.markdown",
      "obsidian.markdown",
    ]);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
  });

  it("recovers after Article publication without repeating provider, artifacts, or vault writes", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const originalFinishRun = fixture.repository.finishRun.bind(fixture.repository);
    fixture.repository.finishRun = () => {
      throw new Error("simulated post-publication exit");
    };

    await expect(workerFor(fixture, adapter).tick()).rejects.toThrow(
      "simulated post-publication exit",
    );

    fixture.repository.finishRun = originalFinishRun;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    const artifactIds = fixture.repository.listArtifacts(fixture.item.id).map(({ id }) => id);
    const publishedEventsBefore = fixture.repository.events(fixture.item.id)
      .filter(({ type }) => type === "obsidian.file_published");
    const logBefore = readFileSync(join(fixture.wikiRoot, "log.md"), "utf8");
    expect(artifactIds).toHaveLength(6);
    expect(publishedEventsBefore).toHaveLength(3);
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);
    const recoveryWorker = new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    });

    await recoveryWorker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listRuns(fixture.item.id)).toEqual([
      expect.objectContaining({ id: staleRun.id, attemptNumber: 1, status: "completed" }),
    ]);
    expect(adapter.calls).toBe(2);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ id }) => id)).toEqual(artifactIds);
    expect(fixture.repository.events(fixture.item.id).filter(
      ({ type }) => type === "obsidian.publish_started",
    )).toHaveLength(1);
    expect(fixture.repository.events(fixture.item.id).filter(
      ({ type }) => type === "obsidian.file_published",
    )).toHaveLength(3);
    expect(readFileSync(join(fixture.wikiRoot, "log.md"), "utf8")).toBe(logBefore);
    expect(logBefore.match(new RegExp(`agentos-source:${SOURCE_EVENT_ID}`, "g"))).toHaveLength(1);
  });

  it("rejects a recovered Article output whose bytes changed after checkpointing", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const originalRecordRunEvent = fixture.repository.recordRunEvent.bind(fixture.repository);
    const originalFinishRun = fixture.repository.finishRun.bind(fixture.repository);
    fixture.repository.recordRunEvent = (runId, attemptToken, type, data, now) => {
      if (type === "article.manifest_validated") throw new Error("simulated manifest crash");
      return originalRecordRunEvent(runId, attemptToken, type, data, now);
    };
    fixture.repository.finishRun = () => {
      throw new Error("simulated worker exit");
    };
    await expect(workerFor(fixture, adapter).tick()).rejects.toThrow("simulated worker exit");
    fixture.repository.recordRunEvent = originalRecordRunEvent;
    fixture.repository.finishRun = originalFinishRun;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    const finalPath = join(fixture.runtimeDirectory, "runs", staleRun.id, "final.txt");
    chmodSync(finalPath, 0o600);
    writeFileSync(finalPath, "tampered completed output");
    chmodSync(finalPath, 0o400);
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);

    await new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    }).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("failed");
    expect(fixture.repository.listRuns(fixture.item.id)[0]?.errorSummary).toBe(
      "Recovered Article output checkpoint bytes or hash do not match",
    );
    expect(adapter.calls).toBe(2);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("fails closed for a legacy Article output checkpoint without byte and hash metadata", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const originalRecordRunEvent = fixture.repository.recordRunEvent.bind(fixture.repository);
    const originalFinishRun = fixture.repository.finishRun.bind(fixture.repository);
    fixture.repository.recordRunEvent = (runId, attemptToken, type, data, now) => {
      if (type === "article.manifest_validated") throw new Error("simulated manifest crash");
      return originalRecordRunEvent(runId, attemptToken, type, data, now);
    };
    fixture.repository.finishRun = () => {
      throw new Error("simulated worker exit");
    };
    await expect(workerFor(fixture, adapter).tick()).rejects.toThrow("simulated worker exit");
    fixture.repository.recordRunEvent = originalRecordRunEvent;
    fixture.repository.finishRun = originalFinishRun;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    const rawArtifact = fixture.repository.listArtifacts(fixture.item.id)
      .find(({ kind }) => kind === "agent.final_text")!;
    fixture.database.prepare("UPDATE artifacts SET metadata_json = ? WHERE id = ?").run(
      JSON.stringify({ label: "Raw provider output", media_type: "text/plain" }),
      rawArtifact.id,
    );
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);

    await new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    }).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("failed");
    expect(fixture.repository.listRuns(fixture.item.id)[0]?.errorSummary).toBe(
      "Recovered Article output checkpoint metadata is invalid",
    );
    expect(adapter.calls).toBe(2);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("fences recovered Article publication when its attempt token changes at a reused checkpoint", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    await workerFor(fixture, adapter).tick();
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");
    const originalFinishRun = fixture.repository.finishRun.bind(fixture.repository);
    fixture.repository.finishRun = () => {
      throw new Error("simulated post-publication exit");
    };
    await expect(workerFor(fixture, adapter).tick()).rejects.toThrow(
      "simulated post-publication exit",
    );
    fixture.repository.finishRun = originalFinishRun;
    const staleRun = fixture.repository.listRuns(fixture.item.id)[0]!;
    rmSync(join(fixture.wikiRoot, SOURCE_PATH));
    writeFileSync(join(fixture.wikiRoot, "index.md"), ORIGINAL_INDEX);
    rmSync(join(fixture.wikiRoot, "log.md"));
    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);
    const originalAssertRunAttemptActive = fixture.repository.assertRunAttemptActive
      .bind(fixture.repository);
    let activeChecks = 0;
    let tokenTakenOver = false;
    fixture.repository.assertRunAttemptActive = (runId, attemptToken, now) => {
      activeChecks += 1;
      const run = originalAssertRunAttemptActive(runId, attemptToken, now);
      if (activeChecks === 4) {
        tokenTakenOver = true;
        fixture.database.prepare(`
          UPDATE runs SET attempt_token = ?, lease_expires_at = ? WHERE id = ?
        `).run(crypto.randomUUID(), "2099-01-01T00:00:00.000Z", staleRun.id);
      }
      return run;
    };

    await new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    }).tick();
    fixture.repository.assertRunAttemptActive = originalAssertRunAttemptActive;

    expect(tokenTakenOver).toBe(true);
    expect(activeChecks).toBe(5);
    expect(adapter.calls).toBe(2);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(ORIGINAL_INDEX);
    expect(existsSync(join(fixture.wikiRoot, "log.md"))).toBe(false);

    fixture.database.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", staleRun.id);
    await new Worker(fixture.repository, {
      adapters: [adapter],
      runtimeDirectory: fixture.runtimeDirectory,
      article: { vaultRoot: fixture.vaultRoot, articleContextMaxBytes: 160_000 },
      recoverProcess: async () => "not_running",
    }).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listRuns(fixture.item.id)).toEqual([
      expect.objectContaining({ id: staleRun.id, attemptNumber: 1, status: "completed" }),
    ]);
    expect(adapter.calls).toBe(2);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(UPDATED_INDEX);
    expect(readFileSync(join(fixture.wikiRoot, "log.md"), "utf8")).toContain(
      `agentos-source:${SOURCE_EVENT_ID}`,
    );
  });

  it("cancels an Article run while it is parked for input", async () => {
    const fixture = createFixture();
    const worker = workerFor(fixture, new StubAdapter([{
      status: "needs_input",
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "The target scope is required.",
      suggestedAssumptions: [],
    }]));
    await worker.tick();

    expect(await worker.cancel(fixture.item.id)).toBe(true);

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("cancelled");
    expect(fixture.repository.listHumanGates(fixture.item.id)[0]?.status).toBe("cancelled");
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
    ]);
    expect(fixture.repository.listReviews(fixture.item.id)).toEqual([]);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it.each([
    {
      failure: "missing",
      alter(path: string) {
        rmSync(path);
      },
    },
    {
      failure: "symlinked",
      alter(path: string, fixture: ReturnType<typeof createFixture>) {
        rmSync(path);
        const outside = join(fixture.root, "outside-snapshot.md");
        writeFileSync(outside, "# Outside snapshot\n");
        symlinkSync(outside, path, "file");
      },
    },
    {
      failure: "mode-changed",
      alter(path: string) {
        chmodSync(path, 0o600);
      },
    },
    {
      failure: "hash-mismatched",
      alter(path: string) {
        const content = readFileSync(path, "utf8");
        chmodSync(path, 0o600);
        writeFileSync(path, `X${content.slice(1)}`);
        chmodSync(path, 0o400);
      },
    },
  ])("blocks a $failure continuation snapshot before adapter or vault writes", async ({ alter }) => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "The target scope is required.",
        suggestedAssumptions: [],
      },
      { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 },
    ]);
    const worker = workerFor(fixture, adapter);
    await worker.tick();
    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    const snapshotPath = join(
      fixture.runtimeDirectory,
      "runs",
      run.id,
      "article-context",
      "files",
      "AGENTS.md",
    );
    alter(snapshotPath, fixture);
    const gate = fixture.repository.listHumanGates(fixture.item.id)[0]!;
    fixture.repository.respondToInputGate(gate.id, gate.requestHash, "captured article");

    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(adapter.calls).toBe(1);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(ORIGINAL_INDEX);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
    ]);
    expect(fixture.repository.listReviews(fixture.item.id)).toEqual([]);
  });

  it("publishes a validated article with ordered durable artifacts and events", async () => {
    expect(ArticleWorkflow).toBeTypeOf("function");
    const fixture = createFixture();
    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 }]);

    await workerFor(fixture, adapter).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(fixture.repository.listReviews(fixture.item.id)).toEqual([
      expect.objectContaining({ action: "agent.output", status: "pending" }),
    ]);
    expect(adapter.requests[0]?.prompt).not.toContain(fixture.wikiRoot);
    expect(adapter.requests[0]).not.toHaveProperty("vaultRoot");
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    const artifacts = fixture.repository.listArtifacts(fixture.item.id);
    const invocation = fixture.repository.listAgentInvocations(fixture.item.id)
      .find(({ stageKey }) => stageKey === "execute")!;
    expect(artifacts.map(({ kind }) => kind)).toEqual([
      "article.context",
      "agent.final_text",
      "article.publication_manifest",
      "obsidian.markdown",
      "obsidian.markdown",
      "obsidian.markdown",
    ]);
    for (const artifact of artifacts) expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
    expect(JSON.parse(readFileSync(artifacts[0]!.path, "utf8"))).toMatchObject({
      workflow_pack_contract_sha256: ARTICLE_WORKFLOW_PACK.contractHash,
      result_contract_version: ARTICLE_WORKFLOW_PACK.resultContractVersion,
      result_contract_sha256: ARTICLE_WORKFLOW_PACK.resultContractFingerprint,
    });
    expect(readFileSync(artifacts[1]!.path, "utf8")).toContain(ARTICLE_MANIFEST_START);
    expect(artifacts[1]!.metadata).toMatchObject({
      result_status: "completed",
      exit_code: 0,
      sha256: sha256(manifestOutput()),
      output_sha256: sha256(manifestOutput()),
      bytes: Buffer.byteLength(manifestOutput(), "utf8"),
      run_id: invocation.runId,
      execution_invocation_id: invocation.id,
      workflow_pack_contract_sha256: ARTICLE_WORKFLOW_PACK.contractHash,
      result_contract_version: ARTICLE_WORKFLOW_PACK.resultContractVersion,
      result_contract_sha256: ARTICLE_WORKFLOW_PACK.resultContractFingerprint,
    });
    const manifestBytes = readFileSync(artifacts[2]!.path, "utf8");
    expect(JSON.parse(manifestBytes)).toMatchObject({
      source_event_id: SOURCE_EVENT_ID,
      summary: "Agent harnesses at Anthropic",
    });
    expect(artifacts[2]!.metadata).toMatchObject({
      bytes: Buffer.byteLength(manifestBytes, "utf8"),
      sha256: sha256(manifestBytes),
      raw_output_sha256: sha256(manifestOutput()),
      run_id: invocation.runId,
      execution_invocation_id: invocation.id,
      workflow_pack_contract_sha256: ARTICLE_WORKFLOW_PACK.contractHash,
      result_contract_version: ARTICLE_WORKFLOW_PACK.resultContractVersion,
      result_contract_sha256: ARTICLE_WORKFLOW_PACK.resultContractFingerprint,
    });
    expect(fixture.repository.listReviews(fixture.item.id)[0]?.payload).toMatchObject({
      output: "Published article knowledge.",
      article_result: {
        invocation_id: invocation.id,
        raw_artifact_id: artifacts[1]!.id,
        raw_output_sha256: sha256(manifestOutput()),
        manifest_artifact_id: artifacts[2]!.id,
        manifest_sha256: sha256(manifestBytes),
        workflow_pack_contract_sha256: ARTICLE_WORKFLOW_PACK.contractHash,
        result_contract_version: ARTICLE_WORKFLOW_PACK.resultContractVersion,
        result_contract_sha256: ARTICLE_WORKFLOW_PACK.resultContractFingerprint,
      },
    });
    const eventTypes = fixture.repository.events(fixture.item.id).map(({ type }) => type);
    expect(eventTypes).toContain("article.context_selected");
    expect(eventTypes).toContain("article.manifest_validated");
    expect(eventTypes).toContain("obsidian.publish_started");
    expect(eventTypes).toContain("obsidian.file_published");
    expect(eventTypes.indexOf("article.context_selected")).toBeLessThan(eventTypes.indexOf("article.manifest_validated"));
    expect(eventTypes.indexOf("article.manifest_validated")).toBeLessThan(eventTypes.indexOf("obsidian.publish_started"));
    expect(eventTypes.at(-1)).toBe("review.requested");
    expect(fixture.repository.listRuns(fixture.item.id)[0]?.output).toBe("Published article knowledge.");
    const approved = fixture.repository.approveReview(
      fixture.repository.listReviews(fixture.item.id)[0]!.id,
      fixture.repository.listReviews(fixture.item.id)[0]!.payloadHash,
      "reviewer",
    );
    expect(approved.status).toBe("approved");
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("completed");
  });

  it("redacts Article context and provider output before artifacts, parsing, and publication", async () => {
    const secret = "article-persistence-secret";
    const fixture = createFixture([secret]);
    writeFileSync(
      join(fixture.wikiRoot, "raw", RAW_BASENAME),
      `# Agent Harnesses at Anthropic\n\nDurable article body. ${secret}\n`,
    );
    writeFileSync(join(fixture.wikiRoot, "AGENTS.md"), `# Wiki instructions\n${secret}\n`);
    const output = manifestOutput()
      .replace("Published article knowledge.", `Published article knowledge. ${secret}`)
      .replace("Added a durable source page.", `Added a durable source page. ${secret}`);
    const adapter = new StubAdapter([{ status: "completed", artifacts: [], output, exitCode: 0 }]);

    await workerFor(fixture, adapter).tick();

    const run = fixture.repository.listRuns(fixture.item.id)[0]!;
    const runDirectory = join(fixture.runtimeDirectory, "runs", run.id);
    expect(readFileSync(join(runDirectory, "article-context", "raw.md"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(runDirectory, "article-context", "files", "AGENTS.md"), "utf8"))
      .not.toContain(secret);
    for (const artifact of fixture.repository.listArtifacts(fixture.item.id)) {
      expect(JSON.stringify(artifact.metadata)).not.toContain(secret);
      expect(readFileSync(artifact.path, "utf8")).not.toContain(secret);
    }
    expect(readFileSync(join(fixture.wikiRoot, "log.md"), "utf8")).not.toContain(secret);
    expect(JSON.stringify(fixture.repository.listReviews(fixture.item.id))).not.toContain(secret);
  });

  it("atomically reverifies Article result artifacts and invocation before approval", async () => {
    const fixture = createFixture();
    await workerFor(fixture, new StubAdapter([{
      status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0,
    }])).tick();
    const review = fixture.repository.listReviews(fixture.item.id)[0]!;
    const manifestArtifact = fixture.repository.listArtifacts(fixture.item.id)
      .find(({ kind }) => kind === "article.publication_manifest")!;
    chmodSync(manifestArtifact.path, 0o600);
    writeFileSync(manifestArtifact.path, `${readFileSync(manifestArtifact.path, "utf8")} `);
    chmodSync(manifestArtifact.path, 0o400);

    expect(() => fixture.repository.approveReview(
      review.id,
      review.payloadHash,
      "reviewer",
    )).toThrow(/Article review authorization/i);
    expect(fixture.repository.getReview(review.id)?.status).toBe("pending");
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
  });

  it("blocks missing and oversized source context before starting the provider", async () => {
    for (const failure of ["missing", "oversized"] as const) {
      const fixture = createFixture();
      if (failure === "missing") rmSync(join(fixture.wikiRoot, "raw", RAW_BASENAME));
      const adapter = new StubAdapter([{ status: "completed", artifacts: [], output: manifestOutput() }]);

      await workerFor(fixture, adapter, failure === "oversized" ? 1 : 160_000).tick();

      expect(fixture.repository.getWorkItem(fixture.item.id)?.state, failure).toBe("blocked");
      expect(adapter.calls, failure).toBe(0);
      expect(fixture.repository.listArtifacts(fixture.item.id), failure).toEqual([]);
    }
  });

  it("blocks malformed and source-mismatched manifests after preserving raw output", async () => {
    for (const output of [
      "provider prose without a manifest",
      manifestOutput({ sourceEventId: `content:${"c".repeat(64)}` }),
    ]) {
      const fixture = createFixture();
      await workerFor(fixture, new StubAdapter([{
        status: "completed", artifacts: [], output, exitCode: 0,
      }])).tick();

      expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
      expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
        "article.context",
        "agent.final_text",
      ]);
      expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
    }
  });

  it("blocks stale target hashes before writing an unmatched proposal", async () => {
    const fixture = createFixture();
    const output = manifestOutput({ indexExpectedHash: "c".repeat(64), writesOrder: "index_first" });

    await workerFor(fixture, new StubAdapter([{ status: "completed", artifacts: [], output }])).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(ORIGINAL_INDEX);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
      "agent.final_text",
      "article.publication_manifest",
    ]);
  });

  it("persists the committed prefix when a later publisher write fails", async () => {
    const fixture = createFixture();
    const output = manifestOutput({ indexExpectedHash: null });

    await workerFor(fixture, new StubAdapter([{ status: "completed", artifacts: [], output }])).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    const published = fixture.repository.listArtifacts(fixture.item.id).filter(({ kind }) => kind === "obsidian.markdown");
    expect(published).toHaveLength(1);
    expect(published[0]?.metadata).toMatchObject({ vault_relative_path: SOURCE_PATH, outcome: "written" });
    expect(fixture.repository.events(fixture.item.id).map(({ type }) => type)).toContain("obsidian.file_published");
  });

  it("does not record a missing snapshot when snapshot creation fails after commit", async () => {
    const fixture = createFixture();
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      async start(request) {
        mkdirSync(join(request.cwd, "published", SOURCE_PATH), { recursive: true });
        return { status: "completed", artifacts: [], output: manifestOutput(), exitCode: 0 };
      },
    };

    await workerFor(fixture, adapter).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(fixture.repository.listArtifacts(fixture.item.id).filter(
      ({ kind }) => kind === "obsidian.markdown",
    )).toEqual([]);
    expect(fixture.repository.events(fixture.item.id).map(({ type }) => type)).toContain(
      "obsidian.file_published",
    );
    expect(fixture.repository.listRuns(fixture.item.id)[0]).toMatchObject({
      output: "Published article knowledge.",
      errorSummary: expect.stringContaining("snapshot"),
    });
  });

  it("fails without publication when the provider fails", async () => {
    const fixture = createFixture();
    await workerFor(fixture, new StubAdapter([{
      status: "failed",
      output: "partial provider output",
      error: "provider unavailable",
      transient: false,
      exitCode: 7,
    }])).tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("failed");
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual([
      "article.context",
      "agent.final_text",
    ]);
    expect(readFileSync(fixture.repository.listArtifacts(fixture.item.id)[1]!.path, "utf8")).toBe(
      "partial provider output",
    );
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("cancels before publication and leaves no success artifacts", async () => {
    const fixture = createFixture();
    let started!: () => void;
    const adapterStarted = new Promise<void>((resolve) => { started = resolve; });
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) => new Promise((resolve) => {
        started();
        signal.addEventListener("abort", () => resolve({ status: "cancelled", output: "" }), { once: true });
      }),
    };
    const worker = workerFor(fixture, adapter);
    const tick = worker.tick();
    await adapterStarted;

    expect(await worker.cancel(fixture.item.id)).toBe(true);
    await tick;

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("cancelled");
    expect(fixture.repository.listArtifacts(fixture.item.id).map(({ kind }) => kind)).toEqual(["article.context"]);
    expect(existsSync(join(fixture.wikiRoot, SOURCE_PATH))).toBe(false);
  });

  it("retries from fresh context and treats the committed prefix as already current", async () => {
    const fixture = createFixture();
    const adapter = new StubAdapter([
      { status: "completed", artifacts: [], output: manifestOutput({ indexExpectedHash: null }) },
      { status: "completed", artifacts: [], output: manifestOutput() },
    ]);
    const worker = workerFor(fixture, adapter);

    await worker.tick();
    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("blocked");
    fixture.repository.transition(fixture.item.id, "ready");
    await worker.tick();

    expect(fixture.repository.getWorkItem(fixture.item.id)?.state).toBe("needs_review");
    expect(adapter.calls).toBe(2);
    const runs = fixture.repository.listRuns(fixture.item.id);
    const retryArtifacts = fixture.repository.listArtifacts(fixture.item.id)
      .filter((artifact) => artifact.runId === runs[1]?.id);
    expect(retryArtifacts.filter(({ kind }) => kind === "article.context")).toHaveLength(1);
    expect(retryArtifacts.filter(({ kind }) => kind === "article.publication_manifest")).toHaveLength(1);
    expect(retryArtifacts.filter(({ kind }) => kind === "obsidian.markdown").map(({ metadata }) => (
      (metadata as { outcome?: string }).outcome
    ))).toEqual(["already_current", "written", "written"]);
  });
});
