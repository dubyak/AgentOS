import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  knowledgePaths,
  runtimeDirectory as defaultRuntimeDirectory,
} from "../config.js";
import { ArticleWorkflowBlockedError } from "../article/context-pack.js";
import { redactForPersistence, sensitiveEnvironmentValues } from "../core/redaction.js";
import { decideSideEffect } from "../core/side-effect-policy.js";
import type { WorkItem } from "../core/schema.js";
import {
  AgentRepository,
  RunAttemptNotActiveError,
  type ClaimedRun,
  type FinishRunInput,
  type ProcessRecoveryOutcome,
} from "../db/repository.js";
import type { AgentAdapter, AgentRequest, AgentResult, ProcessIdentity } from "./adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { FakeAdapter } from "./fake-adapter.js";
import { terminateOwnedProcessGroup } from "./process.js";
import {
  ArticleWorkflow,
  type CompletedArticleWorkflow,
  type PreparedArticleWorkflow,
} from "../workflows/article-workflow.js";

export interface WorkerOptions {
  adapters?: readonly AgentAdapter[];
  pollMs?: number;
  heartbeatMs?: number;
  leaseMs?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  runtimeDirectory?: string;
  article?: { vaultRoot?: string; articleContextMaxBytes?: number };
  recoverProcess?: (identity: ProcessIdentity) => Promise<ProcessRecoveryOutcome>;
  onError?: (message: string) => void;
}

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

class UnsupportedAdapterError extends Error {}

export function getAdapter(name: string): AgentAdapter {
  switch (name) {
    case "fake":
      return new FakeAdapter();
    case "codex":
      return new CodexAdapter();
    case "claude":
      return new ClaudeAdapter();
    default:
      throw new UnsupportedAdapterError(`Unsupported agent adapter: ${name}`);
  }
}

function promptFor(item: WorkItem): string {
  return JSON.stringify({
    title: item.title,
    workflow: item.workflow,
    payload: item.payload,
    source: item.source,
    source_url: item.source_url,
    project: item.project,
  });
}

function redactedText(
  repository: AgentRepository,
  value: string | undefined,
  maxBytes: number,
): string | undefined {
  if (value === undefined) return undefined;
  const redacted = String(repository.sanitizeForPersistence(value));
  return Buffer.from(redacted).subarray(0, maxBytes).toString("utf8");
}

function finishInput(
  repository: AgentRepository,
  claim: ClaimedRun,
  result: AgentResult,
  maxOutputBytes: number,
): FinishRunInput {
  const output = redactedText(repository, result.output, maxOutputBytes);
  const diagnostics = result.diagnostics?.join("\n");
  const errorSummary = redactedText(
    repository,
    [result.error, diagnostics].filter(Boolean).join("\n") || undefined,
    maxOutputBytes,
  );
  switch (result.status) {
    case "completed": {
      const delivery = decideSideEffect({
        kind: "agent.output",
        workflow: claim.workItem.workflow,
        classification: claim.workItem.classification,
      });
      if (delivery.approval === "automatic") {
        return {
          state: "completed",
          output,
          errorSummary,
          exitCode: result.exitCode,
        };
      }
      const payload = { output: output ?? null, exit_code: result.exitCode ?? null };
      return {
        state: "needs_review",
        output,
        errorSummary,
        exitCode: result.exitCode,
        review: {
          action: "agent.output",
          payload,
          payloadHash: repository.reviewPayloadHash(payload),
        },
      };
    }
    case "cancelled":
      return { state: "cancelled", output, errorSummary, exitCode: result.exitCode };
    case "unsupported":
      return { state: "blocked", output, errorSummary, exitCode: result.exitCode };
    case "failed":
    case "timed_out":
      return { state: "failed", output, errorSummary, exitCode: result.exitCode };
  }
}

function articleFinishInput(
  repository: AgentRepository,
  result: CompletedArticleWorkflow,
  maxOutputBytes: number,
): FinishRunInput {
  return {
    state: result.state,
    output: redactedText(repository, result.output, maxOutputBytes),
    errorSummary: redactedText(repository, result.errorSummary, maxOutputBytes),
    exitCode: result.exitCode,
  };
}

