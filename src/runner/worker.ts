import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  knowledgePaths,
  runtimeDirectory as defaultRuntimeDirectory,
} from "../config.js";
import { ArticleWorkflowBlockedError } from "../article/context-pack.js";
import { redactForPersistence, sensitiveEnvironmentValues } from "../core/redaction.js";
import { decideSideEffect } from "../core/side-effect-policy.js";
import { CodingWorktree } from "../git/coding-worktree.js";
import type { CodingWorkspaceRecord, GitApplyPayload } from "../git/contracts.js";
import { GitApplyBindingValidator, GitApplyRecovery } from "../git/git-apply.js";
import {
  AgentRepository,
  RunAttemptNotActiveError,
  type ClaimedRun,
  type AgentInvocationRecord,
  type FinishRunInput,
  type ProcessRecoveryOutcome,
  type RemoteJobRecord,
} from "../db/repository.js";
import {
  parseRemoteExecutionObservation,
  type AgentAdapter,
  type AgentRequest,
  type AgentResult,
  type AdapterAvailability,
  type ProcessIdentity,
  type RemoteAgentAdapter,
  type RemoteExecutionObservation,
} from "./adapter.js";
import { AdapterRegistry, defaultAdapterRegistry } from "./adapter-registry.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { buildInvocationContext } from "./context-pack.js";
import {
  collectInvocationWorkspaceArtifacts,
  prepareInvocationPackage,
  verifyInvocationPackage,
  type PreparedInvocationPackage,
} from "./invocation-package.js";
import { FakeAdapter } from "./fake-adapter.js";
import type { AgentProfile } from "./profile.js";
import { profileHash } from "./profile.js";
import { MAX_AGENT_ERROR_LENGTH, parseAgentResult } from "./result-contract.js";
import {
  defaultProfileRegistry,
  ProfileRegistry,
  ProfileSelectionError,
  type ResolvedAgentProfile,
} from "./profile-registry.js";
import { terminateOwnedProcessGroup } from "./process.js";
import {
  executePlanningStages,
  recoverPlanningCheckpoint,
} from "./planning-executor.js";
import { executeGeneralStages } from "./stage-executor.js";
import {
  ArticleWorkflow,
  type CompletedArticleWorkflow,
  type PreparedArticleWorkflow,
} from "../workflows/article-workflow.js";
import {
  loadResearchContext,
  prepareResearchContext,
  type ResearchContextPack,
} from "../research/context-pack.js";
import {
  parseResearchResult,
  researchReportMarkdown,
  researchSourcesJson,
} from "../research/result-contract.js";
import {
  loadWorkflowPackContext,
  prepareWorkflowPackContext,
  type WorkflowPackContext,
} from "../workflows/pack-context.js";
import { workflowPackForDefinition } from "../workflows/pack.js";
import { parseWorkflowPackResult, writeWorkflowPackResult } from "../workflows/pack-result.js";
import { workflowDefinition } from "../workflows/registry.js";

export interface WorkerOptions {
  adapters?: readonly AgentAdapter[];
  adapterRegistry?: AdapterRegistry;
  profileRegistry?: ProfileRegistry;
  profiles?: readonly AgentProfile[];
  pollMs?: number;
  heartbeatMs?: number;
  leaseMs?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  runtimeDirectory?: string;
  article?: { vaultRoot?: string; articleContextMaxBytes?: number };
  recoverProcess?: (identity: ProcessIdentity) => Promise<ProcessRecoveryOutcome>;
  codingWorktree?: CodingWorktree;
  gitApplyBindingValidator?: Pick<GitApplyBindingValidator, "validate">;
  gitApplyRecovery?: Pick<GitApplyRecovery, "repair">;
  onError?: (message: string) => void;
}

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

class UnsupportedAdapterError extends Error {}
class RemoteExecutionDeferredError extends Error {}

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

function redactedText(
  repository: AgentRepository,
  value: string | undefined,
  maxBytes: number,
): string | undefined {
  if (value === undefined) return undefined;
  const redacted = String(repository.sanitizeForPersistence(value));
  return Buffer.from(redacted).subarray(0, maxBytes).toString("utf8");
}

type FinalAgentResult = Exclude<AgentResult, { status: "needs_input" }>;