function createRunDirectory(runtimeDirectory: string, runId: string): {
  runDirectory: string;
  homeDirectory: string;
} {
  const runsRoot = resolve(runtimeDirectory, "runs");
  const runDirectory = resolve(runsRoot, runId);
  if (dirname(runDirectory) !== runsRoot) throw new Error("Invalid run identifier");
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  chmodSync(runsRoot, 0o700);
  mkdirSync(runDirectory, { mode: 0o700 });
  const homeDirectory = join(runDirectory, "home");
  mkdirSync(homeDirectory, { mode: 0o700 });
  return { runDirectory, homeDirectory };
}

export class Worker {
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly pollMs: number;
  private readonly heartbeatMs: number;
  private readonly leaseMs: number;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly runtimeDirectory: string;
  private readonly articleWorkflow: ArticleWorkflow;
  private readonly recoverProcess: (identity: ProcessIdentity) => Promise<ProcessRecoveryOutcome>;
  private readonly onError: ((message: string) => void) | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private activeTick: Promise<boolean> | undefined;
  private activeController: AbortController | undefined;
  private activeWorkItemId: string | undefined;
  private stopping = false;

  constructor(
    private readonly repository: AgentRepository,
    options: WorkerOptions = {},
  ) {
    this.adapters = new Map((options.adapters ?? []).map((adapter) => [adapter.name, adapter]));
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.runtimeDirectory = resolve(options.runtimeDirectory ?? defaultRuntimeDirectory);
    const articlePaths = knowledgePaths(options.article);
    this.articleWorkflow = new ArticleWorkflow({
      vaultRoot: articlePaths.vaultRoot,
      wikiRoot: articlePaths.wikiRoot,
      contextMaxBytes: articlePaths.articleContextMaxBytes,
    });
    this.recoverProcess = options.recoverProcess ?? terminateOwnedProcessGroup;
    this.onError = options.onError;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("timeoutMs must be a positive integer");
    }
    mkdirSync(join(this.runtimeDirectory, "runs"), { recursive: true, mode: 0o700 });
    chmodSync(join(this.runtimeDirectory, "runs"), 0o700);
  }

  start(): void {
    if (this.pollTimer) return;
    this.stopping = false;
    this.scheduleTick();
    this.pollTimer = setInterval(() => this.scheduleTick(), this.pollMs);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.stopping = true;
    this.activeController?.abort();
    await this.activeTick?.catch(() => undefined);
  }

  async tick(): Promise<boolean> {
    return this.runTick();
  }

  async cancel(workItemId: string): Promise<boolean> {
    if (!this.repository.requestCancellation(workItemId)) return false;
    const operation = this.activeTick;
    if (
      !operation ||
      this.activeWorkItemId !== workItemId ||
      this.activeController === undefined
    ) {
      return true;
    }
    this.activeController.abort();
    await operation;
    return true;
  }

  private runTick(): Promise<boolean> {
    if (this.activeTick) return this.activeTick;
    const operation = this.processNext();
    this.activeTick = operation;
    const clear = (): void => {
      if (this.activeTick === operation) this.activeTick = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private scheduleTick(): void {
    void this.runTick().catch((error: unknown) => {
      this.persistWorkerFailure("scheduled_tick", error);
    });
  }

  private persistWorkerFailure(
    scope: string,
    error: unknown,
    context: { workItemId?: string; runId?: string } = {},
  ): void {
    try {
      const failure = this.repository.recordWorkerFailure(scope, error, context);
      this.onError?.(failure.errorSummary);
    } catch (persistenceError) {
      const summary = String(redactForPersistence(
        persistenceError instanceof Error ? persistenceError.message : String(persistenceError),
        sensitiveEnvironmentValues(process.env),
      ));
      this.onError?.(summary);
    }
  }

  private async maintainLease(
    claim: ClaimedRun,
    runController: AbortController,
    stopSignal: AbortSignal,
    onLost: () => void,
  ): Promise<void> {
    while (!stopSignal.aborted) {
      try {
        await delay(this.heartbeatMs, undefined, { signal: stopSignal, ref: false });
      } catch (error) {
        if (stopSignal.aborted && error instanceof Error && error.name === "AbortError") return;
        onLost();
        runController.abort();
        return;
      }
      try {
        if (this.repository.heartbeat(claim.run.id, claim.run.attemptToken, this.leaseMs)) continue;
        this.persistWorkerFailure("heartbeat", "Run lease was lost", {
          workItemId: claim.workItem.id,
          runId: claim.run.id,
        });
      } catch (error) {
        this.persistWorkerFailure("heartbeat", error, {
          workItemId: claim.workItem.id,
          runId: claim.run.id,
        });
      }
      onLost();
      runController.abort();
      return;
    }
  }

  private async processNext(): Promise<boolean> {
    for (const staleRun of this.repository.listStaleRuns()) {
      const recoveryClaim = this.repository.claimStaleRun(staleRun, new Date(), this.leaseMs);
      if (recoveryClaim === undefined) continue;
      const claimedRun = recoveryClaim.run;
      let outcome: ProcessRecoveryOutcome;
      let recoveryIdentity: ProcessIdentity | undefined;
      if (
        claimedRun.processId === undefined
        && claimedRun.processGroupId === undefined
        && claimedRun.processStartedAt === undefined
        && claimedRun.processOwnershipToken === undefined
      ) {
        outcome = "not_running";
      } else if (
        claimedRun.processId === undefined
        || claimedRun.processGroupId === undefined
        || claimedRun.processStartedAt === undefined
        || claimedRun.processOwnershipToken === undefined
      ) {
        outcome = "unverified";
      } else {
        recoveryIdentity = {
          pid: claimedRun.processId,
          processGroupId: claimedRun.processGroupId,
          startedAt: claimedRun.processStartedAt,
          ownershipToken: claimedRun.processOwnershipToken,
        };
        try {
          outcome = await this.recoverProcess(recoveryIdentity);
        } catch {
          outcome = "unverified";
        }
      }
      try {
        this.repository.recoverStaleRun(
          claimedRun.id,
          recoveryClaim.recoveryToken,
          outcome,
          new Date(),
          recoveryIdentity,
        );
      } catch (error) {
        if (!(error instanceof RunAttemptNotActiveError)) throw error;
      }
    }
    if (this.stopping) return false;
    const claim = this.repository.claimNext({ leaseMs: this.leaseMs });
    if (!claim) return false;
    if (this.stopping) {
      try {
        this.repository.interruptRun(claim.run.id, claim.run.attemptToken);
      } catch (error) {
        if (!(error instanceof RunAttemptNotActiveError)) throw error;
      }
      return true;
    }

    const { runDirectory, homeDirectory } = createRunDirectory(
      this.runtimeDirectory,
      claim.run.id,
    );

    const controller = new AbortController();
    const heartbeatController = new AbortController();
    this.activeController = controller;
    this.activeWorkItemId = claim.workItem.id;
    let fenced = false;
    const heartbeat = this.maintainLease(
      claim,
      controller,
      heartbeatController.signal,
      () => {
        fenced = true;
      },
    );

    const recorder = {
      event: (type: string, data: unknown) => {
        this.repository.recordRunEvent(claim.run.id, claim.run.attemptToken, type, data);
      },
      artifact: (input: Parameters<AgentRepository["recordRunArtifact"]>[2]) => (
        this.repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, input)
      ),
    };
    let result: AgentResult | undefined;
    let prepared: PreparedArticleWorkflow | undefined;
    let articleResult: CompletedArticleWorkflow | undefined;
    let preparationInput: FinishRunInput | undefined;
    try {
      if (claim.workItem.workflow === "article") {
        try {
          prepared = this.articleWorkflow.prepare(claim.workItem, runDirectory, recorder);
        } catch (error) {
          if (error instanceof RunAttemptNotActiveError) {
            fenced = true;
            controller.abort();
          } else {
            preparationInput = {
              state: error instanceof ArticleWorkflowBlockedError ? "blocked" : "failed",
              output: "",
              errorSummary: redactedText(
                this.repository,
                error instanceof Error ? error.message : String(error),
                this.maxOutputBytes,
              ),
            };
          }
        }
      }

      if (!fenced && preparationInput === undefined) {
        try {
          if (claim.workItem.workflow === "general") {
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "prepare",
              "running",
            );
          }
          const request: AgentRequest = {
            prompt: prepared?.prompt ?? promptFor(claim.workItem),
            cwd: runDirectory,
            homeDirectory,
            onProcessStarted: (identity) => {
              this.repository.recordProcessIdentity(
                claim.run.id,
                claim.run.attemptToken,
                identity,
              );
            },
            onProcessFinished: (identity) => {
              this.repository.clearProcessIdentity(
                claim.run.id,
                claim.run.attemptToken,
                identity,
              );
            },
            timeoutMs: this.timeoutMs,
            maxOutputBytes: this.maxOutputBytes,
          };
          if (claim.workItem.workflow === "general") {
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "prepare",
              "passed",
            );
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "execute",
              "running",
            );
          }
          const adapter = this.adapters.get(claim.run.engine) ?? getAdapter(claim.run.engine);
          result = await adapter.start(request, controller.signal);
        } catch (error) {
          result = {
            status: error instanceof UnsupportedAdapterError ? "unsupported" : "failed",
            output: "",
            error: error instanceof Error ? error.message : String(error),
            transient: !(error instanceof UnsupportedAdapterError),
          };
        }

        if (prepared !== undefined) {
          articleResult = this.articleWorkflow.complete(
            claim.workItem,
            runDirectory,
            prepared,
            result,
            controller.signal,
            recorder,
          );
        }
      }
    } finally {
      heartbeatController.abort();
      await heartbeat;
    }

    try {
      if (fenced) return true;
      if (this.stopping) {
        try {
          this.repository.interruptRun(claim.run.id, claim.run.attemptToken);
        } catch (error) {
          if (!(error instanceof RunAttemptNotActiveError)) throw error;
        }
        return true;
      }
      const input = preparationInput
        ?? (articleResult === undefined
          ? finishInput(this.repository, claim, result!, this.maxOutputBytes)
          : articleFinishInput(this.repository, articleResult, this.maxOutputBytes));
      if (claim.workItem.workflow === "general") {
        try {
          const runStatus = this.repository
            .listRuns(claim.workItem.id)
            .find((run) => run.id === claim.run.id)?.status;
          const resultStatus = runStatus === "cancelling" ? "cancelled" : result!.status;
          if (resultStatus === "completed") {
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "execute",
              "passed",
              { output: result?.output },
            );
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "review",
              "waiting_for_human",
            );
          } else {
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "execute",
              resultStatus === "cancelled" ? "cancelled" : "failed",
              { output: result?.output, errorSummary: result?.error },
            );
            this.repository.transitionRunStage(
              claim.run.id,
              claim.run.attemptToken,
              "review",
              "skipped",
            );
          }
        } catch (error) {
          if (error instanceof RunAttemptNotActiveError) return true;
          throw error;
        }
      }
      let artifactPath: string | undefined;
      if (claim.workItem.workflow !== "article" && result?.status === "completed") {
        artifactPath = join(runDirectory, "final.txt");
        writeFileSync(artifactPath, input.output ?? "", { encoding: "utf8", flag: "wx", mode: 0o600 });
        chmodSync(artifactPath, 0o400);
        input.artifacts = [{
          kind: "agent.final_text",
          path: artifactPath,
          metadata: { label: "Final response", media_type: "text/plain" },
        }];
      }
      const retry =
        result !== undefined &&
        result.status !== "completed" &&
        result.status !== "cancelled" &&
        result.status !== "unsupported" &&
        result.transient === true &&
        this.repository.retryFailureCount(claim.workItem.id) < 1;
      try {
        const finishedItem = retry
          ? this.repository.finishRunAndRequeue(claim.run.id, claim.run.attemptToken, input)
          : this.repository.finishRun(claim.run.id, claim.run.attemptToken, input);
        if (artifactPath !== undefined && finishedItem.state !== input.state) {
          unlinkSync(artifactPath);
          artifactPath = undefined;
        }
      } catch (error) {
        if (artifactPath !== undefined) {
          try {
            unlinkSync(artifactPath);
          } catch {}
        }
        if (error instanceof RunAttemptNotActiveError) return true;
        throw error;
      }
      return true;
    } finally {
      if (this.activeController === controller) {
        this.activeController = undefined;
        this.activeWorkItemId = undefined;
      }
    }
  }
}