function finishInput(
  repository: AgentRepository,
  claim: ClaimedRun,
  result: FinalAgentResult,
  maxOutputBytes: number,
): FinishRunInput {
  const pack = claim.run.workflowId === claim.workItem.workflow
    ? workflowPackForDefinition(claim.run.workflowId, claim.run.workflowVersion)
    : undefined;
  const output = result.status === "completed" && pack !== undefined
    ? result.output
    : redactedText(repository, result.output, maxOutputBytes);
  const diagnostics = "diagnostics" in result ? result.diagnostics?.join("\n") : undefined;
  const error = "error" in result ? result.error : undefined;
  const errorSummary = redactedText(
    repository,
    [error, diagnostics].filter(Boolean).join("\n") || undefined,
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
      if (claim.run.yolo) {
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
  claim: ClaimedRun,
  result: CompletedArticleWorkflow,
  maxOutputBytes: number,
): FinishRunInput {
  const pack = workflowPackForDefinition(claim.run.workflowId, claim.run.workflowVersion);
  const output = redactedText(repository, result.output, maxOutputBytes);
  const errorSummary = redactedText(repository, result.errorSummary, maxOutputBytes);
  if (
    result.state !== "completed"
    || claim.run.yolo
    || pack?.workflowId !== "article"
  ) {
    return { state: result.state, output, errorSummary, exitCode: result.exitCode };
  }
  if (result.provenance === undefined) {
    return {
      state: "failed",
      output,
      errorSummary: "Article result has no invocation-bound provenance",
      exitCode: result.exitCode,
    };
  }
  const payload = {
    output: output ?? null,
    exit_code: result.exitCode ?? null,
    article_result: {
      invocation_id: result.provenance.invocationId,
      raw_artifact_id: result.provenance.rawArtifactId,
      raw_output_sha256: result.provenance.rawOutputSha256,
      manifest_artifact_id: result.provenance.manifestArtifactId,
      manifest_sha256: result.provenance.manifestSha256,
      workflow_pack_contract_sha256: pack.contractHash,
      result_contract_version: pack.resultContractVersion,
      result_contract_sha256: pack.resultContractFingerprint,
    },
  };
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

function failedAgentResult(error: unknown, transient: boolean): AgentResult {
  const unsupported = error instanceof UnsupportedAdapterError || error instanceof ProfileSelectionError;
  const rawError = error instanceof Error ? error.message : String(error);
  const trimmedError = rawError.trim();
  const errorMessage = trimmedError.length === 0
    ? "Agent invocation failed"
    : trimmedError.slice(0, MAX_AGENT_ERROR_LENGTH);
  return parseAgentResult({
    status: unsupported ? "unsupported" : "failed",
    output: "",
    error: errorMessage,
    transient: !unsupported && transient,
  });
}

function normalizedAgentResult(value: unknown): AgentResult {
  try {
    return parseAgentResult(value);
  } catch {
    return failedAgentResult("Agent adapter returned a malformed result", false);
  }
}

function usageLimitExhausted(result: AgentResult): boolean {
  return result.status === "unsupported"
    && /\busage\s+limit\s+(?:reached|exhausted)\b|\bquota\s+(?:exhausted|depleted|reached)\b|\bcredits?\s+(?:exhausted|depleted)\b/i
      .test(result.error ?? "");
}

function invocationErrorSummary(result: AgentResult): string | undefined {
  const error = "error" in result ? result.error : undefined;
  const diagnostics = "diagnostics" in result ? result.diagnostics?.join("\n") : undefined;
  return [error, diagnostics].filter(Boolean).join("\n") || undefined;
}

function createRunDirectory(runtimeDirectory: string, runId: string): {
  runDirectory: string;
  homeDirectory: string;
} {
  const runsRoot = resolve(runtimeDirectory, "runs");
  const runDirectory = resolve(runsRoot, runId);
  if (dirname(runDirectory) !== runsRoot) throw new Error("Invalid run identifier");
  const runsRootExisted = existsSync(runsRoot);
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  chmodSync(runsRoot, 0o700);
  if (!runsRootExisted) fsyncDirectory(dirname(runsRoot));
  mkdirSync(runDirectory, { mode: 0o700 });
  fsyncDirectory(runsRoot);
  const homeDirectory = join(runDirectory, "home");
  mkdirSync(homeDirectory, { mode: 0o700 });
  fsyncDirectory(runDirectory);
  return { runDirectory, homeDirectory };
}

function reuseRunDirectory(runtimeDirectory: string, runId: string): {
  runDirectory: string;
  homeDirectory: string;
} {
  const runsRoot = resolve(runtimeDirectory, "runs");
  const runDirectory = resolve(runsRoot, runId);
  if (dirname(runDirectory) !== runsRoot) throw new Error("Invalid run identifier");
  const homeDirectory = join(runDirectory, "home");
  if (!lstatSync(runDirectory).isDirectory()) {
    throw new Error(`Recovered run path is not a physical directory: ${runDirectory}`);
  }
  if (!lstatSync(homeDirectory).isDirectory()) {
    throw new Error(`Recovered home path is not a physical directory: ${homeDirectory}`);
  }
  return { runDirectory, homeDirectory };
}

function prepareRecoveredRunDirectory(
  runtimeDirectory: string,
  runId: string,
  preserveFinalArtifact = false,
): void {
  const { runDirectory } = reuseRunDirectory(runtimeDirectory, runId);
  if (preserveFinalArtifact) return;
  const artifactPath = join(runDirectory, "final.txt");
  try {
    if (!lstatSync(artifactPath).isFile()) {
      throw new Error(`Recovered final artifact is not a physical file: ${artifactPath}`);
    }
    unlinkSync(artifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function completedArticleOutputCheckpoint(
  repository: AgentRepository,
  workItemId: string,
  runId: string,
  runDirectory: string,
): boolean {
  const artifacts = repository.listArtifacts(workItemId)
    .filter((artifact) => artifact.runId === runId);
  const finalPath = join(runDirectory, "final.txt");
  const outputs = artifacts.filter((artifact) => (
    artifact.kind === "agent.final_text" && artifact.path === finalPath
  ));
  if (outputs.length > 1) throw new Error("Recovered Article run has duplicate output checkpoints");
  if (outputs.length === 0) return false;
  const metadata = jsonRecord(outputs[0]!.metadata);
  if (metadata?.result_status === "completed") return true;
  const manifestPath = join(runDirectory, "article-publication-manifest.json");
  return artifacts.some((artifact) => (
    artifact.kind === "article.publication_manifest" && artifact.path === manifestPath
  ));
}

function recoveredArticleResult(
  repository: AgentRepository,
  workItemId: string,
  runId: string,
  runDirectory: string,
  maxOutputBytes: number,
): AgentResult {
  const path = join(runDirectory, "final.txt");
  const artifacts = repository.listArtifacts(workItemId).filter((artifact) => (
    artifact.runId === runId && artifact.kind === "agent.final_text" && artifact.path === path
  ));
  if (artifacts.length !== 1) throw new Error("Recovered Article output checkpoint is inconsistent");
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink() || !pathStatus.isFile() || (pathStatus.mode & 0o777) !== 0o400) {
      throw new Error("Recovered Article output checkpoint is invalid");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || status.size > maxOutputBytes) {
      throw new Error("Recovered Article output checkpoint is invalid");
    }
    const metadata = jsonRecord(artifacts[0]!.metadata);
    const exitCode = metadata?.exit_code;
    const expectedBytes = metadata?.bytes;
    const expectedHash = metadata?.sha256;
    if (
      typeof expectedBytes !== "number"
      || !Number.isSafeInteger(expectedBytes)
      || expectedBytes < 0
      || typeof expectedHash !== "string"
      || !/^[0-9a-f]{64}$/.test(expectedHash)
    ) {
      throw new Error("Recovered Article output checkpoint metadata is invalid");
    }
    const content = readFileSync(descriptor);
    if (
      content.byteLength !== expectedBytes
      || createHash("sha256").update(content).digest("hex") !== expectedHash
    ) {
      throw new Error("Recovered Article output checkpoint bytes or hash do not match");
    }
    return {
      status: "completed",
      output: content.toString("utf8"),
      artifacts: [],
      ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
    };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function withoutOutcome(value: unknown): unknown {
  const record = jsonRecord(value);
  if (record === undefined || !("outcome" in record)) return value;
  const { outcome: _outcome, ...rest } = record;
  return rest;
}

function readImmutableResearchResult(
  path: string,
  expected: Buffer,
  expectedIdentity?: { dev: number; ino: number },
): void {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink() || !pathStatus.isFile() || (pathStatus.mode & 0o777) !== 0o400) {
      throw new Error("Recovered Research result is not a read-only physical file");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (
      !status.isFile()
      || status.dev !== pathStatus.dev
      || status.ino !== pathStatus.ino
      || (status.mode & 0o777) !== 0o400
      || (expectedIdentity !== undefined
        && (status.dev !== expectedIdentity.dev || status.ino !== expectedIdentity.ino))
    ) {
      throw new Error("Recovered Research result is not a read-only physical file");
    }
    if (!readFileSync(descriptor).equals(expected)) {
      throw new Error("Recovered Research result bytes do not match the execution result");
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function fsyncDirectory(path: string): void {
  const directoryFlag = typeof constants.O_DIRECTORY === "number" ? constants.O_DIRECTORY : 0;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | directoryFlag,
    );
    if (!fstatSync(descriptor).isDirectory()) {
      throw new Error(`Durability path is not a physical directory: ${path}`);
    }
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function publishImmutableResearchResult(
  runDirectory: string,
  filename: "research-report.md" | "research-sources.json",
  content: Buffer,
  attemptToken: string,
  assertActive: () => void,
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(attemptToken)) {
    throw new Error("Research run attempt token is not safe for result staging");
  }
  const path = join(resolve(runDirectory), filename);
  const stagingPath = join(
    resolve(runDirectory),
    `.research-result-stage-${attemptToken}-${randomUUID()}`,
  );
  assertActive();
  const descriptor = openSync(
    stagingPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const created = fstatSync(descriptor);
    if (!created.isFile()) throw new Error("Research result staging path is not a regular file");
    assertActive();
    writeFileSync(descriptor, content);
    fchmodSync(descriptor, 0o400);
    fsyncSync(descriptor);
    const sealed = fstatSync(descriptor);
    if (
      !sealed.isFile()
      || sealed.dev !== created.dev
      || sealed.ino !== created.ino
      || sealed.size !== content.byteLength
      || (sealed.mode & 0o777) !== 0o400
    ) {
      throw new Error("Research result failed immutable verification");
    }
    const identity = { dev: sealed.dev, ino: sealed.ino };
    readImmutableResearchResult(stagingPath, content, identity);
    assertActive();
    let published = false;
    try {
      linkSync(stagingPath, path);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error(`Research result publication failed: ${filename}`);
      }
      readImmutableResearchResult(path, content);
    }
    readImmutableResearchResult(path, content, published ? identity : undefined);
    fsyncDirectory(dirname(path));
    return path;
  } finally {
    closeSync(descriptor);
    try {
      unlinkSync(stagingPath);
    } catch {}
  }
}

export class Worker {
  private readonly adapterRegistry: AdapterRegistry;
  private readonly profileRegistry: ProfileRegistry;
  private readonly profiles: readonly AgentProfile[];
  private readonly pollMs: number;
  private readonly heartbeatMs: number;
  private readonly leaseMs: number;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly runtimeDirectory: string;
  private readonly articleWorkflow: ArticleWorkflow;
  private readonly codingWorktree: CodingWorktree | undefined;
  private readonly gitApplyBindingValidator: Pick<GitApplyBindingValidator, "validate">;
  private readonly gitApplyRecovery: Pick<GitApplyRecovery, "repair">;
  private readonly recoverProcess: (identity: ProcessIdentity) => Promise<ProcessRecoveryOutcome>;
  private readonly onError: ((message: string) => void) | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private activeTick: Promise<boolean> | undefined;
  private activeController: AbortController | undefined;
  private activeWorkItemId: string | undefined;
  private stopping = false;
  private readonly reconciledCodingRuns = new Set<string>();

  constructor(
    private readonly repository: AgentRepository,
    options: WorkerOptions = {},
  ) {
    this.adapterRegistry = options.adapterRegistry
      ?? (options.adapters === undefined ? defaultAdapterRegistry : new AdapterRegistry(options.adapters));
    this.profileRegistry = options.profileRegistry
      ?? (options.profiles === undefined ? defaultProfileRegistry : new ProfileRegistry(options.profiles));
    this.profiles = this.profileRegistry.profiles;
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
      sanitizeForPersistence: (value) => this.repository.sanitizeForPersistence(value),
    });
    this.codingWorktree = options.codingWorktree;
    this.gitApplyBindingValidator = options.gitApplyBindingValidator
      ?? new GitApplyBindingValidator(repository);
    this.gitApplyRecovery = options.gitApplyRecovery ?? new GitApplyRecovery(repository);
    this.recoverProcess = options.recoverProcess ?? terminateOwnedProcessGroup;
    this.onError = options.onError;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("timeoutMs must be a positive integer");
    }
    const runsRoot = join(this.runtimeDirectory, "runs");
    const runsRootExisted = existsSync(runsRoot);
    mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
    chmodSync(runsRoot, 0o700);
    if (!runsRootExisted) fsyncDirectory(dirname(runsRoot));
  }

  private async startInvocation(
    claim: ClaimedRun,
    spec: {
      readonly stageKey: string;
      readonly role: string;
      readonly requiredCapabilities: readonly string[];
      readonly resolvedProfile?: ResolvedAgentProfile;
    },
  ): Promise<{ profile: ResolvedAgentProfile; invocation: AgentInvocationRecord }> {
    const availability = await this.adapterRegistry.availabilitySnapshot(this.profiles);
    try {
      const requestedProfile = this.profiles.find(({ id }) => id === claim.workItem.requested_engine);
      const requiredCapabilities = requestedProfile?.executionLocation === "remote"
        && !spec.requiredCapabilities.includes("background")
        ? [...spec.requiredCapabilities, "background"]
        : spec.requiredCapabilities;
      const profile = spec.resolvedProfile ?? this.profileRegistry.resolve({
        role: spec.role,
        requiredCapabilities,
        classification: claim.workItem.classification ?? "internal",
        requestedEngine: claim.workItem.requested_engine,
      }, availability);
      const invocation = this.repository.startAgentInvocation(
        claim.run.id,
        claim.run.attemptToken,
        {
          workItemId: claim.workItem.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: profile,
        },
      );
      return { profile, invocation };
    } catch (error) {
      if (error instanceof ProfileSelectionError) {
        this.repository.recordRunEvent(
          claim.run.id,
          claim.run.attemptToken,
          "agent.profile_selection_failed",
          {
            stage_key: spec.stageKey,
            role: spec.role,
            code: error.code,
            requested_engine: claim.workItem.requested_engine ?? null,
          },
        );
      }
      throw error;
    }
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
    const pendingInput = this.repository.listHumanGates(workItemId)
      .filter((gate) => gate.status === "pending")
      .at(-1);
    const remoteJobs = this.repository.listRemoteJobs(workItemId)
      .filter(({ terminalAt }) => terminalAt === undefined);
    if (remoteJobs.length > 0) {
      for (const job of remoteJobs) this.repository.requestRemoteCancellation(job.id);
      if (pendingInput !== undefined) {
        this.repository.cancelInputGate(
          pendingInput.id,
          pendingInput.requestHash,
          "remote_cancellation",
          pendingInput.binding,
        );
      }
      const operation = this.activeTick;
      if (operation && this.activeWorkItemId === workItemId) {
        await operation;
      } else {
        await this.runTick();
      }
      return true;
    }
    if (pendingInput !== undefined) {
      this.repository.cancelInputGate(pendingInput.id, pendingInput.requestHash);
      return true;
    }
    const pendingReview = this.repository.listReviews(workItemId)
      .filter((review) => (
        review.status === "pending"
        && (review.action === "agent.plan" || review.action === "agent.output")
      ))
      .at(-1);
    if (pendingReview !== undefined) {
      this.repository.cancelPendingReview(
        pendingReview.id,
        pendingReview.payloadHash,
        undefined,
        pendingReview.binding,
      );
      return true;
    }
    const operation = this.activeTick;
    if (
      operation
      && this.activeWorkItemId === workItemId
      && this.activeController !== undefined
    ) {
      for (let turn = 0; turn < 20; turn += 1) {
        if (this.repository.listAgentInvocations(workItemId).some(({ status }) => status === "running")) break;
        await Promise.resolve();
      }
    }
    if (!this.repository.requestCancellation(workItemId)) return false;
    if (!operation || this.activeWorkItemId !== workItemId || this.activeController === undefined) return true;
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

  private remoteFailureObservation(
    job: RemoteJobRecord,
    error: unknown,
  ): RemoteExecutionObservation {
    const errorSummary = redactedText(
      this.repository,
      error instanceof Error ? error.message : String(error),
      MAX_AGENT_ERROR_LENGTH,
    ) ?? "Remote execution protocol error";
    return {
      remoteJobId: job.providerJobId ?? `invalid-${job.id}`,
      cursor: (job.observationCursor ?? -1) + 1,
      status: "failed",
      result: {
        status: "failed",
        output: "",
        error: "Remote execution protocol error",
        transient: false,
        diagnostics: [errorSummary],
      },
    };
  }

  private async applyRemoteObservation(job: RemoteJobRecord): Promise<boolean> {
    const invocation = this.repository.listAgentInvocations(job.workItemId, job.runId)
      .find(({ id }) => id === job.invocationId);
    if (invocation?.status !== "running") return true;
    const result = job.result ?? (job.status === "failed"
      ? failedAgentResult(job.failureReason ?? "Remote execution failed", false)
      : undefined);
    if (result === undefined) return true;
    if (result.status === "cancelled") {
      const pendingInput = this.repository.listHumanGates(job.workItemId)
        .filter((gate) => gate.runId === job.runId && gate.status === "pending")
        .at(-1);
      if (pendingInput !== undefined) {
        this.repository.cancelInputGate(
          pendingInput.id,
          pendingInput.requestHash,
          "remote_cancellation",
          pendingInput.binding,
        );
        return true;
      }
      const pendingReview = this.repository.listReviews(job.workItemId)
        .filter((review) => review.runId === job.runId && review.status === "pending")
        .at(-1);
      if (pendingReview !== undefined) {
        this.repository.cancelPendingReview(
          pendingReview.id,
          pendingReview.payloadHash,
          "remote_cancellation",
          pendingReview.binding,
        );
        return true;
      }
    }
    let claim: ClaimedRun;
    try {
      claim = this.repository.claimRemoteJobContinuation(job.id, { leaseMs: this.leaseMs });
    } catch (error) {
      if (error instanceof RunAttemptNotActiveError) return false;
      throw error;
    }
    const settledInvocation = this.repository.finishAgentInvocation(
      invocation.id,
      claim.run.id,
      claim.run.attemptToken,
      {
        status: result.status,
        errorSummary: invocationErrorSummary(result),
        result,
      },
    );
    return this.processClaim(claim, {
      reuseDirectory: true,
      recovered: true,
      recoverArticleOutput: false,
      recoveredInvocation: settledInvocation,
    });
  }

  private async processRemoteJob(): Promise<boolean> {
    const now = new Date();
    const reconciled = this.repository.reconcileRemoteJobs(now);
    const reconciledTerminal = reconciled.find(({ terminalAt, invocationId, workItemId, runId }) => (
      terminalAt !== undefined
      && this.repository.listAgentInvocations(workItemId, runId)
        .some(({ id, status }) => id === invocationId && status === "running")
    ));
    if (reconciledTerminal !== undefined) return this.applyRemoteObservation(reconciledTerminal);

    const persistedTerminal = this.repository.listRemoteJobs().find(({ terminalAt, invocationId, workItemId, runId }) => (
      terminalAt !== undefined
      && this.repository.listAgentInvocations(workItemId, runId)
        .some(({ id, status }) => id === invocationId && status === "running")
    ));
    if (persistedTerminal !== undefined) return this.applyRemoteObservation(persistedTerminal);

    const claimed = this.repository.claimDueRemoteJob(now, this.leaseMs);
    if (claimed === undefined) return reconciled.length > 0;
    const invocation = this.repository.listAgentInvocations(claimed.workItemId, claimed.runId)
      .find(({ id }) => id === claimed.invocationId);
    if (claimed.status === "pending_dispatch") {
      const cancelled = this.repository.settleRemoteCancellationBeforeSubmission(claimed.id, now);
      if (cancelled !== undefined) return this.applyRemoteObservation(cancelled);
    }
    if (invocation?.profileSnapshot === undefined) {
      const failed = this.remoteFailureObservation(claimed, "Remote invocation provenance is unavailable");
      const recorded = claimed.status === "pending_dispatch"
        ? this.repository.markRemoteDispatch(claimed.id, failed)
        : this.repository.recordRemoteObservation(claimed.id, failed);
      return this.applyRemoteObservation(recorded);
    }
    let adapter: RemoteAgentAdapter;
    let availability: AdapterAvailability;
    try {
      adapter = this.adapterRegistry.resolveRemote(invocation.profileSnapshot);
      availability = await adapter.availability(invocation.profileSnapshot);
    } catch (error) {
      const attemptAt = new Date();
      this.persistWorkerFailure("remote_adapter_unavailable", error, {
        workItemId: claimed.workItemId,
        runId: claimed.runId,
      });
      const cancelled = claimed.status === "pending_dispatch"
        ? this.repository.settleRemoteCancellationBeforeSubmission(claimed.id, attemptAt)
        : undefined;
      if (cancelled !== undefined) return this.applyRemoteObservation(cancelled);
      const failed = this.repository.recordRemoteAttemptFailure(claimed.id, error, attemptAt);
      return failed.terminalAt === undefined ? true : this.applyRemoteObservation(failed);
    }
    if (availability.status !== "ready") {
      const attemptAt = new Date();
      this.persistWorkerFailure("remote_adapter_unavailable", availability.reason, {
        workItemId: claimed.workItemId,
        runId: claimed.runId,
      });
      const cancelled = claimed.status === "pending_dispatch"
        ? this.repository.settleRemoteCancellationBeforeSubmission(claimed.id, attemptAt)
        : undefined;
      if (cancelled !== undefined) return this.applyRemoteObservation(cancelled);
      const failed = this.repository.recordRemoteAttemptFailure(claimed.id, availability.reason, attemptAt);
      return failed.terminalAt === undefined ? true : this.applyRemoteObservation(failed);
    }

    const actionAt = new Date();
    const current = this.repository.listRemoteJobs(claimed.workItemId)
      .find(({ id }) => id === claimed.id);
    if (current === undefined) throw new Error(`Remote job not found: ${claimed.id}`);
    if (current.terminalAt !== undefined) return this.applyRemoteObservation(current);
    if (current.status === "waiting_for_human" && current.cancellationRequestedAt === undefined) {
      this.repository.markRemoteHeartbeat(current.id, {
        now: actionAt,
        nextAttemptAt: new Date(actionAt.getTime() + this.pollMs).toISOString(),
      });
      return true;
    }

    const actionable = current.status === "pending_dispatch"
      ? this.repository.prepareRemoteSubmission(current.id, actionAt)
      : current;
    if (actionable.terminalAt !== undefined) return this.applyRemoteObservation(actionable);

    let rawObservation: unknown;
    try {
      rawObservation = actionable.status === "pending_dispatch"
        ? await adapter.submitRemote(actionable.request)
        : actionable.cancellationRequestedAt !== undefined
          ? await adapter.cancelRemote({
              remoteJobId: actionable.providerJobId!,
              idempotencyKey: `${actionable.idempotencyKey}:cancel`,
            })
          : await adapter.pollRemote({
              remoteJobId: actionable.providerJobId!,
              cursor: actionable.observationCursor! + 1,
            });
    } catch (error) {
      const observedAt = new Date();
      this.persistWorkerFailure("remote_adapter", error, {
        workItemId: claimed.workItemId,
        runId: claimed.runId,
      });
      if (error instanceof Error && /remote execution observation/i.test(error.message)) {
        const failed = this.remoteFailureObservation(actionable, error);
        const recorded = actionable.status === "pending_dispatch"
          ? this.repository.markRemoteDispatch(actionable.id, failed, { now: observedAt })
          : this.repository.recordRemoteObservation(actionable.id, failed, { now: observedAt });
        return this.applyRemoteObservation(recorded);
      }
      const failed = this.repository.recordRemoteAttemptFailure(actionable.id, error, observedAt);
      return failed.terminalAt === undefined ? true : this.applyRemoteObservation(failed);
    }

    const observedAt = new Date();
    let observation: RemoteExecutionObservation;
    try {
      observation = parseRemoteExecutionObservation(rawObservation);
    } catch (error) {
      const failed = this.remoteFailureObservation(actionable, error);
      const recorded = actionable.status === "pending_dispatch"
        ? this.repository.markRemoteDispatch(actionable.id, failed, { now: observedAt })
        : this.repository.recordRemoteObservation(actionable.id, failed, { now: observedAt });
      return this.applyRemoteObservation(recorded);
    }

    let recorded: RemoteJobRecord;
    try {
      const options = {
        now: observedAt,
        nextAttemptAt: observedAt.toISOString(),
      };
      recorded = actionable.status === "pending_dispatch"
        ? this.repository.markRemoteDispatch(actionable.id, observation, options)
        : this.repository.recordRemoteObservation(actionable.id, observation, options);
    } catch (error) {
      const failed = this.remoteFailureObservation(actionable, error);
      recorded = actionable.status === "pending_dispatch"
        ? this.repository.markRemoteDispatch(actionable.id, failed, { now: observedAt })
        : this.repository.recordRemoteObservation(actionable.id, failed, { now: observedAt });
    }
    if (recorded.cancellationRequestedAt !== undefined && recorded.terminalAt === undefined) {
      let rawCancellation: unknown;
      try {
        rawCancellation = await adapter.cancelRemote({
          remoteJobId: recorded.providerJobId!,
          idempotencyKey: `${recorded.idempotencyKey}:cancel`,
        });
      } catch (error) {
        this.persistWorkerFailure("remote_cancel", error, {
          workItemId: recorded.workItemId,
          runId: recorded.runId,
        });
        const failed = this.repository.recordRemoteAttemptFailure(recorded.id, error, new Date());
        return failed.terminalAt === undefined ? true : this.applyRemoteObservation(failed);
      }
      const cancelledAt = new Date();
      try {
        recorded = this.repository.recordRemoteObservation(
          recorded.id,
          parseRemoteExecutionObservation(rawCancellation),
          { now: cancelledAt },
        );
      } catch (error) {
        recorded = this.repository.recordRemoteObservation(
          recorded.id,
          this.remoteFailureObservation(recorded, error),
          { now: cancelledAt },
        );
      }
    }
    if (
      recorded.status === "queued"
      || recorded.status === "running"
      || recorded.status === "pending_dispatch"
    ) return true;
    return this.applyRemoteObservation(recorded);
  }

  private async processNext(): Promise<boolean> {
    if (await this.reconcileCodingRecovery()) return true;
    if (await this.processRemoteJob()) return true;
    let resumedClaim: ClaimedRun | undefined;
    let recoveredInvocation: AgentInvocationRecord | undefined;
    let recoveredArticleOutput = false;
    let recoveredPlanReview = false;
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
        this.repository.recoverOpenAgentInvocation(
          claimedRun.id,
          recoveryClaim.recoveryToken,
          claimedRun.status === "cancelling"
            ? { status: "cancelled", errorSummary: "Cancellation requested" }
            : { status: "failed", errorSummary: "Agent invocation interrupted before recovery" },
        );
        const activeAgentStages = new Set(this.repository.listRunStages(claimedRun.id)
          .filter((stage) => stage.status === "running" || stage.status === "retrying")
          .map(({ stageKey }) => stageKey));
        const deliberateRecoveryStageKey = claimedRun.resolvedMode === "deliberate"
          ? [...activeAgentStages].find((stageKey) => stageKey === "plan" || stageKey === "synthesis")
          : undefined;
        const gates = this.repository.listHumanGates(claimedRun.workItemId)
          .filter((gate) => gate.runId === claimedRun.id);
        const invocationHistory = this.repository.listAgentInvocations(
          claimedRun.workItemId,
          claimedRun.id,
        );
        const checkpointApplied = (invocation: AgentInvocationRecord): boolean => {
          if (invocation.result?.status !== "needs_input") return false;
          const checkpointOrdinal = invocationHistory.filter((candidate) => (
            candidate.stageKey === invocation.stageKey
            && candidate.sequence <= invocation.sequence
            && candidate.resultStatus === "needs_input"
          )).length;
          const appliedGates = gates.filter(({ stageKey }) => stageKey === invocation.stageKey).length;
          return appliedGates >= checkpointOrdinal;
        };
        const checkpoint = invocationHistory
          .filter((invocation) => (
            invocation.status === "finished"
            && invocation.result !== undefined
            && !checkpointApplied(invocation)
            && activeAgentStages.has(invocation.stageKey)
          ))
          .at(-1);
        let inputContinuation = false;
        try {
          inputContinuation = this.repository.listHumanGates(claimedRun.workItemId)
            .some((gate) => gate.runId === claimedRun.id);
        } catch {
          this.repository.recoverStaleRun(
            claimedRun.id,
            recoveryClaim.recoveryToken,
            "unverified",
            new Date(),
            recoveryIdentity,
          );
          continue;
        }
        if (
          (
            (
              claimedRun.workflowId !== undefined
              && claimedRun.workflowVersion !== undefined
              && workflowDefinition(claimedRun.workflowId, claimedRun.workflowVersion) !== undefined
            )
            || inputContinuation
            || checkpoint !== undefined
            || this.repository.listRunStages(claimedRun.id).some((stage) => (
              stage.stageKey === "execute" && stage.kind === "agent"
            ))
          )
          && claimedRun.status !== "cancelling"
          && outcome !== "unverified"
        ) {
          try {
            const runDirectory = join(this.runtimeDirectory, "runs", claimedRun.id);
            const preserveArticleOutput = this.repository
              .getWorkItem(claimedRun.workItemId)?.workflow === "article"
              && completedArticleOutputCheckpoint(
                this.repository,
                claimedRun.workItemId,
                claimedRun.id,
                runDirectory,
              );
            prepareRecoveredRunDirectory(
              this.runtimeDirectory,
              claimedRun.id,
              preserveArticleOutput,
            );
            const recoveredWorkItem = this.repository.getWorkItem(claimedRun.workItemId);
            const recoveredResearchContext = recoveredWorkItem?.workflow === "research"
              && this.repository.listRunStages(claimedRun.id).some((stage) => (
                stage.stageKey === "prepare"
                && (stage.status === "running" || stage.status === "retrying")
              ))
              && existsSync(join(runDirectory, "research-context-manifest.json"));
            if (recoveredResearchContext) {
              loadResearchContext(recoveredWorkItem, runDirectory);
            }
            const recoveredWorkflowPackContext = recoveredWorkItem !== undefined
              && claimedRun.workflowId === recoveredWorkItem.workflow
              && recoveredWorkItem.workflow !== "article"
              && workflowPackForDefinition(claimedRun.workflowId, claimedRun.workflowVersion) !== undefined
              && this.repository.listRunStages(claimedRun.id).some((stage) => (
                stage.stageKey === "prepare"
                && (stage.status === "running" || stage.status === "retrying")
              ))
              && existsSync(join(runDirectory, "workflow-pack-context.json"));
            if (recoveredWorkflowPackContext) {
              const contextPath = join(runDirectory, "workflow-pack-context.json");
              const contextArtifacts = this.repository.listArtifacts(recoveredWorkItem!.id)
                .filter((artifact) => (
                  artifact.runId === claimedRun.id
                  && artifact.kind === "workflow.pack_context"
                  && artifact.path === contextPath
                ));
              if (contextArtifacts.length > 1) {
                throw new Error("Workflow pack context artifact checkpoint is ambiguous");
              }
              loadWorkflowPackContext(
                recoveredWorkItem!,
                runDirectory,
                contextArtifacts.length === 1 ? this.repository : undefined,
              );
            }
            if (
              recoveredWorkItem !== undefined
              && claimedRun.workflowId !== undefined
              && claimedRun.workflowVersion !== undefined
              && workflowDefinition(claimedRun.workflowId, claimedRun.workflowVersion) !== undefined
              && claimedRun.policySnapshot !== undefined
              && recoverPlanningCheckpoint(
                this.repository,
                { run: claimedRun, workItem: recoveredWorkItem },
                runDirectory,
              )
            ) {
              recoveredPlanReview = true;
              break;
            }
            const recovered = this.repository.resumeRecoveredStagedRun(
              claimedRun.id,
              recoveryClaim.recoveryToken,
              outcome,
              new Date(),
              recoveryIdentity,
              checkpoint?.stageKey
                ?? deliberateRecoveryStageKey
                ?? (recoveredResearchContext ? "prepare" : undefined),
            );
            if (recovered.kind === "resumed") {
              resumedClaim = recovered.claim;
              recoveredInvocation = claimedRun.resolvedMode === "deliberate"
                && (checkpoint?.role === "planner" || checkpoint?.role === "synthesizer")
                ? undefined
                : checkpoint;
              recoveredArticleOutput = preserveArticleOutput;
              break;
            }
          } catch (error) {
            this.repository.recoverStaleRun(
              claimedRun.id,
              recoveryClaim.recoveryToken,
              error instanceof RunAttemptNotActiveError ? outcome : "unverified",
              new Date(),
              recoveryIdentity,
            );
          }
        } else {
          this.repository.recoverStaleRun(
            claimedRun.id,
            recoveryClaim.recoveryToken,
            outcome,
            new Date(),
            recoveryIdentity,
          );
        }
      } catch (error) {
        if (!(error instanceof RunAttemptNotActiveError)) throw error;
      }
    }
    if (recoveredPlanReview) return true;
    if (this.stopping && resumedClaim === undefined) return false;
    const inputContinuedClaim = resumedClaim === undefined
      ? this.repository.claimInputContinuation({ leaseMs: this.leaseMs })
      : undefined;
    const planContinuedClaim = resumedClaim === undefined && inputContinuedClaim === undefined
      ? this.repository.claimPlanContinuation({ leaseMs: this.leaseMs })
      : undefined;
    const claim = resumedClaim
      ?? inputContinuedClaim
      ?? planContinuedClaim
      ?? this.repository.claimNext({ leaseMs: this.leaseMs });
    if (!claim) return false;
    if (this.stopping) {
      try {
        this.repository.interruptRun(claim.run.id, claim.run.attemptToken);
      } catch (error) {
        if (!(error instanceof RunAttemptNotActiveError)) throw error;
      }
      return true;
    }
    const interactionGate = resumedClaim === undefined && inputContinuedClaim === undefined
      ? undefined
      : this.repository.listHumanGates(claim.workItem.id)
          .filter((gate) => gate.runId === claim.run.id && gate.status === "responded")
          .at(-1);
    if (inputContinuedClaim !== undefined && interactionGate === undefined) {
      throw new Error("Continued run has no responded input gate");
    }
    const recoveredWaitingForInput = resumedClaim !== undefined
      && this.repository.listRunStages(claim.run.id)
        .some((stage) => stage.stageKey === "execute" && stage.status === "waiting_for_human");
    if (recoveredWaitingForInput && interactionGate === undefined) {
      throw new Error("Recovered continuation has no responded input gate");
    }
    return this.processClaim(claim, {
      reuseDirectory: resumedClaim !== undefined
        || inputContinuedClaim !== undefined
        || planContinuedClaim !== undefined,
      recovered: resumedClaim !== undefined,
      recoverArticleOutput: recoveredArticleOutput,
      recoveredInvocation,
      interactionGateId: interactionGate?.id,
      continuationGateId: inputContinuedClaim !== undefined || recoveredWaitingForInput
        ? interactionGate?.id
        : undefined,
    });
  }

  private async reconcileCodingRecovery(): Promise<boolean> {
    for (const claim of this.repository.listGitApplyMutationClaims()) {
      if (this.reconciledCodingRuns.has(claim.reviewId)) continue;
      if (claim.mutationStartedAt === undefined) {
        if (Date.now() - Date.parse(claim.claimedAt) < this.timeoutMs) continue;
        const review = this.repository.getReview(claim.reviewId);
        try {
          if (review === undefined) throw new Error("Git apply recovery review is missing");
          const validated = await this.gitApplyBindingValidator.validate({
            reviewId: claim.reviewId,
            payloadHash: review.payloadHash,
            claimToken: claim.token,
            mutationStarted: false,
            primary: "base",
          });
          this.repository.releaseGitApplyMutationClaim(
            claim.reviewId,
            review.payloadHash,
            claim.token,
            validated.databaseSnapshot,
          );
          return true;
        } catch (error) {
          this.reconciledCodingRuns.add(claim.reviewId);
          this.persistWorkerFailure("git.apply.claim_recovery", error, {
            workItemId: review?.workItemId,
            runId: review?.runId,
          });
          return true;
        }
      }

      this.reconciledCodingRuns.add(claim.reviewId);
      const review = this.repository.getReview(claim.reviewId);
      try {
        if (review === undefined) throw new Error("Git apply recovery review is missing");
        let validated;
        try {
          validated = await this.gitApplyBindingValidator.validate({
            reviewId: claim.reviewId,
            payloadHash: review.payloadHash,
            claimToken: claim.token,
            mutationStarted: true,
            primary: "result",
          });
        } catch {
          validated = await this.gitApplyRecovery.repair({
            reviewId: claim.reviewId,
            payloadHash: review.payloadHash,
            claimToken: claim.token,
          });
        }
        this.repository.settleGitApplyReview(
          validated.review.id,
          validated.review.payloadHash,
          claim.token,
          validated.databaseSnapshot,
          "startup-recovery",
          validated.review.binding,
        );
        try {
          await this.codingWorktree?.retireApplied({ runId: validated.review.runId });
        } catch (error) {
          this.persistWorkerFailure("git.apply.retire_recovery", error, {
            workItemId: validated.review.workItemId,
            runId: validated.review.runId,
          });
        }
      } catch (error) {
        this.persistWorkerFailure("git.apply.mutation_recovery", error, {
          workItemId: review?.workItemId,
          runId: review?.runId,
        });
      }
      return true;
    }

    if (this.codingWorktree !== undefined) {
      const applied = this.repository.listAppliedCodingWorkspaces()
        .find((workspace) => !this.reconciledCodingRuns.has(workspace.runId));
      if (applied !== undefined) {
        this.reconciledCodingRuns.add(applied.runId);
        try {
          await this.codingWorktree.retireApplied({ runId: applied.runId });
        } catch (error) {
          this.persistWorkerFailure("git.apply.retire_recovery", error, {
            workItemId: applied.workItemId,
            runId: applied.runId,
          });
        }
        return true;
      }
    }
    return false;
  }

  private async processClaim(
    claim: ClaimedRun,
    options: {
      reuseDirectory: boolean;
      recovered: boolean;
      recoverArticleOutput: boolean;
      recoveredInvocation?: AgentInvocationRecord;
      interactionGateId?: string;
      continuationGateId?: string;
    },
  ): Promise<boolean> {
    const { runDirectory, homeDirectory } = options.reuseDirectory
      ? reuseRunDirectory(this.runtimeDirectory, claim.run.id)
      : createRunDirectory(this.runtimeDirectory, claim.run.id);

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

    const idempotentArticleRecovery = options.recovered
      && claim.workItem.workflow === "article";
    const recorder = {
      assertActive: () => {
        this.repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
      },
      event: (type: string, data: unknown) => {
        if (idempotentArticleRecovery) {
          const sanitized = this.repository.sanitizeForPersistence(data);
          const candidate = type === "obsidian.file_published"
            ? withoutOutcome(sanitized)
            : sanitized;
          const existing = this.repository.events(claim.workItem.id).some((event) => (
            event.runId === claim.run.id
            && event.type === type
            && JSON.stringify(type === "obsidian.file_published"
              ? withoutOutcome(event.data)
              : event.data) === JSON.stringify(candidate)
          ));
          if (existing) {
            this.repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
            return;
          }
        }
        this.repository.recordRunEvent(claim.run.id, claim.run.attemptToken, type, data);
      },
      artifact: (input: Parameters<AgentRepository["recordRunArtifact"]>[2]) => {
        if (idempotentArticleRecovery) {
          const kind = String(this.repository.sanitizeForPersistence(input.kind));
          const path = String(this.repository.sanitizeForPersistence(input.path));
          const matches = this.repository.listArtifacts(claim.workItem.id).filter((artifact) => (
            artifact.runId === claim.run.id && artifact.kind === kind && artifact.path === path
          ));
          if (matches.length > 1) {
            throw new Error("Recovered Article run has duplicate artifact checkpoints");
          }
          const existing = matches[0];
          if (existing !== undefined) {
            const metadata = input.metadata === undefined
              ? undefined
              : this.repository.sanitizeForPersistence(input.metadata);
            const expectedMetadata = kind === "obsidian.markdown"
              ? withoutOutcome(metadata)
              : metadata;
            const actualMetadata = kind === "obsidian.markdown"
              ? withoutOutcome(existing.metadata)
              : existing.metadata;
            if (JSON.stringify(actualMetadata) !== JSON.stringify(expectedMetadata)) {
              throw new Error("Recovered Article artifact checkpoint metadata does not match");
            }
            this.repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
            return existing;
          }
        }
        return this.repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, input);
      },
    };
    let result: AgentResult | undefined;
    let waitingForPlanReview = false;
    let prepared: PreparedArticleWorkflow | undefined;
    let researchContext: ResearchContextPack | undefined;
    let workflowContextPack: WorkflowPackContext | undefined;
    let articleResult: CompletedArticleWorkflow | undefined;
    let preparationInput: FinishRunInput | undefined;
    let remoteDeferred = false;
    let recoveredInvocation = options.recoveredInvocation;
    let researchExecutionInvocationId: string | undefined;
    let workflowPackExecutionInvocationId: string | undefined;
    let codingWorkspace: CodingWorkspaceRecord | undefined;
    const activeWorkflowPack = claim.run.workflowId === claim.workItem.workflow
      ? workflowPackForDefinition(claim.run.workflowId, claim.run.workflowVersion)
      : undefined;
    try {
      if (claim.workItem.workflow === "article") {
        try {
          let continuationPrompt: string | undefined;
          if (options.interactionGateId !== undefined) {
            try {
              continuationPrompt = buildInvocationContext({
                workItem: claim.workItem,
                humanGates: this.repository.listHumanGates(claim.workItem.id)
                  .filter((gate) => gate.runId === claim.run.id),
                currentObjective: "Continue the interrupted execution stage.",
                includeResultEnvelope: false,
              });
            } catch (error) {
              throw new ArticleWorkflowBlockedError(
                error instanceof Error ? error.message : String(error),
              );
            }
          }
          const recordedContext = this.repository.listArtifacts(claim.workItem.id)
            .some((artifact) => artifact.runId === claim.run.id && artifact.kind === "article.context");
          prepared = this.articleWorkflow.prepare(claim.workItem, runDirectory, recorder, {
            snapshot: options.interactionGateId !== undefined || recordedContext
              ? "required"
              : options.reuseDirectory
                ? "if_present"
                : "new",
            continuationPrompt,
            workflowPackContractHash: activeWorkflowPack?.workflowId === "article"
              ? activeWorkflowPack.contractHash
              : undefined,
            resultContractVersion: activeWorkflowPack?.workflowId === "article"
              ? activeWorkflowPack.resultContractVersion
              : undefined,
            resultContractFingerprint: activeWorkflowPack?.workflowId === "article"
              ? activeWorkflowPack.resultContractFingerprint
              : undefined,
          });
          prepared = {
            ...prepared,
            prompt: String(this.repository.sanitizeForPersistence(prepared.prompt)),
          };
          const contextArtifacts = this.repository.listArtifacts(claim.workItem.id).filter((artifact) => (
            artifact.runId === claim.run.id
            && artifact.kind === "article.context"
            && artifact.path === prepared!.context.manifestPath
          ));
          if (contextArtifacts.length > 1) {
            throw new ArticleWorkflowBlockedError("Article context artifact checkpoint is ambiguous");
          }
          if (contextArtifacts.length === 0) {
            recorder.artifact({
              kind: "article.context",
              path: prepared.context.manifestPath,
              metadata: {
                label: "Article context",
                media_type: "application/json",
                sha256: prepared.context.manifestSha256,
                selected_paths: prepared.context.selectedPaths,
                total_bytes: prepared.context.totalBytes,
                ...(activeWorkflowPack?.workflowId !== "article" ? {} : {
                  workflow_pack_contract_sha256: activeWorkflowPack.contractHash,
                  result_contract_version: activeWorkflowPack.resultContractVersion,
                  result_contract_sha256: activeWorkflowPack.resultContractFingerprint,
                }),
              },
            });
          } else {
            const metadata = jsonRecord(contextArtifacts[0]!.metadata);
            if (
              metadata?.sha256 !== prepared.context.manifestSha256
              || metadata.total_bytes !== prepared.context.totalBytes
              || JSON.stringify(metadata.selected_paths) !== JSON.stringify(prepared.context.selectedPaths)
              || activeWorkflowPack?.workflowId === "article" && (
                metadata.workflow_pack_contract_sha256 !== activeWorkflowPack.contractHash
                || metadata.result_contract_version !== activeWorkflowPack.resultContractVersion
                || metadata.result_contract_sha256 !== activeWorkflowPack.resultContractFingerprint
              )
            ) {
              throw new ArticleWorkflowBlockedError(
                "Article context artifact checkpoint does not match the immutable context",
              );
            }
          }
          if (!this.repository.events(claim.workItem.id).some((event) => (
            event.runId === claim.run.id && event.type === "article.context_selected"
          ))) {
            recorder.event("article.context_selected", {
              selected_paths: prepared.context.selectedPaths,
              total_bytes: prepared.context.totalBytes,
            });
          }
          const articleContractHash = activeWorkflowPack?.workflowId === "article"
            ? activeWorkflowPack.contractHash
            : undefined;
          if (
            articleContractHash !== undefined
            && (options.recovered || options.reuseDirectory || options.interactionGateId !== undefined)
          ) {
            for (const invocation of this.repository.listAgentInvocations(
              claim.workItem.id,
              claim.run.id,
            ).filter((candidate) => candidate.stageKey === "execute" && candidate.status === "finished")) {
              this.articleWorkflow.validateFrozenProviderPrompt(
                runDirectory,
                articleContractHash,
                invocation.id,
              );
            }
          }
          if (options.recoverArticleOutput) {
            const recoveredResult = recoveredArticleResult(
              this.repository,
              claim.workItem.id,
              claim.run.id,
              runDirectory,
              this.maxOutputBytes,
            );
            if (claim.run.workflowVersion === undefined) result = recoveredResult;
          }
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
        const versionedStagedWorkflow = claim.run.workflowId === claim.workItem.workflow
          && claim.run.workflowVersion !== undefined
          && workflowDefinition(claim.run.workflowId, claim.run.workflowVersion) !== undefined;
        const versionedPolicyWorkflow = versionedStagedWorkflow
          && claim.run.resolvedMode !== undefined
          && claim.run.policySnapshot !== undefined;
        let invocationPrompt: string | undefined;
        try {
          invocationPrompt = versionedPolicyWorkflow
            ? undefined
            : claim.workItem.workflow === "article"
            ? undefined
            : buildInvocationContext({
                workItem: claim.workItem,
                humanGates: options.interactionGateId === undefined
                  ? []
                  : this.repository.listHumanGates(claim.workItem.id)
                      .filter((gate) => gate.runId === claim.run.id),
                currentObjective: options.interactionGateId === undefined
                  ? "Complete the requested work."
                  : "Continue the interrupted execution stage.",
              });
        } catch (error) {
          result = failedAgentResult(error, false);
        }
        if (result === undefined) {
          try {
            const startProfileAdapter = async (
              prompt: string,
              profile: ResolvedAgentProfile | undefined,
              invocation: AgentInvocationRecord | undefined,
            ): Promise<AgentResult> => {
              if (profile === undefined || invocation === undefined) {
                throw new Error("Recorded agent invocation is required before adapter launch");
              }
              const isCodingExecution = activeWorkflowPack?.workflowId === "coding"
                && invocation.stageKey === "execute";
              const usesCodingCursorLane = profile.profile.id === "cursor_local"
                && isCodingExecution
                && activeWorkflowPack.definitionVersion === "4.0.0";
              const prepareCodingWorkspace = async (): Promise<CodingWorkspaceRecord> => {
                if (this.codingWorktree === undefined) throw new Error("Coding worktree service is unavailable");
                const payload = jsonRecord(claim.workItem.payload);
                const repositoryId = payload?.repository_id;
                const baseRef = payload?.base_ref;
                if (typeof repositoryId !== "string" || typeof baseRef !== "string") {
                  throw new Error("Coding execution coordinates are invalid");
                }
                const registered = this.repository.getRegisteredRepository(repositoryId);
                if (registered === undefined) throw new Error(`Registered repository not found: ${repositoryId}`);
                return this.codingWorktree.prepare({
                  workItemId: claim.workItem.id,
                  runId: claim.run.id,
                  repository: registered,
                  baseRef,
                  runDirectory,
                });
              };
              if (invocation.status === "finished") {
                if (invocation.result === undefined) {
                  throw new Error("Recovered agent invocation has no result checkpoint");
                }
                if (usesCodingCursorLane && invocation.result.status === "completed") {
                  if (this.repository.getCodingWorkspaceByRun(claim.run.id) === undefined) {
                    throw new Error("Completed coding invocation has no durable workspace");
                  }
                  codingWorkspace = await prepareCodingWorkspace();
                }
                if (claim.workItem.workflow === "research" && invocation.stageKey === "execute") {
                  researchExecutionInvocationId = invocation.id;
                }
                if (activeWorkflowPack?.workflowId === "article" && invocation.stageKey === "execute") {
                  this.articleWorkflow.validateFrozenProviderPrompt(
                    runDirectory,
                    activeWorkflowPack.contractHash,
                    invocation.id,
                  );
                }
                if (activeWorkflowPack !== undefined && invocation.stageKey === "execute") {
                  workflowPackExecutionInvocationId = invocation.id;
                }
                return invocation.result;
              }
              if (activeWorkflowPack?.workflowId === "article") {
                this.articleWorkflow.freezeProviderPrompt(
                  runDirectory,
                  prompt,
                  activeWorkflowPack.contractHash,
                  invocation.id,
                );
              }
              const usesGeneralCursorLane = profile.profile.id === "cursor_local"
                && !isCodingExecution;
              let cursorInvocationPackage: PreparedInvocationPackage | undefined;
              if (usesGeneralCursorLane) {
                const rolePrompt = invocation.role === "planner"
                  ? activeWorkflowPack?.rolePrompts.planner
                  : invocation.role === "executor"
                    ? activeWorkflowPack?.rolePrompts.executor
                    : undefined;
                cursorInvocationPackage = prepareInvocationPackage({
                  runDirectory,
                  invocationId: invocation.id,
                  prompt,
                  workflowId: claim.run.workflowId ?? claim.workItem.workflow,
                  workflowVersion: claim.run.workflowVersion ?? "unversioned",
                  packContractSha256: activeWorkflowPack?.contractHash ?? null,
                  resultContractSha256: activeWorkflowPack?.resultContractFingerprint ?? null,
                  selectedSkills: rolePrompt === undefined || activeWorkflowPack === undefined
                    ? []
                    : [{
                        id: activeWorkflowPack.workflowId,
                        version: activeWorkflowPack.definitionVersion,
                        instructions: rolePrompt,
                      }],
                  selectedPreferences: [],
                  approvalConstraints: activeWorkflowPack?.protectedActions ?? [],
                });
                this.repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
                  kind: "agent.invocation_package",
                  path: cursorInvocationPackage.manifestPath,
                  metadata: {
                    invocation_id: invocation.id,
                    bytes: cursorInvocationPackage.storedBytes,
                    sha256: cursorInvocationPackage.manifestSha256,
                    prompt_sha256: cursorInvocationPackage.manifest.prompt_sha256,
                    pack_contract_sha256: cursorInvocationPackage.manifest.pack_contract_sha256,
                    result_contract_sha256: cursorInvocationPackage.manifest.result_contract_sha256,
                    preference_hashes: cursorInvocationPackage.manifest.preference_hashes,
                    skill_hashes: cursorInvocationPackage.manifest.skill_hashes,
                  },
                });
              }
              let codingPreparationError: unknown;
              if (usesCodingCursorLane && !controller.signal.aborted) {
                try {
                  codingWorkspace = await prepareCodingWorkspace();
                  if (codingWorkspace.status !== "prepared") {
                    throw new Error("Unfinished coding invocation cannot use a finalized workspace");
                  }
                } catch (error) {
                  const persistedWorkspace = this.repository.getCodingWorkspaceByRun(claim.run.id);
                  if (persistedWorkspace?.status === "prepared") {
                    this.repository.settleCodingWorkspace(claim.run.id, { status: "blocked" });
                  }
                  codingPreparationError = error;
                }
              }
              const request: AgentRequest = {
                prompt: cursorInvocationPackage?.manifest.prompt ?? prompt,
                cwd: usesCodingCursorLane
                  ? codingWorkspace?.worktreePath ?? runDirectory
                  : cursorInvocationPackage?.workspacePath ?? runDirectory,
                ...(!usesCodingCursorLane || codingWorkspace === undefined ? {} : { allowWorkspaceWrites: true }),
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
              let invocationResult: AgentResult;
              try {
                if (controller.signal.aborted) {
                  invocationResult = { status: "cancelled", output: "" };
                } else if (codingPreparationError !== undefined) {
                  invocationResult = failedAgentResult(codingPreparationError, false);
                } else {
                  const adapter = this.adapterRegistry.resolve(profile.profile);
                  if (profile.profile.executionLocation === "remote") {
                    const remoteAdapter = this.adapterRegistry.resolveRemote(profile.profile);
                    const idempotencyKey = `remote:${invocation.id}`;
                    const remoteJob = this.repository.createOrGetRemoteJob({
                      invocationId: invocation.id,
                      idempotencyKey,
                      request: {
                        idempotencyKey,
                        prompt: request.prompt,
                        cwd: request.cwd,
                        homeDirectory: request.homeDirectory,
                        timeoutMs: request.timeoutMs,
                        maxOutputBytes: request.maxOutputBytes,
                      },
                    });
                    const claimedRemoteJob = this.repository.claimDueRemoteJob(new Date(), this.leaseMs);
                    if (claimedRemoteJob?.id !== remoteJob.id) {
                      throw new Error("Remote dispatch could not claim its persisted request");
                    }
                    if (claimedRemoteJob.cancellationRequestedAt !== undefined) {
                      const cancelled = this.repository.cancelRemoteJobBeforeDispatch(claimedRemoteJob.id);
                      invocationResult = cancelled.result!;
                      const settledInvocation = this.repository.finishAgentInvocation(
                        invocation.id,
                        claim.run.id,
                        claim.run.attemptToken,
                        {
                          status: invocationResult.status,
                          errorSummary: invocationErrorSummary(invocationResult),
                          result: invocationResult,
                        },
                      );
                      if (settledInvocation.result === undefined) {
                        throw new Error("Settled remote invocation has no result checkpoint");
                      }
                      return settledInvocation.result;
                    }
                    const submission = this.repository.prepareRemoteSubmission(claimedRemoteJob.id);
                    if (submission.terminalAt !== undefined) {
                      invocationResult = submission.result!;
                      const settledInvocation = this.repository.finishAgentInvocation(
                        invocation.id,
                        claim.run.id,
                        claim.run.attemptToken,
                        {
                          status: invocationResult.status,
                          errorSummary: invocationErrorSummary(invocationResult),
                          result: invocationResult,
                        },
                      );
                      if (settledInvocation.result === undefined) {
                        throw new Error("Settled remote invocation has no result checkpoint");
                      }
                      return settledInvocation.result;
                    }
                    let rawObservation: unknown;
                    try {
                      rawObservation = await remoteAdapter.submitRemote(submission.request);
                    } catch (error) {
                      this.persistWorkerFailure("remote_submit", error, {
                        workItemId: claim.workItem.id,
                        runId: claim.run.id,
                      });
                      this.repository.recordRemoteAttemptFailure(remoteJob.id, error);
                      this.repository.pauseRunForRemoteJob(
                        remoteJob.id,
                        claim.run.id,
                        claim.run.attemptToken,
                      );
                      remoteDeferred = true;
                      throw new RemoteExecutionDeferredError();
                    }
                    let observation: RemoteExecutionObservation;
                    try {
                      observation = parseRemoteExecutionObservation(rawObservation);
                    } catch (error) {
                      const recorded = this.repository.markRemoteDispatch(
                        remoteJob.id,
                        this.remoteFailureObservation(remoteJob, error),
                      );
                      invocationResult = recorded.result!;
                      const settledInvocation = this.repository.finishAgentInvocation(
                        invocation.id,
                        claim.run.id,
                        claim.run.attemptToken,
                        {
                          status: invocationResult.status,
                          errorSummary: invocationErrorSummary(invocationResult),
                          result: invocationResult,
                        },
                      );
                      if (settledInvocation.result === undefined) {
                        throw new Error("Settled remote invocation has no result checkpoint");
                      }
                      return settledInvocation.result;
                    }
                    let recorded: RemoteJobRecord;
                    try {
                      recorded = this.repository.markRemoteDispatch(remoteJob.id, observation, {
                        nextAttemptAt: new Date().toISOString(),
                      });
                    } catch (error) {
                      recorded = this.repository.markRemoteDispatch(
                        remoteJob.id,
                        this.remoteFailureObservation(remoteJob, error),
                      );
                    }
                    if (recorded.cancellationRequestedAt !== undefined && recorded.terminalAt === undefined) {
                      let rawCancellation: unknown;
                      try {
                        rawCancellation = await remoteAdapter.cancelRemote({
                          remoteJobId: recorded.providerJobId!,
                          idempotencyKey: `${recorded.idempotencyKey}:cancel`,
                        });
                      } catch (error) {
                        this.persistWorkerFailure("remote_cancel", error, {
                          workItemId: claim.workItem.id,
                          runId: claim.run.id,
                        });
                        this.repository.pauseRunForRemoteJob(
                          recorded.id,
                          claim.run.id,
                          claim.run.attemptToken,
                        );
                        remoteDeferred = true;
                        throw new RemoteExecutionDeferredError();
                      }
                      let cancelled: RemoteExecutionObservation;
                      try {
                        cancelled = parseRemoteExecutionObservation(rawCancellation);
                        recorded = this.repository.recordRemoteObservation(recorded.id, cancelled);
                      } catch (error) {
                        recorded = this.repository.recordRemoteObservation(
                          recorded.id,
                          this.remoteFailureObservation(recorded, error),
                        );
                      }
                    }
                    if (recorded.result === undefined) {
                      this.repository.pauseRunForRemoteJob(
                        recorded.id,
                        claim.run.id,
                        claim.run.attemptToken,
                      );
                      remoteDeferred = true;
                      throw new RemoteExecutionDeferredError();
                    }
                    invocationResult = recorded.result;
                  } else {
                    invocationResult = normalizedAgentResult(await adapter.start(
                      request,
                      controller.signal,
                      profile,
                    ));
                  }
                }
              } catch (error) {
                if (error instanceof RemoteExecutionDeferredError) throw error;
                invocationResult = failedAgentResult(error, true);
              }
              if (cursorInvocationPackage !== undefined) {
                try {
                  verifyInvocationPackage(cursorInvocationPackage);
                  const artifacts = collectInvocationWorkspaceArtifacts({
                    runDirectory,
                    invocationId: invocation.id,
                    workspacePath: cursorInvocationPackage.workspacePath,
                    sanitizeForPersistence: (value) => this.repository.sanitizeForPersistence(value),
                  });
                  for (const artifact of artifacts) {
                    this.repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, artifact);
                  }
                } catch (error) {
                  invocationResult = failedAgentResult(error, false);
                }
              }
              if (activeWorkflowPack?.workflowId === "article") {
                invocationResult = normalizedAgentResult(
                  this.repository.sanitizeForPersistence(invocationResult),
                );
              }
              if (
                activeWorkflowPack !== undefined
                && activeWorkflowPack.workflowId !== "article"
                && invocation.stageKey === "execute"
                && invocationResult.status === "completed"
              ) {
                try {
                  const rawOutput = JSON.parse(invocationResult.output);
                  const persistedOutput = JSON.stringify(this.repository.sanitizeForPersistence(rawOutput));
                  parseWorkflowPackResult(activeWorkflowPack, persistedOutput);
                  invocationResult = { ...invocationResult, output: persistedOutput };
                } catch (error) {
                  invocationResult = failedAgentResult(error, false);
                }
              }
              const settledInvocation = this.repository.finishAgentInvocation(
                invocation.id,
                claim.run.id,
                claim.run.attemptToken,
                {
                  status: invocationResult.status,
                  errorSummary: invocationErrorSummary(invocationResult),
                  result: invocationResult,
                },
              );
              if (settledInvocation.result === undefined) {
                throw new Error("Settled agent invocation has no result checkpoint");
              }
              const usageExhaustedInvocations = this.repository
                .listAgentInvocations(claim.workItem.id, claim.run.id)
                .filter((candidate) => candidate.role === "executor"
                  && candidate.result !== undefined
                  && usageLimitExhausted(candidate.result));
              if (
                claim.workItem.requested_engine === undefined
                && invocation.role === "executor"
                && claim.workItem.workflow !== "coding"
                && claim.run.workflowId !== "coding"
                && activeWorkflowPack?.workflowId !== "coding"
                && usageExhaustedInvocations.length === 1
                && usageLimitExhausted(settledInvocation.result)
              ) {
                const availability = await this.adapterRegistry.availabilitySnapshot(this.profiles);
                const requiredCapabilities = activeWorkflowPack?.executorCapabilities ?? ["execution"];
                const exhaustedProviderFamilies = new Set(
                  usageExhaustedInvocations.map(({ providerFamily }) => providerFamily),
                );
                let fallback: ResolvedAgentProfile;
                try {
                  fallback = this.profileRegistry.resolve({
                    role: invocation.role,
                    requiredCapabilities,
                    classification: claim.workItem.classification ?? "internal",
                  }, Object.fromEntries(this.profiles.map((candidate) => [
                    candidate.id,
                    exhaustedProviderFamilies.has(candidate.providerFamily)
                      ? { status: "unavailable" as const, reason: "Provider usage exhausted" }
                      : availability[candidate.id] ?? { status: "unavailable" as const, reason: "No availability result" },
                  ])));
                } catch (error) {
                  if (error instanceof ProfileSelectionError) return settledInvocation.result;
                  throw error;
                }
                const started = await this.startInvocation(claim, {
                  stageKey: invocation.stageKey,
                  role: invocation.role,
                  requiredCapabilities,
                  resolvedProfile: fallback,
                });
                return startProfileAdapter(prompt, started.profile, started.invocation);
              }
              if (claim.workItem.workflow === "research" && invocation.stageKey === "execute") {
                researchExecutionInvocationId = invocation.id;
              }
              if (activeWorkflowPack !== undefined && invocation.stageKey === "execute") {
                workflowPackExecutionInvocationId = invocation.id;
              }
              return settledInvocation.result;
            };
            const startRecordedInvocation = async (
              spec: {
                readonly stageKey: string;
                readonly role: string;
                readonly requiredCapabilities: readonly string[];
                readonly resolvedProfile?: ResolvedAgentProfile;
              },
            ) => {
              if (recoveredInvocation === undefined) return this.startInvocation(claim, spec);
              const invocation = recoveredInvocation;
              recoveredInvocation = undefined;
              if (invocation.stageKey !== spec.stageKey || invocation.role !== spec.role) {
                throw new Error("Recovered invocation does not match the active workflow role");
              }
              const profile = invocation.profileSnapshot
                ?? this.profileRegistry.profiles.find(({ id }) => id === invocation.profileId);
              if (
                profile === undefined
                || profile.version !== invocation.profileVersion
                || profileHash(profile) !== invocation.profileHash
              ) {
                throw new Error("Recovered invocation profile provenance is invalid");
              }
              return {
                profile: { profile, profileHash: invocation.profileHash },
                invocation,
              };
            };
            if (versionedPolicyWorkflow) {
              const refreshWorkflowPackContext = (snapshotRequired = false): void => {
                if (activeWorkflowPack === undefined) return;
                const manifestPath = join(runDirectory, "workflow-pack-context.json");
                const contextArtifacts = this.repository.listArtifacts(claim.workItem.id)
                  .filter((artifact) => (
                    artifact.runId === claim.run.id
                    && artifact.kind === "workflow.pack_context"
                    && artifact.path === manifestPath
                  ));
                if (contextArtifacts.length > 1) {
                  throw new Error("Workflow pack context artifact checkpoint is ambiguous");
                }
                workflowContextPack = snapshotRequired || existsSync(manifestPath)
                  ? loadWorkflowPackContext(
                      claim.workItem,
                      runDirectory,
                      contextArtifacts.length === 1 ? this.repository : undefined,
                    )
                  : prepareWorkflowPackContext(
                      claim.workItem,
                      runDirectory,
                      this.repository,
                      claim.run.attemptToken,
                    );
                if (contextArtifacts.length === 0) {
                  this.repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
                    kind: "workflow.pack_context",
                    path: workflowContextPack.manifestPath,
                    metadata: {
                      bytes: workflowContextPack.totalBytes,
                      sha256: workflowContextPack.manifestSha256,
                      sources: workflowContextPack.selectedSources,
                      pack_contract_sha256: activeWorkflowPack.contractHash,
                      result_contract_version: activeWorkflowPack.resultContractVersion,
                      result_contract_sha256: activeWorkflowPack.resultContractFingerprint,
                    },
                  });
                }
              };
              const refreshResearchContext = (snapshotRequired = false): void => {
                const manifestPath = join(runDirectory, "research-context-manifest.json");
                researchContext = snapshotRequired || existsSync(manifestPath)
                  ? loadResearchContext(claim.workItem, runDirectory)
                  : prepareResearchContext(
                      claim.workItem,
                      runDirectory,
                      this.repository,
                      claim.run.attemptToken,
                    );
              };
              if (
                claim.workItem.workflow === "research"
                && this.repository.listRunStages(claim.run.id)
                  .find(({ stageKey }) => stageKey === "prepare")?.status === "passed"
              ) {
                refreshResearchContext(true);
              }
              if (
                activeWorkflowPack !== undefined
                && claim.workItem.workflow !== "article"
                && this.repository.listRunStages(claim.run.id)
                  .find(({ stageKey }) => stageKey === "prepare")?.status === "passed"
              ) {
                refreshWorkflowPackContext(true);
              }
              const preselectProfiles = async (spec: {
                readonly role: "planner" | "synthesizer";
                readonly requiredCapabilities: readonly string[];
                readonly count: number;
                readonly diversityGroup?: "provider_family";
                readonly excludedProviderFamilies?: readonly string[];
              }): Promise<readonly ResolvedAgentProfile[]> => {
                const availability = await this.adapterRegistry.availabilitySnapshot(this.profiles);
                const excludedFamilies = new Set(spec.excludedProviderFamilies ?? []);
                const filteredAvailability = Object.fromEntries(this.profiles.map((profile) => [
                  profile.id,
                  excludedFamilies.has(profile.providerFamily)
                    ? { status: "unavailable" as const, reason: "Provider family already recovered" }
                    : availability[profile.id] ?? { status: "unavailable" as const, reason: "No availability result" },
                ]));
                const request = {
                  role: spec.role,
                  requiredCapabilities: spec.requiredCapabilities,
                  classification: claim.workItem.classification ?? "internal",
                  requestedEngine: claim.workItem.requested_engine,
                } as const;
                try {
                  return spec.count === 1
                    ? [this.profileRegistry.resolve(request, filteredAvailability)]
                    : this.profileRegistry.resolveDiverse(request, filteredAvailability, spec.count);
                } catch (caught) {
                  const error = caught instanceof ProfileSelectionError
                    && spec.diversityGroup === "provider_family"
                    && excludedFamilies.size > 0
                    && (
                      caught.code === "no_matching_profile"
                      || caught.code === "requested_engine_unavailable"
                    )
                    ? new ProfileSelectionError(
                        "insufficient_provider_diversity",
                        "No ready provider family remains after excluding recovered planner families",
                      )
                    : caught;
                  if (error instanceof ProfileSelectionError) {
                    this.repository.recordRunEvent(
                      claim.run.id,
                      claim.run.attemptToken,
                      "agent.profile_selection_failed",
                      {
                        stage_key: spec.role === "planner" ? "plan" : "synthesis",
                        role: spec.role,
                        code: error.code,
                        requested_engine: claim.workItem.requested_engine ?? null,
                      },
                    );
                  }
                  throw error;
                }
              };
              const outcome = await executePlanningStages(this.repository, claim, {
                runDirectory,
                prepare: claim.workItem.workflow === "research"
                  ? () => refreshResearchContext()
                  : claim.workItem.workflow === "article"
                    ? () => {}
                  : activeWorkflowPack === undefined
                    ? () => {}
                    : () => refreshWorkflowPackContext(),
                get workflowContext() {
                  return prepared?.prompt ?? researchContext?.prompt ?? workflowContextPack?.prompt;
                },
                preselectProfiles,
                startInvocation: startRecordedInvocation,
                plan: startProfileAdapter,
                synthesize: startProfileAdapter,
                execute: startProfileAdapter,
              }, options.continuationGateId === undefined
                ? undefined
                : { inputGateId: options.continuationGateId });
              if (outcome.kind === "waiting_for_plan_review") {
                waitingForPlanReview = true;
              } else {
                result = outcome.result;
              }
            } else if (versionedStagedWorkflow) {
              result = await executeGeneralStages(this.repository, claim, {
                prepare: () => { void invocationPrompt; },
                startInvocation: startRecordedInvocation,
                execute: (profile, invocation) => startProfileAdapter(
                  invocationPrompt!,
                  profile,
                  invocation,
                ),
              }, options.continuationGateId);
            } else {
              const stage = this.repository.ensureSyntheticAgentStage(
                claim.run.id,
                claim.run.attemptToken,
              );
              if (stage.status === "waiting_for_human") {
                if (options.continuationGateId === undefined) {
                  throw new Error("Continuation gate is required");
                }
                this.repository.continueRunStageAfterInput(
                  claim.run.id,
                  claim.run.attemptToken,
                  stage.stageKey,
                  options.continuationGateId,
                );
              } else {
                if (options.continuationGateId !== undefined) {
                  const legacyGate = this.repository.listHumanGates(claim.workItem.id)
                    .find(({ id }) => id === options.continuationGateId);
                  if (stage.status !== "pending" || legacyGate?.stageKey !== undefined) {
                    throw new Error("Continuation gate requires a waiting execute stage");
                  }
                }
                if (stage.status !== "pending" && stage.status !== "retrying") {
                  throw new Error(`Synthetic execute stage cannot start from ${stage.status}`);
                }
                this.repository.transitionRunStage(
                  claim.run.id,
                  claim.run.attemptToken,
                  stage.stageKey,
                  "running",
                );
              }
              const started = await startRecordedInvocation({
                stageKey: "execute",
                role: "executor",
                requiredCapabilities: ["execution"],
              });
              result = await startProfileAdapter(
                prepared?.prompt ?? invocationPrompt!,
                started.profile,
                started.invocation,
              );
            }
          } catch (error) {
            if (error instanceof RemoteExecutionDeferredError) {
              remoteDeferred = true;
            } else {
              result = failedAgentResult(error, !versionedStagedWorkflow);
            }
          }
        }

        if (prepared !== undefined && result !== undefined && result.status !== "needs_input") {
          articleResult = this.articleWorkflow.complete(
            claim.workItem,
            runDirectory,
            prepared,
            result,
            controller.signal,
            recorder,
            {
              recover: options.recoverArticleOutput,
              runId: claim.run.id,
              executionInvocationId: workflowPackExecutionInvocationId,
              workflowPackContractHash: activeWorkflowPack?.workflowId === "article"
                ? activeWorkflowPack.contractHash
                : undefined,
              resultContractVersion: activeWorkflowPack?.workflowId === "article"
                ? activeWorkflowPack.resultContractVersion
                : undefined,
              resultContractFingerprint: activeWorkflowPack?.workflowId === "article"
                ? activeWorkflowPack.resultContractFingerprint
                : undefined,
            },
          );
        }
      }
      if (fenced) return true;
      if (remoteDeferred) return true;
      if (this.stopping) {
        try {
          this.repository.interruptRun(claim.run.id, claim.run.attemptToken);
        } catch (error) {
          if (!(error instanceof RunAttemptNotActiveError)) throw error;
        }
        return true;
      }
      if (waitingForPlanReview) return true;
      if (result?.status === "needs_input") {
        try {
          this.repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
            questions: result.questions,
            reason: result.reason,
            suggestedAssumptions: result.suggestedAssumptions,
          });
        } catch (error) {
          if (!(error instanceof RunAttemptNotActiveError)) throw error;
          const currentRun = this.repository.listRuns(claim.workItem.id)
            .find((run) => run.id === claim.run.id);
          if (
            currentRun?.attemptToken === claim.run.attemptToken
            && currentRun.status === "cancelling"
          ) {
            try {
              this.repository.finishRun(claim.run.id, claim.run.attemptToken, {
                state: "cancelled",
                errorSummary: "Cancellation requested",
              });
            } catch (finishError) {
              if (!(finishError instanceof RunAttemptNotActiveError)) throw finishError;
            }
          }
        }
        return true;
      }
      let finalResult = result as FinalAgentResult | undefined;
      let researchCheckpoint: {
        executionInvocationId: string;
        output: string;
        exitCode?: number;
        report: { path: string; bytes: number; sha256: string };
        sources: { path: string; bytes: number; sha256: string };
      } | undefined;
      if (
        claim.workItem.workflow === "research"
        && claim.run.workflowId === "research"
        && claim.run.workflowVersion !== undefined
        && finalResult?.status === "completed"
      ) {
        try {
          if (researchExecutionInvocationId === undefined) {
            const invocation = this.repository.listAgentInvocations(claim.workItem.id, claim.run.id)
              .filter((candidate) => (
                candidate.stageKey === "execute"
                && candidate.role === "executor"
                && candidate.status === "finished"
                && candidate.resultStatus === "completed"
              ))
              .at(-1);
            if (invocation?.result?.status !== "completed" || invocation.result.output !== finalResult.output) {
              throw new Error("Research result has no matching finished execution invocation");
            }
            researchExecutionInvocationId = invocation.id;
          }
          const report = parseResearchResult(finalResult.output);
          const reportContent = Buffer.from(researchReportMarkdown(report), "utf8");
          const sourcesContent = Buffer.from(researchSourcesJson(report), "utf8");
          const assertActive = (): void => {
            this.repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
          };
          const reportPath = publishImmutableResearchResult(
            runDirectory,
            "research-report.md",
            reportContent,
            claim.run.attemptToken,
            assertActive,
          );
          const sourcesPath = publishImmutableResearchResult(
            runDirectory,
            "research-sources.json",
            sourcesContent,
            claim.run.attemptToken,
            assertActive,
          );
          researchCheckpoint = {
            executionInvocationId: researchExecutionInvocationId,
            output: finalResult.output,
            ...(finalResult.exitCode === undefined ? {} : { exitCode: finalResult.exitCode }),
            report: {
              path: reportPath,
              bytes: reportContent.byteLength,
              sha256: createHash("sha256").update(reportContent).digest("hex"),
            },
            sources: {
              path: sourcesPath,
              bytes: sourcesContent.byteLength,
              sha256: createHash("sha256").update(sourcesContent).digest("hex"),
            },
          };
          assertActive();
        } catch (error) {
          if (error instanceof RunAttemptNotActiveError) return true;
          finalResult = failedAgentResult(error, false) as FinalAgentResult;
          result = finalResult;
        }
      }
      let workflowPackResult: ReturnType<typeof writeWorkflowPackResult> | undefined;
      let workflowPackOutput: string | undefined;
      if (
        activeWorkflowPack !== undefined
        && activeWorkflowPack.workflowId !== "article"
        && finalResult?.status === "completed"
      ) {
        try {
          if (workflowPackExecutionInvocationId === undefined) {
            const invocation = this.repository.listAgentInvocations(claim.workItem.id, claim.run.id)
              .filter((candidate) => (
                candidate.stageKey === "execute"
                && candidate.role === "executor"
                && candidate.status === "finished"
                && candidate.resultStatus === "completed"
              ))
              .at(-1);
            if (invocation?.result?.status !== "completed" || invocation.result.output !== finalResult.output) {
              throw new Error("Workflow pack result has no matching finished execution invocation");
            }
            workflowPackExecutionInvocationId = invocation.id;
          }
          parseWorkflowPackResult(activeWorkflowPack, finalResult.output);
          workflowPackOutput = finalResult.output;
          workflowPackResult = writeWorkflowPackResult(
            activeWorkflowPack,
            finalResult.output,
            runDirectory,
            claim.run.id,
            workflowPackExecutionInvocationId,
          );
        } catch (error) {
          finalResult = failedAgentResult(error, false) as FinalAgentResult;
          result = finalResult;
        }
      }
      let codingEvidence: Awaited<ReturnType<CodingWorktree["finalize"]>> | undefined;
      if (
        workflowPackResult !== undefined
        && activeWorkflowPack?.workflowId === "coding"
        && activeWorkflowPack.definitionVersion === "4.0.0"
        && codingWorkspace !== undefined
      ) {
        try {
          codingEvidence = await this.codingWorktree!.finalize({
            runId: claim.run.id,
            signal: controller.signal,
          });
        } catch (error) {
          finalResult = failedAgentResult(error, false) as FinalAgentResult;
          result = finalResult;
        }
      }
      const input = preparationInput
        ?? (articleResult === undefined
          ? finishInput(this.repository, claim, finalResult!, this.maxOutputBytes)
          : articleFinishInput(this.repository, claim, articleResult, this.maxOutputBytes));
      if (workflowPackResult !== undefined) {
        input.artifacts = [{
          kind: activeWorkflowPack!.resultArtifactKind,
          path: workflowPackResult.path,
          metadata: {
            bytes: workflowPackResult.bytes,
            sha256: workflowPackResult.sha256,
            output_sha256: createHash("sha256").update(workflowPackOutput!).digest("hex"),
            run_id: workflowPackResult.runId,
            execution_invocation_id: workflowPackResult.invocationId,
            pack_contract_sha256: activeWorkflowPack!.contractHash,
            result_contract_version: activeWorkflowPack!.resultContractVersion,
            result_contract_sha256: activeWorkflowPack!.resultContractFingerprint,
          },
        }];
      }
      const workflowPackResultBinding = workflowPackResult === undefined ? undefined : {
        invocation_id: workflowPackResult.invocationId,
        output_sha256: createHash("sha256").update(workflowPackOutput!).digest("hex"),
        pack_contract_sha256: activeWorkflowPack!.contractHash,
        result_contract_version: activeWorkflowPack!.resultContractVersion,
        result_contract_sha256: activeWorkflowPack!.resultContractFingerprint,
      };
      if (
        codingEvidence !== undefined
        && codingWorkspace !== undefined
        && workflowPackResultBinding !== undefined
      ) {
        const payload: GitApplyPayload = {
          repository_id: codingWorkspace.repositoryId,
          repository_identity: codingWorkspace.repositoryIdentity,
          base_ref: codingWorkspace.baseRef,
          base_commit: codingWorkspace.baseCommit,
          result_commit: codingEvidence.resultCommit,
          target_branch: codingWorkspace.targetBranch,
          worktree_path: codingWorkspace.worktreePath,
          diff_sha256: codingEvidence.diffSha256,
          test_evidence_sha256: codingEvidence.testEvidenceSha256,
          invocation_id: workflowPackResultBinding.invocation_id,
          pack_contract_sha256: activeWorkflowPack!.contractHash,
          workflow_pack_result: workflowPackResultBinding,
        };
        input.artifacts = [...(input.artifacts ?? []), {
          kind: "git.diff",
          path: codingEvidence.diffPath,
          metadata: { bytes: codingEvidence.diffBytes, sha256: codingEvidence.diffSha256 },
        }, {
          kind: "git.tests",
          path: codingEvidence.testEvidencePath,
          metadata: { bytes: codingEvidence.testEvidenceBytes, sha256: codingEvidence.testEvidenceSha256 },
        }];
        input.state = claim.run.yolo ? "completed" : "needs_review";
        input.review = {
          action: "git.apply",
          payload,
          payloadHash: this.repository.reviewPayloadHash(payload),
        };
      } else if (workflowPackResultBinding !== undefined && input.review !== undefined) {
        const payload = {
          output: input.output ?? null,
          exit_code: input.exitCode ?? null,
          workflow_pack_result: workflowPackResultBinding,
        };
        input.review = {
          ...input.review,
          payload,
          payloadHash: this.repository.workflowPackReviewPayloadHash(payload),
        };
      }
      let artifactPath: string | undefined;
      if (
        claim.workItem.workflow !== "article"
        && !(claim.workItem.workflow === "research" && claim.run.workflowId === "research")
        && finalResult?.status === "completed"
      ) {
        artifactPath = join(runDirectory, "final.txt");
        writeFileSync(artifactPath, input.output ?? "", { encoding: "utf8", flag: "wx", mode: 0o600 });
        chmodSync(artifactPath, 0o400);
        input.artifacts = [...(input.artifacts ?? []), {
          kind: "agent.final_text",
          path: artifactPath,
          metadata: { label: "Final response", media_type: "text/plain" },
        }];
      }
      const retry =
        finalResult !== undefined &&
        finalResult.status !== "completed" &&
        finalResult.status !== "cancelled" &&
        finalResult.status !== "unsupported" &&
        finalResult.transient === true &&
        this.repository.retryFailureCount(claim.workItem.id) < 1;
      try {
        let finishedItem;
        if (researchCheckpoint === undefined) {
          finishedItem = retry
            ? this.repository.finishRunAndRequeue(claim.run.id, claim.run.attemptToken, input)
            : this.repository.finishRun(claim.run.id, claim.run.attemptToken, input);
        } else {
          this.repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
          finishedItem = this.repository.finishResearchRun(
            claim.run.id,
            claim.run.attemptToken,
            researchCheckpoint,
          );
        }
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
      heartbeatController.abort();
      await heartbeat;
      if (this.activeController === controller) {
        this.activeController = undefined;
        this.activeWorkItemId = undefined;
      }
    }
  }
}
