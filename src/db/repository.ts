import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, dirname, posix } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { z } from "zod";

import { redactForPersistence, sensitiveEnvironmentValues } from "../core/redaction.js";
import { articlePayloadSchema } from "../article/context-pack.js";
import { parseArticleAgentOutputForContract } from "../article/manifest.js";
import {
  parseIntakeEnvelope,
  type IntakeEnvelope,
  type WorkItem,
  type WorkState,
  workItemSchema,
} from "../core/schema.js";
import { assertTransition } from "../core/transitions.js";
import {
  parseRemoteExecutionObservation,
  parseRemoteExecutionRequest,
  type AgentQuestion,
  type AgentResult,
  type RemoteExecutionObservation,
  type RemoteExecutionRequest,
  type RemoteJobStatus,
} from "../runner/adapter.js";
import {
  defaultProfileRegistry,
  type ProfileRegistry,
  type ResolvedAgentProfile,
} from "../runner/profile-registry.js";
import {
  canonicalProfileBytes,
  parseAgentProfile,
  profileHash,
  type AgentProfile,
} from "../runner/profile.js";
import { parseAgentResult } from "../runner/result-contract.js";
import {
  parseResearchResult,
  researchReportMarkdown,
  researchSourcesJson,
} from "../research/result-contract.js";
import {
  parseWorkflowDefinition,
  type WorkflowDefinition,
  type WorkflowMode,
  type WorkflowStageKind,
} from "../workflows/definition.js";
import { workflowDefinition, workflowDefinitionForMode } from "../workflows/registry.js";
import {
  resolveWorkflowPolicy,
  UnsupportedWorkflowModeError,
  type ResolvedWorkflowPolicy,
} from "../workflows/policy.js";
import { type WorkflowPack, workflowPack, workflowPackForDefinition } from "../workflows/pack.js";
import { classifyWorkflowPackPayload } from "../workflows/pack-context.js";
import {
  codingWorkspaceRecordSchema,
  gitApplyPayloadSchema,
  repositoryCatalogEntrySchema,
  type CodingWorkspaceRecord,
  type GitApplyPayload,
  type RepositoryCatalogEntry,
} from "../git/contracts.js";
import {
  parseWorkflowPackResultArtifact,
  type WorkflowPackResultArtifact,
} from "../workflows/pack-result.js";

type Row = Record<string, SQLOutputValue>;
type JsonValue = z.infer<ReturnType<typeof z.json>>;

const inputGateRequestSchema = z.strictObject({
  questions: z.array(z.strictObject({
    id: z.string().refine((questionId) => questionId.trim().length > 0),
    prompt: z.string().max(4_000),
  })).max(5).superRefine((questions, context) => {
    const ids = new Set<string>();
    questions.forEach((question, index) => {
      if (ids.has(question.id)) {
        context.addIssue({
          code: "custom",
          message: "Question IDs must be unique",
          path: [index, "id"],
        });
      }
      ids.add(question.id);
    });
  }),
  reason: z.string().max(4_000).refine((reason) => reason.trim().length > 0),
  suggestedAssumptions: z.array(z.string().max(2_000)).max(10),
});

const executionBindingSchema = z.strictObject({
  workItemId: z.string(),
  runId: z.string().nullable(),
  stageKey: z.string().nullable(),
  requestHash: z.string().nullable(),
  payloadHash: z.string().nullable(),
  workflowId: z.string().nullable(),
  workflowVersion: z.string().nullable(),
  policySnapshotHash: z.string().nullable(),
  invocationProfileHash: z.string().nullable(),
});

const agentInvocationResultStatusSchema = z.enum([
  "completed",
  "needs_input",
  "failed",
  "cancelled",
  "timed_out",
  "unsupported",
]);

export function parseAgentInvocationResult(value: unknown): AgentResult {
  return parseAgentResult(value);
}

const inputGateResponseSchema = z.strictObject({ response: z.string() });

const artifactSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

const planArtifactMetadataSchema = z.object({
  bytes: z.number().int().nonnegative(),
  sha256: artifactSha256Schema,
}).passthrough();

const planReviewPayloadSchema = z.strictObject({
  artifact_id: z.string().min(1),
  artifact_sha256: artifactSha256Schema,
});

const researchArtifactMetadataSchema = z.object({
  bytes: z.number().int().nonnegative(),
  sha256: artifactSha256Schema,
  execution_invocation_id: z.string().min(1),
}).passthrough();

const researchReviewPayloadSchema = z.strictObject({
  execution_invocation_id: z.string().min(1),
  report_artifact_id: z.string().min(1),
  report_artifact_sha256: artifactSha256Schema,
  sources_artifact_id: z.string().min(1),
  sources_artifact_sha256: artifactSha256Schema,
});

const workflowPackResultArtifactMetadataSchema = z.object({
  bytes: z.number().int().nonnegative(),
  sha256: artifactSha256Schema,
  output_sha256: artifactSha256Schema,
  run_id: z.string().min(1),
  execution_invocation_id: z.string().min(1),
  pack_contract_sha256: artifactSha256Schema,
  result_contract_version: z.string().min(1),
  result_contract_sha256: artifactSha256Schema,
}).strict();

const articleReviewPayloadSchema = z.strictObject({
  output: z.string(),
  exit_code: z.number().int().nullable(),
  article_result: z.strictObject({
    invocation_id: z.string().min(1),
    raw_artifact_id: z.string().min(1),
    raw_output_sha256: artifactSha256Schema,
    manifest_artifact_id: z.string().min(1),
    manifest_sha256: artifactSha256Schema,
    workflow_pack_contract_sha256: artifactSha256Schema,
    result_contract_version: z.string().min(1),
    result_contract_sha256: artifactSha256Schema,
  }),
});

const articleRawArtifactMetadataSchema = z.strictObject({
  label: z.literal("Raw provider output"),
  media_type: z.literal("text/plain"),
  result_status: z.literal("completed"),
  exit_code: z.number().int().nullable(),
  sha256: artifactSha256Schema,
  output_sha256: artifactSha256Schema,
  bytes: z.number().int().nonnegative(),
  run_id: z.string().min(1),
  execution_invocation_id: z.string().min(1),
  workflow_pack_contract_sha256: artifactSha256Schema,
  result_contract_version: z.string().min(1),
  result_contract_sha256: artifactSha256Schema,
});

const articleManifestArtifactMetadataSchema = z.strictObject({
  label: z.literal("Publication manifest"),
  media_type: z.literal("application/json"),
  source_event_id: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: artifactSha256Schema,
  raw_artifact_id: z.string().min(1),
  raw_output_sha256: artifactSha256Schema,
  run_id: z.string().min(1),
  execution_invocation_id: z.string().min(1),
  workflow_pack_contract_sha256: artifactSha256Schema,
  result_contract_version: z.string().min(1),
  result_contract_sha256: artifactSha256Schema,
});

const frozenPlanLimitSchema = z.object({
  policy: z.object({
    limits: z.object({
      planRevisions: z.number().int().min(1),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

export function readPhysicalPlanFile(path: string): Buffer {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (
      pathStatus.isSymbolicLink()
      || !pathStatus.isFile()
      || (pathStatus.mode & 0o777) !== 0o400
    ) {
      throw new Error("Plan artifact is not a read-only physical file");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || (status.mode & 0o777) !== 0o400) {
      throw new Error("Plan artifact is not a read-only physical file");
    }
    return readFileSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function readVerifiedPlanFile(
  path: string,
  expectedBytes: number,
  expectedHash: string,
): Buffer {
  const content = readPhysicalPlanFile(path);
  if (content.byteLength !== expectedBytes) {
    throw new Error("Plan artifact bytes do not match metadata");
  }
  if (createHash("sha256").update(content).digest("hex") !== expectedHash) {
    throw new Error("Plan artifact hash does not match metadata");
  }
  return content;
}

function readVerifiedReadOnlyArtifact(
  path: string,
  expectedBytes: number,
  expectedHash: string,
): Buffer {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (
      pathStatus.isSymbolicLink()
      || !pathStatus.isFile()
      || (pathStatus.mode & 0o777) !== 0o400
    ) {
      throw new Error("Artifact is not a read-only physical file");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (
      !status.isFile()
      || status.dev !== pathStatus.dev
      || status.ino !== pathStatus.ino
      || (status.mode & 0o777) !== 0o400
    ) {
      throw new Error("Artifact is not a read-only physical file");
    }
    const content = readFileSync(descriptor);
    if (
      content.byteLength !== expectedBytes
      || createHash("sha256").update(content).digest("hex") !== expectedHash
    ) {
      throw new Error("Artifact bytes or hash do not match metadata");
    }
    return content;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readVerifiedWorkflowPackResultFile(
  path: string,
  expectedBytes: number,
  expectedHash: string,
  pack: WorkflowPack,
): WorkflowPackResultArtifact {
  if (basename(path) !== "workflow-pack-result.json") {
    throw new Error("Workflow pack result artifact has an unexpected filename");
  }
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (
      pathStatus.isSymbolicLink()
      || !pathStatus.isFile()
      || (pathStatus.mode & 0o777) !== 0o400
    ) {
      throw new Error("Workflow pack result artifact is not a read-only physical file");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (
      !status.isFile()
      || status.dev !== pathStatus.dev
      || status.ino !== pathStatus.ino
      || (status.mode & 0o777) !== 0o400
    ) {
      throw new Error("Workflow pack result artifact is not a read-only physical file");
    }
    const content = readFileSync(descriptor);
    if (content.byteLength !== expectedBytes) {
      throw new Error("Workflow pack result artifact bytes do not match metadata");
    }
    if (createHash("sha256").update(content).digest("hex") !== expectedHash) {
      throw new Error("Workflow pack result artifact hash does not match metadata");
    }
    return parseWorkflowPackResultArtifact(pack, JSON.parse(content.toString("utf8")));
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readVerifiedResearchFile(
  path: string,
  expectedBytes: number,
  expectedHash: string,
): Buffer {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (
      pathStatus.isSymbolicLink()
      || !pathStatus.isFile()
      || (pathStatus.mode & 0o777) !== 0o400
    ) {
      throw new Error("Research artifact is not a read-only physical file");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (
      !status.isFile()
      || status.dev !== pathStatus.dev
      || status.ino !== pathStatus.ino
      || (status.mode & 0o777) !== 0o400
    ) {
      throw new Error("Research artifact is not a read-only physical file");
    }
    const content = readFileSync(descriptor);
    if (content.byteLength !== expectedBytes) {
      throw new Error("Research artifact bytes do not match metadata");
    }
    if (createHash("sha256").update(content).digest("hex") !== expectedHash) {
      throw new Error("Research artifact hash does not match metadata");
    }
    return content;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Research artifact")) throw error;
    throw new Error("Research artifact is missing or unavailable");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export interface EventRecord {
  id: number;
  workItemId: string;
  runId?: string;
  type: string;
  data: JsonValue;
  createdAt: string;
}

export type RunStatus = "claimed" | "running" | "cancelling" | "completed" | "failed" | "cancelled";

export interface RunRecord {
  id: string;
  workItemId: string;
  status: RunStatus;
  engine: string;
  processId?: number;
  processGroupId?: number;
  processStartedAt?: string;
  processOwnershipToken?: string;
  attemptNumber: number;
  attemptToken: string;
  workflowId?: string;
  workflowVersion?: string;
  selectedMode?: WorkflowMode;
  resolvedMode?: Exclude<WorkflowMode, "workflow_default">;
  yolo: boolean;
  reducedDeliberation: boolean;
  policySnapshot?: string;
  policySnapshotHash?: string;
  leaseExpiresAt?: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  output?: string;
  errorSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export type RunStageStatus =
  | "pending"
  | "running"
  | "waiting_for_human"
  | "retrying"
  | "passed"
  | "failed"
  | "skipped"
  | "cancelled";

export interface RunStageRecord {
  id: string;
  runId: string;
  stageKey: string;
  kind: WorkflowStageKind;
  position: number;
  status: RunStageStatus;
  attemptCount: number;
  startedAt?: string;
  endedAt?: string;
  output?: string;
  errorSummary?: string;
}

export interface RunStageResult {
  output?: string;
  errorSummary?: string;
}

export type AgentInvocationResultStatus =
  | "completed"
  | "needs_input"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "unsupported";

export interface AgentInvocationRecord {
  id: string;
  workItemId: string;
  runId: string;
  stageKey: string;
  role: string;
  sequence: number;
  profileId: string;
  profileVersion: string;
  profileHash: string;
  profileSnapshot?: AgentProfile;
  adapter: string;
  providerFamily: string;
  modelId?: string;
  executionLocation: string;
  status: "running" | "finished";
  startedAt: string;
  endedAt?: string;
  resultStatus?: AgentInvocationResultStatus;
  errorSummary?: string;
  result?: AgentResult;
}

export interface StartAgentInvocationInput {
  workItemId: string;
  stageKey: string;
  role: string;
  resolvedProfile: ResolvedAgentProfile;
}

export interface FinishAgentInvocationInput {
  status: AgentInvocationResultStatus;
  errorSummary?: string;
  result?: unknown;
}

export interface PersistedProcessIdentity {
  pid: number;
  processGroupId: number;
  startedAt: string;
  ownershipToken: string;
}

export interface ArtifactRecord {
  id: string;
  workItemId: string;
  runId?: string;
  kind: string;
  path: string;
  metadata?: JsonValue;
  createdAt: string;
}

export interface CreateArtifactInput {
  kind: string;
  path: string;
  metadata?: unknown;
}

export interface ResearchArtifactCheckpointInput {
  path: string;
  bytes: number;
  sha256: string;
}

export interface FinishResearchRunInput {
  executionInvocationId: string;
  output: string;
  exitCode?: number;
  report: ResearchArtifactCheckpointInput;
  sources: ResearchArtifactCheckpointInput;
}

export interface DeliberationCandidateRecord {
  readonly workItemId: string;
  readonly runId: string;
  readonly round: number;
  readonly plannerOrdinal: number;
  readonly invocationId: string;
  readonly candidateArtifactId: string;
  readonly createdAt: string;
}

export interface RecordDeliberationCandidateInput {
  workItemId: string;
  round: number;
  plannerOrdinal: number;
  invocationId: string;
  candidateArtifactId: string;
}

export interface DeliberationSynthesisRecord {
  readonly workItemId: string;
  readonly runId: string;
  readonly round: number;
  readonly invocationId: string;
  readonly synthesizedArtifactId: string;
  readonly candidateIds: readonly string[];
  readonly createdAt: string;
}

export interface RecordDeliberationSynthesisInput {
  workItemId: string;
  round: number;
  invocationId: string;
  synthesizedArtifactId: string;
  candidateIds: readonly string[];
}

export interface PausePlanReviewInput {
  artifactId: string;
  artifactHash: string;
}

export interface ClaimOptions {
  engine?: string;
  leaseMs?: number;
  now?: Date;
}

export interface ClaimedRun {
  workItem: WorkItem;
  run: RunRecord;
}

export interface InputGateRequest {
  questions: readonly AgentQuestion[];
  reason: string;
  suggestedAssumptions: readonly string[];
}

export interface ExecutionBinding {
  workItemId: string;
  runId: string | null;
  stageKey: string | null;
  requestHash: string | null;
  payloadHash: string | null;
  workflowId: string | null;
  workflowVersion: string | null;
  policySnapshotHash: string | null;
  invocationProfileHash: string | null;
}

export interface HumanGateRecord {
  id: string;
  workItemId: string;
  runId: string;
  stageKey?: string;
  kind: "input";
  status: "pending" | "responded" | "cancelled";
  round: number;
  limitSnapshot: number;
  requestHash: string;
  request: InputGateRequest;
  binding?: ExecutionBinding;
  bindingHash?: string;
  response?: { response: string };
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}

export type PauseForInputResult =
  | { kind: "waiting"; gate: HumanGateRecord; workItem: WorkItem }
  | { kind: "limit_exhausted"; workItem: WorkItem };

export interface StaleRunRecoveryClaim {
  run: RunRecord;
  recoveryToken: string;
}

export type StagedRecoveryResult =
  | { kind: "resumed"; claim: ClaimedRun }
  | { kind: "exhausted"; workItem: WorkItem };

export interface FinishRunInput {
  state: "needs_review" | "blocked" | "failed" | "cancelled" | "completed";
  output?: string;
  errorSummary?: string;
  exitCode?: number;
  review?: Omit<CreateReviewInput, "runId">;
  artifacts?: readonly CreateArtifactInput[];
}

export class RunAttemptNotActiveError extends Error {
  constructor() {
    super("Run attempt is no longer active");
  }
}

export interface CreateReviewInput {
  runId?: string;
  action: string;
  payloadHash: string;
  payload: unknown;
}

export type ReviewStatus = "pending" | "approved" | "rejected";

export interface ReviewRecord {
  id: string;
  workItemId: string;
  runId?: string;
  action: string;
  payloadHash: string;
  payload: JsonValue;
  binding?: ExecutionBinding;
  bindingHash?: string;
  status: ReviewStatus;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  decisionNote?: string;
}

export interface GitApplyMutationClaim {
  reviewId: string;
  token: string;
  claimedAt: string;
  mutationStartedAt?: string;
}

declare const gitApplyDatabaseSnapshotBrand: unique symbol;
export type GitApplyDatabaseSnapshot = string & {
  readonly [gitApplyDatabaseSnapshotBrand]: true;
};

export type PersistedRemoteJobStatus = "pending_dispatch" | RemoteJobStatus;

export interface RemoteJobRecord {
  id: string;
  workItemId: string;
  runId: string;
  invocationId: string;
  idempotencyKey: string;
  providerJobId?: string;
  status: PersistedRemoteJobStatus;
  request: RemoteExecutionRequest;
  requestHash: string;
  observationCursor?: number;
  result?: AgentResult;
  resultHash?: string;
  failureReason?: string;
  retryCount: number;
  nextAttemptAt: string;
  leaseExpiresAt?: string;
  dispatchedAt?: string;
  heartbeatAt?: string;
  cancellationRequestedAt?: string;
  terminalAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRemoteJobInput {
  invocationId: string;
  idempotencyKey: string;
  request: RemoteExecutionRequest;
}

export type NotificationKind =
  | "input_requested"
  | "approval_requested"
  | "job_failed"
  | "job_cancelled"
  | "job_completed";

export interface NotificationRecord {
  id: string;
  workItemId?: string;
  runId?: string;
  remoteJobId?: string;
  kind: NotificationKind;
  dedupeKey: string;
  payload: JsonValue;
  payloadHash: string;
  status: "pending" | "delivering" | "settled";
  attemptCount: number;
  nextAttemptAt: string;
  leaseExpiresAt?: string;
  claimToken?: string;
  lastError?: string;
  settledAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueNotificationInput {
  kind: NotificationKind;
  workItemId: string;
  runId?: string;
  remoteJobId?: string;
  dedupeKey: string;
  payload: unknown;
}

export interface PausePlanReviewResult {
  review: ReviewRecord;
  workItem: WorkItem;
}

export interface PlanHistoryRecord {
  round: number;
  artifact: ArtifactRecord;
  review: ReviewRecord;
  revisionNotes?: string;
}

export interface RepositoryOptions {
  sensitiveValues?: readonly string[];
  profileRegistry?: ProfileRegistry;
}

export interface WorkerFailureRecord {
  id: number;
  scope: string;
  workItemId?: string;
  runId?: string;
  errorSummary: string;
  createdAt: string;
}

export type ProcessRecoveryOutcome = "terminated" | "not_running" | "unverified";

function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function value(row: Row, key: string): string {
  const item = row[key];
  if (typeof item !== "string") throw new Error(`Invalid database value for ${key}`);
  return item;
}

function optionalString(row: Row, key: string): string | undefined {
  const item = row[key];
  if (item === null || item === undefined) return undefined;
  if (typeof item !== "string") throw new Error(`Invalid database value for ${key}`);
  return item;
}

function numberValue(row: Row, key: string): number {
  const item = row[key];
  if (typeof item !== "number" && typeof item !== "bigint") {
    throw new Error(`Invalid database value for ${key}`);
  }
  return Number(item);
}

function optionalNumber(row: Row, key: string): number | undefined {
  const item = row[key];
  if (item === null || item === undefined) return undefined;
  if (typeof item !== "number" && typeof item !== "bigint") {
    throw new Error(`Invalid database value for ${key}`);
  }
  return Number(item);
}

function booleanValue(row: Row, key: string): boolean {
  const item = numberValue(row, key);
  if (item !== 0 && item !== 1) throw new Error(`Invalid database value for ${key}`);
  return item === 1;
}

function parseJson(text: string): JsonValue {
  return z.json().parse(JSON.parse(text));
}

function mapRepositoryCatalogEntry(row: Row): RepositoryCatalogEntry {
  return repositoryCatalogEntrySchema.parse({
    id: value(row, "id"),
    canonicalPath: value(row, "canonical_path"),
    repositoryIdentity: value(row, "repository_identity"),
    allowedBaseBranches: JSON.parse(value(row, "allowed_base_branches_json")),
    targetBranch: value(row, "target_branch"),
    testCommands: JSON.parse(value(row, "test_commands_json")),
    createdAt: value(row, "created_at"),
    updatedAt: value(row, "updated_at"),
  });
}

function mapCodingWorkspace(row: Row): CodingWorkspaceRecord {
  return codingWorkspaceRecordSchema.parse({
    runId: value(row, "run_id"),
    workItemId: value(row, "work_item_id"),
    repositoryId: value(row, "repository_id"),
    repositoryIdentity: value(row, "repository_identity"),
    baseRef: value(row, "base_ref"),
    baseCommit: value(row, "base_commit"),
    targetBranch: value(row, "target_branch"),
    branchName: value(row, "branch_name"),
    worktreePath: value(row, "worktree_path"),
    status: value(row, "status"),
    resultCommit: optionalString(row, "result_commit"),
    diffSha256: optionalString(row, "diff_sha256"),
    testEvidenceSha256: optionalString(row, "test_evidence_sha256"),
    createdAt: value(row, "created_at"),
    updatedAt: value(row, "updated_at"),
  });
}

function parseExecutionBinding(row: Row): { binding: ExecutionBinding; bindingHash: string } {
  const bindingJson = value(row, "binding_json");
  const bindingHash = value(row, "binding_hash");
  if (`sha256:${createHash("sha256").update(bindingJson).digest("hex")}` !== bindingHash) {
    throw new Error("Persisted binding hash mismatch");
  }
  const binding = executionBindingSchema.parse(JSON.parse(bindingJson)) as ExecutionBinding;
  if (JSON.stringify(binding) !== bindingJson) throw new Error("Persisted binding is not canonical");
  return { binding, bindingHash };
}

function mapWorkItem(row: Row): WorkItem {
  return workItemSchema.parse({
    id: value(row, "id"),
    source: value(row, "source"),
    source_event_id: value(row, "source_event_id"),
    title: value(row, "title"),
    workflow: value(row, "workflow"),
    payload: parseJson(value(row, "payload_json")),
    source_url: optionalString(row, "source_url"),
    requested_engine: optionalString(row, "requested_engine"),
    classification: optionalString(row, "classification"),
    project: optionalString(row, "project"),
    metadata: optionalString(row, "metadata_json")
      ? parseJson(value(row, "metadata_json"))
      : undefined,
    mode: optionalString(row, "mode_override"),
    yolo: booleanValue(row, "yolo"),
    state: value(row, "state"),
    created_at: value(row, "created_at"),
    updated_at: value(row, "updated_at"),
  });
}

function mapRun(row: Row): RunRecord {
  const policySnapshot = optionalString(row, "policy_snapshot_json");
  const policySnapshotHash = optionalString(row, "policy_snapshot_hash");
  const id = value(row, "id");
  if (
    (policySnapshot === undefined) !== (policySnapshotHash === undefined)
    || (policySnapshot !== undefined
      && createHash("sha256").update(policySnapshot).digest("hex") !== policySnapshotHash)
  ) {
    throw new Error(`Run policy snapshot hash mismatch: ${id}`);
  }
  return {
    id,
    workItemId: value(row, "work_item_id"),
    status: value(row, "status") as RunStatus,
    engine: value(row, "engine"),
    processId: optionalNumber(row, "process_id"),
    processGroupId: optionalNumber(row, "process_group_id"),
    processStartedAt: optionalString(row, "process_started_at"),
    processOwnershipToken: optionalString(row, "process_ownership_token"),
    attemptNumber: numberValue(row, "attempt_number"),
    attemptToken: value(row, "attempt_token"),
    workflowId: optionalString(row, "workflow_id"),
    workflowVersion: optionalString(row, "workflow_version"),
    selectedMode: optionalString(row, "selected_mode") as WorkflowMode | undefined,
    resolvedMode: optionalString(row, "resolved_mode") as RunRecord["resolvedMode"],
    yolo: booleanValue(row, "yolo"),
    reducedDeliberation: booleanValue(row, "reduced_deliberation"),
    policySnapshot,
    policySnapshotHash,
    leaseExpiresAt: optionalString(row, "lease_expires_at"),
    startedAt: value(row, "started_at"),
    endedAt: optionalString(row, "ended_at"),
    exitCode: optionalNumber(row, "exit_code"),
    output: optionalString(row, "output_text"),
    errorSummary: optionalString(row, "error_summary"),
    createdAt: value(row, "created_at"),
    updatedAt: value(row, "updated_at"),
  };
}

function mapRunStage(row: Row): RunStageRecord {
  return {
    id: value(row, "id"),
    runId: value(row, "run_id"),
    stageKey: value(row, "stage_key"),
    kind: value(row, "kind") as WorkflowStageKind,
    position: numberValue(row, "position"),
    status: value(row, "status") as RunStageStatus,
    attemptCount: numberValue(row, "attempt_count"),
    startedAt: optionalString(row, "started_at"),
    endedAt: optionalString(row, "ended_at"),
    output: optionalString(row, "output_text"),
    errorSummary: optionalString(row, "error_summary"),
  };
}

function mapAgentInvocation(row: Row): AgentInvocationRecord {
  const resultJson = optionalString(row, "result_json");
  const profileJson = optionalString(row, "profile_json");
  let profileSnapshot: AgentProfile | undefined;
  if (profileJson !== undefined) {
    profileSnapshot = parseAgentProfile(JSON.parse(profileJson));
    if (
      canonicalProfileBytes(profileSnapshot) !== profileJson
      || profileHash(profileSnapshot) !== value(row, "profile_hash")
      || profileSnapshot.id !== value(row, "profile_id")
      || profileSnapshot.version !== value(row, "profile_version")
      || profileSnapshot.adapter !== value(row, "adapter")
      || profileSnapshot.providerFamily !== value(row, "provider_family")
      || profileSnapshot.modelId !== optionalString(row, "model_id")
      || profileSnapshot.executionLocation !== value(row, "execution_location")
    ) {
      throw new Error("Persisted agent profile snapshot is invalid");
    }
  }
  return {
    id: value(row, "id"),
    workItemId: value(row, "work_item_id"),
    runId: value(row, "run_id"),
    stageKey: value(row, "stage_key"),
    role: value(row, "role"),
    sequence: numberValue(row, "sequence"),
    profileId: value(row, "profile_id"),
    profileVersion: value(row, "profile_version"),
    profileHash: value(row, "profile_hash"),
    profileSnapshot,
    adapter: value(row, "adapter"),
    providerFamily: value(row, "provider_family"),
    modelId: optionalString(row, "model_id"),
    executionLocation: value(row, "execution_location"),
    status: value(row, "status") as AgentInvocationRecord["status"],
    startedAt: value(row, "started_at"),
    endedAt: optionalString(row, "ended_at"),
    resultStatus: optionalString(row, "result_status") as AgentInvocationResultStatus | undefined,
    errorSummary: optionalString(row, "error_summary"),
    result: resultJson === undefined
      ? undefined
      : parseAgentInvocationResult(JSON.parse(resultJson)),
  };
}

function mapReview(row: Row): ReviewRecord {
  const { binding, bindingHash } = parseExecutionBinding(row);
  return {
    id: value(row, "id"),
    workItemId: value(row, "work_item_id"),
    runId: optionalString(row, "run_id"),
    action: value(row, "action"),
    payloadHash: value(row, "payload_hash"),
    payload: parseJson(value(row, "payload_json")),
    binding,
    bindingHash,
    status: value(row, "status") as ReviewStatus,
    requestedAt: value(row, "requested_at"),
    decidedAt: optionalString(row, "decided_at"),
    decidedBy: optionalString(row, "decided_by"),
    decisionNote: optionalString(row, "decision_note"),
  };
}

function mapArtifact(row: Row): ArtifactRecord {
  const metadata = optionalString(row, "metadata_json");
  return {
    id: value(row, "id"),
    workItemId: value(row, "work_item_id"),
    runId: optionalString(row, "run_id"),
    kind: value(row, "kind"),
    path: value(row, "path"),
    metadata: metadata ? parseJson(metadata) : undefined,
    createdAt: value(row, "created_at"),
  };
}

function mapDeliberationCandidate(row: Row): DeliberationCandidateRecord {
  return Object.freeze({
    workItemId: value(row, "work_item_id"),
    runId: value(row, "run_id"),
    round: numberValue(row, "round"),
    plannerOrdinal: numberValue(row, "planner_ordinal"),
    invocationId: value(row, "invocation_id"),
    candidateArtifactId: value(row, "candidate_artifact_id"),
    createdAt: value(row, "created_at"),
  });
}

function mapDeliberationSynthesis(
  row: Row,
  candidateIds: readonly string[],
): DeliberationSynthesisRecord {
  return Object.freeze({
    workItemId: value(row, "work_item_id"),
    runId: value(row, "run_id"),
    round: numberValue(row, "round"),
    invocationId: value(row, "invocation_id"),
    synthesizedArtifactId: value(row, "synthesized_artifact_id"),
    candidateIds: Object.freeze([...candidateIds]),
    createdAt: value(row, "created_at"),
  });
}

function mapHumanGate(row: Row): HumanGateRecord {
  const responseJson = optionalString(row, "response_json");
  const { binding, bindingHash } = parseExecutionBinding(row);
  return {
    id: value(row, "id"),
    workItemId: value(row, "work_item_id"),
    runId: value(row, "run_id"),
    stageKey: optionalString(row, "stage_key"),
    kind: value(row, "kind") as "input",
    status: value(row, "status") as HumanGateRecord["status"],
    round: numberValue(row, "round"),
    limitSnapshot: numberValue(row, "limit_snapshot"),
    requestHash: value(row, "request_hash"),
    request: inputGateRequestSchema.parse(JSON.parse(value(row, "request_json"))),
    binding,
    bindingHash,
    response: responseJson === undefined
      ? undefined
      : inputGateResponseSchema.parse(JSON.parse(responseJson)),
    requestedAt: value(row, "requested_at"),
    resolvedAt: optionalString(row, "resolved_at"),
    resolvedBy: optionalString(row, "resolved_by"),
  };
}

function mapRemoteJob(row: Row): RemoteJobRecord {
  const requestJson = value(row, "request_json");
  const requestHash = value(row, "request_hash");
  if (`sha256:${createHash("sha256").update(requestJson).digest("hex")}` !== requestHash) {
    throw new Error("Remote request hash mismatch");
  }
  const resultJson = optionalString(row, "result_json");
  const resultHash = optionalString(row, "result_hash");
  if (
    (resultJson === undefined) !== (resultHash === undefined)
    || (resultJson !== undefined
      && `sha256:${createHash("sha256").update(resultJson).digest("hex")}` !== resultHash)
  ) {
    throw new Error("Remote terminal result hash mismatch");
  }
  return {
    id: value(row, "id"),
    workItemId: value(row, "work_item_id"),
    runId: value(row, "run_id"),
    invocationId: value(row, "invocation_id"),
    idempotencyKey: value(row, "idempotency_key"),
    providerJobId: optionalString(row, "provider_job_id"),
    status: value(row, "status") as PersistedRemoteJobStatus,
    request: parseRemoteExecutionRequest(JSON.parse(requestJson)),
    requestHash,
    observationCursor: optionalNumber(row, "observation_cursor"),
    result: resultJson === undefined ? undefined : parseAgentResult(JSON.parse(resultJson)),
    resultHash,
    failureReason: optionalString(row, "failure_reason"),
    retryCount: numberValue(row, "retry_count"),
    nextAttemptAt: value(row, "next_attempt_at"),
    leaseExpiresAt: optionalString(row, "lease_expires_at"),
    dispatchedAt: optionalString(row, "dispatched_at"),
    heartbeatAt: optionalString(row, "heartbeat_at"),
    cancellationRequestedAt: optionalString(row, "cancellation_requested_at"),
    terminalAt: optionalString(row, "terminal_at"),
    createdAt: value(row, "created_at"),
    updatedAt: value(row, "updated_at"),
  };
}

function mapNotification(row: Row): NotificationRecord {
  const payloadJson = value(row, "payload_json");
  const payloadHash = value(row, "payload_hash");
  if (`sha256:${createHash("sha256").update(payloadJson).digest("hex")}` !== payloadHash) {
    throw new Error("Notification payload hash mismatch");
  }
  return {
    id: value(row, "id"),
    workItemId: optionalString(row, "work_item_id"),
    runId: optionalString(row, "run_id"),
    remoteJobId: optionalString(row, "remote_job_id"),
    kind: value(row, "kind") as NotificationKind,
    dedupeKey: value(row, "dedupe_key"),
    payload: parseJson(payloadJson),
    payloadHash,
    status: value(row, "status") as NotificationRecord["status"],
    attemptCount: numberValue(row, "attempt_count"),
    nextAttemptAt: value(row, "next_attempt_at"),
    leaseExpiresAt: optionalString(row, "lease_expires_at"),
    claimToken: optionalString(row, "claim_token"),
    lastError: optionalString(row, "last_error"),
    settledAt: optionalString(row, "settled_at"),
    createdAt: value(row, "created_at"),
    updatedAt: value(row, "updated_at"),
  };
}

function claimWorkflowDefinition(
  workflowId: string,
  mode: WorkflowMode,
  yolo: boolean,
  payload: unknown,
): WorkflowDefinition | undefined {
  if (workflowPack(workflowId) !== undefined) {
    const classification = classifyWorkflowPackPayload(workflowId, payload);
    if (classification === "legacy") return undefined;
    if (classification === "invalid") {
      const label = workflowId === "slack_task"
        ? "Slack"
        : workflowId === "meeting_followup"
          ? "Meeting follow-up"
          : workflowId[0]!.toUpperCase() + workflowId.slice(1);
      throw new InvalidWorkflowPackPayloadError(`${label} workflow pack payload is invalid`);
    }
  }
  return workflowDefinitionForMode(workflowId, yolo ? "direct" : mode);
}

class InvalidWorkflowPackPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWorkflowPackPayloadError";
  }
}

function hasRegisteredWorkflowDefinition(run: Pick<RunRecord, "workflowId" | "workflowVersion">): boolean {
  return run.workflowId !== undefined
    && run.workflowVersion !== undefined
    && workflowDefinition(run.workflowId, run.workflowVersion) !== undefined;
}

function isFrozenApplicabilitySkip(
  run: RunRecord,
  stage: Pick<RunStageRecord, "stageKey" | "status">,
): boolean {
  if (stage.status !== "skipped" || run.resolvedMode === undefined) return false;
  if (stage.stageKey === "plan_review" && run.resolvedMode === "agent_selected") {
    return true;
  }
  if (stage.stageKey === "synthesis") {
    return run.resolvedMode !== "deliberate";
  }
  if (stage.stageKey === "plan" || stage.stageKey === "plan_review") {
    return run.resolvedMode === "direct";
  }
  if (stage.stageKey === "execute") return run.resolvedMode === "plan_only";
  if (stage.stageKey === "review") return run.resolvedMode === "plan_only" || run.yolo;
  return false;
}

function initialStageStatus(
  stageKey: string,
  policy: ResolvedWorkflowPolicy,
): "pending" | "skipped" {
  if (stageKey === "synthesis") {
    return policy.resolvedMode === "deliberate" ? "pending" : "skipped";
  }
  if (stageKey === "plan" || stageKey === "plan_review") {
    return policy.resolvedMode === "direct" ? "skipped" : "pending";
  }
  if (stageKey === "execute") {
    return policy.resolvedMode === "plan_only" ? "skipped" : "pending";
  }
  if (stageKey === "review") {
    return policy.resolvedMode === "plan_only" || policy.yolo ? "skipped" : "pending";
  }
  return "pending";
}

export class AgentRepository {
  private readonly sensitiveValues: readonly string[];
  private readonly profileRegistry: ProfileRegistry;

  constructor(
    private readonly database: DatabaseSync,
    options: RepositoryOptions = {},
  ) {
    this.profileRegistry = options.profileRegistry ?? defaultProfileRegistry;
    this.sensitiveValues = [
      ...new Set([
        ...sensitiveEnvironmentValues(process.env),
        ...(options.sensitiveValues ?? []),
      ]),
    ];
    this.backfillLegacyBindings();
  }

  registerRepository(value: RepositoryCatalogEntry): RepositoryCatalogEntry {
    const entry = repositoryCatalogEntrySchema.parse(value);
    for (const command of entry.testCommands) {
      for (const argument of command) this.controlValue(argument, "Repository test command");
    }
    this.database.prepare(`
      INSERT INTO repository_catalog (
        id, canonical_path, repository_identity, allowed_base_branches_json,
        target_branch, test_commands_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.canonicalPath,
      entry.repositoryIdentity,
      JSON.stringify(entry.allowedBaseBranches),
      entry.targetBranch,
      JSON.stringify(entry.testCommands),
      entry.createdAt,
      entry.updatedAt,
    );
    return this.getRegisteredRepository(entry.id)!;
  }

  getRegisteredRepository(id: string): RepositoryCatalogEntry | undefined {
    const row = this.database.prepare("SELECT * FROM repository_catalog WHERE id = ?").get(id);
    return row ? mapRepositoryCatalogEntry(row) : undefined;
  }

  listRegisteredRepositories(): RepositoryCatalogEntry[] {
    return this.database.prepare("SELECT * FROM repository_catalog ORDER BY created_at, id")
      .all()
      .map(mapRepositoryCatalogEntry);
  }

  createCodingWorkspace(value: CodingWorkspaceRecord): CodingWorkspaceRecord {
    const record = codingWorkspaceRecordSchema.parse(value);
    const existing = this.getCodingWorkspaceByRun(record.runId);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(record)) {
        throw new Error("Coding workspace already exists with different provenance");
      }
      return existing;
    }
    this.database.prepare(`
      INSERT INTO coding_workspaces (
        run_id, work_item_id, repository_id, repository_identity, base_ref, base_commit,
        target_branch, branch_name, worktree_path, status, result_commit, diff_sha256,
        test_evidence_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.runId,
      record.workItemId,
      record.repositoryId,
      record.repositoryIdentity,
      record.baseRef,
      record.baseCommit,
      record.targetBranch,
      record.branchName,
      record.worktreePath,
      record.status,
      record.resultCommit ?? null,
      record.diffSha256 ?? null,
      record.testEvidenceSha256 ?? null,
      record.createdAt,
      record.updatedAt,
    );
    return this.getCodingWorkspaceByRun(record.runId)!;
  }

  getCodingWorkspaceByRun(runId: string): CodingWorkspaceRecord | undefined {
    const row = this.database.prepare("SELECT * FROM coding_workspaces WHERE run_id = ?").get(runId);
    return row ? mapCodingWorkspace(row) : undefined;
  }

  listAppliedCodingWorkspaces(): CodingWorkspaceRecord[] {
    return this.database.prepare("SELECT * FROM coding_workspaces WHERE status = 'applied' ORDER BY created_at, run_id")
      .all()
      .map(mapCodingWorkspace);
  }

  settleCodingWorkspace(
    runId: string,
    update: Pick<CodingWorkspaceRecord, "status"> & Partial<Pick<
      CodingWorkspaceRecord,
      "resultCommit" | "diffSha256" | "testEvidenceSha256"
    >>,
  ): CodingWorkspaceRecord {
    const current = this.getCodingWorkspaceByRun(runId);
    if (current === undefined) throw new Error(`Coding workspace not found: ${runId}`);
    if (current.status === "applied" || current.status === "abandoned") {
      throw new Error("Terminal coding workspace cannot be changed");
    }
    const allowed: Record<CodingWorkspaceRecord["status"], readonly CodingWorkspaceRecord["status"][]> = {
      prepared: ["review_pending", "blocked", "abandoned"],
      review_pending: ["applied", "blocked", "abandoned"],
      blocked: ["abandoned"],
      applied: [],
      abandoned: [],
    };
    if (!allowed[current.status].includes(update.status)) {
      throw new Error(`Invalid coding workspace transition: ${current.status} -> ${update.status}`);
    }
    const next = codingWorkspaceRecordSchema.parse({
      ...current,
      ...update,
      updatedAt: new Date().toISOString(),
    });
    this.database.prepare(`
      UPDATE coding_workspaces
      SET status = ?, result_commit = ?, diff_sha256 = ?, test_evidence_sha256 = ?, updated_at = ?
      WHERE run_id = ?
    `).run(
      next.status,
      next.resultCommit ?? null,
      next.diffSha256 ?? null,
      next.testEvidenceSha256 ?? null,
      next.updatedAt,
      runId,
    );
    return this.getCodingWorkspaceByRun(runId)!;
  }

  ingest(input: unknown): WorkItem {
    const envelope = parseIntakeEnvelope(input);
    this.controlValue(envelope.source, "source");
    this.controlValue(envelope.source_event_id, "source_event_id");
    if (envelope.requested_engine !== undefined) {
      this.controlValue(envelope.requested_engine, "requested_engine");
    }
    const payload = z.json().parse(this.redact(envelope.payload));
    const metadata = envelope.metadata === undefined
      ? undefined
      : z.record(z.string(), z.json()).parse(this.redact(envelope.metadata));
    const title = String(this.redact(envelope.title));
    const sourceUrl = envelope.source_url === undefined
      ? undefined
      : String(this.redact(envelope.source_url));
    const project = envelope.project === undefined
      ? undefined
      : String(this.redact(envelope.project));
    return transaction(this.database, () => {
      const now = new Date().toISOString();
      const id = randomUUID();
      const result = this.database
        .prepare(`
          INSERT INTO work_items (
            id, source, source_event_id, title, workflow, payload_json, source_url,
            requested_engine, classification, project, metadata_json, mode_override, yolo,
            state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbox', ?, ?)
          ON CONFLICT(source, source_event_id) DO NOTHING
        `)
        .run(
          id,
          envelope.source,
          envelope.source_event_id,
          title,
          envelope.workflow,
          JSON.stringify(payload),
          sourceUrl ?? null,
          envelope.requested_engine ?? null,
          envelope.classification ?? null,
          project ?? null,
          metadata === undefined ? null : JSON.stringify(metadata),
          envelope.mode ?? null,
          envelope.yolo === true ? 1 : 0,
          now,
          now,
        );

      const row = this.findBySource(envelope);
      if (!row) throw new Error("Failed to persist work item");
      if (result.changes === 1) {
        this.appendEvent(row.id, undefined, "work.ingested", {
          source: envelope.source,
          source_event_id: envelope.source_event_id,
        }, now);
      }
      return this.requireWorkItem(row.id);
    });
  }

  getWorkItem(id: string): WorkItem | undefined {
    const row = this.database.prepare("SELECT * FROM work_items WHERE id = ?").get(id);
    return row ? mapWorkItem(row) : undefined;
  }

  listWorkItems(): WorkItem[] {
    return this.database
      .prepare("SELECT * FROM work_items ORDER BY created_at, id")
      .all()
      .map(mapWorkItem);
  }

  events(workItemId: string): EventRecord[] {
    return this.database
      .prepare("SELECT * FROM events WHERE work_item_id = ? ORDER BY id")
      .all(workItemId)
      .map((row) => ({
        id: numberValue(row, "id"),
        workItemId: value(row, "work_item_id"),
        runId: optionalString(row, "run_id"),
        type: value(row, "type"),
        data: parseJson(value(row, "data_json")),
        createdAt: value(row, "created_at"),
      }));
  }

  listRuns(workItemId: string): RunRecord[] {
    return this.database
      .prepare("SELECT * FROM runs WHERE work_item_id = ? ORDER BY attempt_number, id")
      .all(workItemId)
      .map(mapRun);
  }

  listRunStages(runId: string): RunStageRecord[] {
    return this.database
      .prepare("SELECT * FROM run_stages WHERE run_id = ? ORDER BY position")
      .all(runId)
      .map(mapRunStage);
  }

  ensureSyntheticAgentStage(
    runId: string,
    attemptToken: string,
    now = new Date(),
  ): RunStageRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      if (run.workflowId !== undefined || run.workflowVersion !== undefined) {
        throw new Error("Synthetic agent stages are only valid for unversioned runs");
      }
      const stages = this.listRunStages(run.id);
      if (stages.length > 0) {
        const stage = stages[0];
        if (
          stages.length !== 1
          || stage?.stageKey !== "execute"
          || stage.kind !== "agent"
          || stage.position !== 0
        ) {
          throw new Error("Unversioned run has inconsistent synthetic stage state");
        }
        return stage;
      }
      const id = randomUUID();
      this.database.prepare(`
        INSERT INTO run_stages (id, run_id, stage_key, kind, position, status)
        VALUES (?, ?, 'execute', 'agent', 0, 'pending')
      `).run(id, run.id);
      return mapRunStage(this.database.prepare("SELECT * FROM run_stages WHERE id = ?").get(id)!);
    });
  }

  listAgentInvocations(workItemId?: string, runId?: string): AgentInvocationRecord[] {
    const rows = workItemId !== undefined && runId !== undefined
      ? this.database.prepare(`
          SELECT * FROM agent_invocations
          WHERE work_item_id = ? AND run_id = ?
          ORDER BY started_at, run_id, stage_key, sequence, id
        `).all(workItemId, runId)
      : workItemId !== undefined
        ? this.database.prepare(`
            SELECT * FROM agent_invocations
            WHERE work_item_id = ?
            ORDER BY started_at, run_id, stage_key, sequence, id
          `).all(workItemId)
        : runId !== undefined
          ? this.database.prepare(`
              SELECT * FROM agent_invocations
              WHERE run_id = ?
              ORDER BY started_at, run_id, stage_key, sequence, id
            `).all(runId)
          : this.database.prepare(`
              SELECT * FROM agent_invocations
              ORDER BY started_at, run_id, stage_key, sequence, id
            `).all();
    return rows.map(mapAgentInvocation);
  }

  startAgentInvocation(
    runId: string,
    attemptToken: string,
    input: StartAgentInvocationInput,
    now = new Date(),
  ): AgentInvocationRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      if (input.workItemId !== run.workItemId) {
        throw new Error("Invocation work item does not match run");
      }
      const stageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = ?")
        .get(run.id, input.stageKey);
      if (!stageRow) throw new Error(`Run stage not found: ${input.stageKey}`);
      const stage = mapRunStage(stageRow);
      if (stage.kind !== "agent" || stage.status !== "running") {
        throw new Error(`Run stage is not active for agent invocation: ${input.stageKey}`);
      }

      const suppliedProfile = parseAgentProfile(input.resolvedProfile.profile);
      const profile = this.profileRegistry.profiles.find(({ id }) => id === suppliedProfile.id);
      if (!profile) throw new Error(`Agent profile is not registered: ${suppliedProfile.id}`);
      const registeredHash = profileHash(profile);
      const profileBytes = canonicalProfileBytes(profile);
      if (
        canonicalProfileBytes(suppliedProfile) !== canonicalProfileBytes(profile)
        || input.resolvedProfile.profileHash !== registeredHash
      ) {
        throw new Error("Agent profile hash mismatch");
      }
      this.controlValue(profileBytes, "Agent profile");
      const role = input.role.trim();
      if (role.length === 0) throw new Error("Invocation role is required");
      for (const [storedValue, label] of [
        [input.workItemId, "work item id"],
        [input.stageKey, "stage key"],
        [role, "invocation role"],
        [profile.id, "profile id"],
        [profile.version, "profile version"],
        [profile.adapter, "profile adapter"],
        [profile.providerFamily, "provider family"],
        [profile.executionLocation, "execution location"],
      ] as const) {
        this.controlValue(storedValue, label);
      }
      if (profile.modelId !== undefined) this.controlValue(profile.modelId, "model id");

      const sequenceRow = this.database.prepare(`
        SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence
        FROM agent_invocations
        WHERE run_id = ? AND stage_key = ?
      `).get(run.id, stage.stageKey);
      if (!sequenceRow) throw new Error("Failed to allocate agent invocation sequence");
      const sequence = numberValue(sequenceRow, "next_sequence");
      const id = randomUUID();
      this.database.prepare(`
        INSERT INTO agent_invocations (
          id, work_item_id, run_id, stage_key, role, sequence,
          profile_id, profile_version, profile_hash, adapter, provider_family,
          model_id, execution_location, profile_json, status, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `).run(
        id,
        run.workItemId,
        run.id,
        stage.stageKey,
        role,
        sequence,
        profile.id,
        profile.version,
        registeredHash,
        profile.adapter,
        profile.providerFamily,
        profile.modelId ?? null,
        profile.executionLocation,
        profileBytes,
        timestamp,
      );
      return mapAgentInvocation(
        this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(id)!,
      );
    });
  }

  finishAgentInvocation(
    invocationId: string,
    runId: string,
    attemptToken: string,
    result: FinishAgentInvocationInput,
    now = new Date(),
  ): AgentInvocationRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      const row = this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(invocationId);
      if (!row) throw new Error(`Agent invocation not found: ${invocationId}`);
      const invocation = mapAgentInvocation(row);
      if (invocation.runId !== runId) throw new Error("Agent invocation does not belong to run");
      if (invocation.status !== "running") throw new Error("Agent invocation is already settled");
      return this.settleAgentInvocation(invocation, result, timestamp);
    });
  }

  recoverOpenAgentInvocation(
    runId: string,
    recoveryToken: string,
    outcome: FinishAgentInvocationInput,
    now = new Date(),
  ): AgentInvocationRecord | undefined {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      this.requireActiveRecoveryRun(runId, recoveryToken, timestamp);
      const row = this.database.prepare(`
        SELECT * FROM agent_invocations
        WHERE run_id = ? AND status = 'running'
        ORDER BY started_at DESC, sequence DESC, id DESC
        LIMIT 1
      `).get(runId);
      if (!row) return undefined;
      return this.settleAgentInvocation(mapAgentInvocation(row), outcome, timestamp);
    });
  }

  listHumanGates(workItemId?: string): HumanGateRecord[] {
    const rows = workItemId === undefined
      ? this.database
          .prepare("SELECT * FROM human_gates ORDER BY requested_at, run_id, round")
          .all()
      : this.database
          .prepare(`
            SELECT * FROM human_gates
            WHERE work_item_id = ?
            ORDER BY requested_at, run_id, round
          `)
          .all(workItemId);
    return rows.map(mapHumanGate);
  }

  getRunWorkflowDefinition(runId: string): WorkflowDefinition {
    const run = this.requireRun(runId);
    if (!run.workflowId || !run.workflowVersion) {
      throw new Error(`Run has no staged workflow definition: ${runId}`);
    }
    const builtIn = workflowDefinition(run.workflowId, run.workflowVersion);
    if (!builtIn) {
      throw new Error(`Unknown workflow definition: ${run.workflowId}@${run.workflowVersion}`);
    }
    const stored = this.database
      .prepare(`
        SELECT definition_json, definition_hash FROM workflow_versions
        WHERE workflow_id = ? AND version = ?
      `)
      .get(run.workflowId, run.workflowVersion);
    const builtInHash = this.hashPayload(JSON.stringify(builtIn));
    if (
      !stored
      || value(stored, "definition_hash") !== this.hashPayload(value(stored, "definition_json"))
      || value(stored, "definition_hash") !== builtInHash
    ) {
      throw new Error(`Workflow definition hash mismatch: ${run.workflowId}@${run.workflowVersion}`);
    }
    return parseWorkflowDefinition(parseJson(value(stored, "definition_json")));
  }

  transitionRunStage(
    runId: string,
    attemptToken: string,
    stageKey: string,
    status: RunStageStatus,
    result: RunStageResult = {},
    now = new Date(),
  ): RunStageRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      const row = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = ?")
        .get(runId, stageKey);
      if (!row) throw new Error(`Run stage not found: ${stageKey}`);
      const stage = mapRunStage(row);
      if (
        stage.kind === "human_gate"
        && stage.status === "waiting_for_human"
        && (status === "passed" || status === "failed")
      ) {
        throw new Error("Human gate must be resolved through a review decision");
      }
      const allowed = stage.kind === "human_gate"
        ? stage.status === "pending" && status === "waiting_for_human"
        : (stage.status === "pending" || stage.status === "retrying") && status === "running"
          || stage.status === "running" && (status === "passed" || status === "failed" || status === "cancelled");
      const skipping = stage.status === "pending" && status === "skipped";
      if (!allowed && !skipping) {
        throw new Error(`Invalid stage transition: ${stage.status} -> ${status}`);
      }

      const earlier = this.database
        .prepare("SELECT stage_key, status FROM run_stages WHERE run_id = ? AND position < ? ORDER BY position")
        .all(runId, stage.position)
        .map((earlierRow) => ({
          stageKey: value(earlierRow, "stage_key"),
          status: value(earlierRow, "status") as RunStageStatus,
        }));
      if (status === "running" || status === "waiting_for_human") {
        if (earlier.some((earlierStage) => (
          earlierStage.status !== "passed"
          && !isFrozenApplicabilitySkip(run, earlierStage)
        ))) {
          throw new Error(`Earlier stages must pass before ${stageKey} can start`);
        }
      }
      if (skipping && !earlier.some((earlierStage) => (
        earlierStage.status === "failed" || earlierStage.status === "cancelled"
      ))) {
        throw new Error(`Stage ${stageKey} can only be skipped after an earlier failure or cancellation`);
      }

      const startingNonHumanStage = stage.kind !== "human_gate" && status === "running";
      if (
        startingNonHumanStage
        && hasRegisteredWorkflowDefinition(run)
      ) {
        const definition = this.getRunWorkflowDefinition(runId);
        const stageDefinition = definition.stages.find((candidate) => candidate.key === stageKey);
        if (!stageDefinition || stage.attemptCount >= stageDefinition.maxAttempts) {
          throw new Error(`Stage attempt limit reached: ${stageKey}`);
        }
      }

      const output = result.output === undefined ? undefined : String(this.redact(result.output));
      const errorSummary = result.errorSummary === undefined
        ? undefined
        : String(this.redact(result.errorSummary));
      const starts = status === "running" || status === "waiting_for_human";
      const ends = status === "passed" || status === "failed" || status === "skipped" || status === "cancelled";
      this.database.prepare(`
        UPDATE run_stages
        SET status = ?,
            started_at = CASE WHEN ? = 1 THEN ? ELSE started_at END,
            ended_at = CASE WHEN ? = 1 THEN ? ELSE ended_at END,
            output_text = ?, error_summary = ?,
            attempt_count = attempt_count + CASE WHEN ? = 1 THEN 1 ELSE 0 END
        WHERE id = ?
      `).run(
        status,
        starts ? 1 : 0,
        timestamp,
        ends ? 1 : 0,
        timestamp,
        output ?? null,
        errorSummary ?? null,
        startingNonHumanStage ? 1 : 0,
        stage.id,
      );
      this.appendEvent(run.workItemId, runId, "stage.transitioned", {
        stage_key: stageKey,
        from: stage.status,
        to: status,
        attempt_count: stage.attemptCount + (startingNonHumanStage ? 1 : 0),
      }, timestamp);
      return mapRunStage(this.database.prepare("SELECT * FROM run_stages WHERE id = ?").get(stage.id)!);
    });
  }

  continueRunStageAfterInput(
    runId: string,
    attemptToken: string,
    stageKey: string,
    gateId: string,
    now = new Date(),
  ): RunStageRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();

      const gateRow = this.database
        .prepare("SELECT * FROM human_gates WHERE id = ?")
        .get(gateId);
      if (!gateRow) throw new Error(`Input gate not found: ${gateId}`);
      const gate = mapHumanGate(gateRow);
      if (gate.runId !== run.id || gate.stageKey !== stageKey) {
        throw new Error("Input gate does not belong to this run stage");
      }
      if (gate.status !== "responded") {
        throw new Error("Input gate has not been responded to");
      }
      const newestGate = this.database.prepare(`
        SELECT id FROM human_gates
        WHERE run_id = ? AND kind = 'input'
        ORDER BY round DESC
        LIMIT 1
      `).get(run.id);
      if (!newestGate || value(newestGate, "id") !== gate.id) {
        throw new Error("Input gate is not the newest gate for this run");
      }

      const stageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = ?")
        .get(run.id, stageKey);
      if (!stageRow) throw new Error(`Run stage not found: ${stageKey}`);
      const stage = mapRunStage(stageRow);
      if (stage.status !== "waiting_for_human") {
        throw new Error(`Invalid stage transition: ${stage.status} -> running`);
      }
      const updated = this.database
        .prepare("UPDATE run_stages SET status = 'running' WHERE id = ? AND status = 'waiting_for_human'")
        .run(stage.id);
      if (updated.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(run.workItemId, run.id, "stage.transitioned", {
        stage_key: stage.stageKey,
        from: "waiting_for_human",
        to: "running",
        attempt_count: stage.attemptCount,
      }, timestamp);
      return mapRunStage(this.database.prepare("SELECT * FROM run_stages WHERE id = ?").get(stage.id)!);
    });
  }

  retryFailureCount(workItemId: string): number {
    const row = this.database
      .prepare(`
        SELECT COUNT(*) AS failures FROM runs
        WHERE work_item_id = ? AND status = 'failed' AND retry_consumed = 1
      `)
      .get(workItemId);
    return numberValue(row!, "failures");
  }

  listStaleRuns(now = new Date()): RunRecord[] {
    return this.database
      .prepare(`
        SELECT * FROM runs
        WHERE status IN ('claimed', 'running', 'cancelling')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < ?
        ORDER BY started_at, id
      `)
      .all(now.toISOString())
      .map(mapRun);
  }

  pauseRunForInput(
    runId: string,
    attemptToken: string,
    request: InputGateRequest,
    clarificationLimit = 3,
  ): PauseForInputResult {
    return transaction(this.database, () => {
      const timestamp = new Date().toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      const item = this.requireWorkItem(run.workItemId);
      if (item.state !== "running") throw new RunAttemptNotActiveError();

      const sanitizedRequest = inputGateRequestSchema.parse(this.redact(request));
      const requestJson = JSON.stringify(sanitizedRequest);
      const requestHash = this.hashPayload(requestJson);
      const priorGates = this.database
        .prepare("SELECT * FROM human_gates WHERE run_id = ? AND kind = 'input' ORDER BY round")
        .all(run.id)
        .map(mapHumanGate);
      if (
        priorGates.length === 0
        && (!Number.isSafeInteger(clarificationLimit) || clarificationLimit < 1)
      ) {
        throw new Error("Clarification limit must be a positive integer");
      }
      const limitSnapshot = priorGates[0]?.limitSnapshot ?? clarificationLimit;
      const round = priorGates.length + 1;

      let executeStage: RunStageRecord | undefined;
      const executeStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'execute'")
        .get(run.id);
      if (executeStageRow !== undefined) {
        executeStage = mapRunStage(executeStageRow);
        if (executeStage.kind !== "agent") throw new Error("Execute stage is not an agent stage");
        if (executeStage.status !== "running") {
          throw new Error(`Invalid stage transition: ${executeStage.status} -> waiting_for_human`);
        }
      }

      if (round > limitSnapshot) {
        const errorSummary = "Clarification limit exhausted";
        this.settleRunStages(run, "failed", timestamp, { errorSummary });
        this.database.prepare(`
          UPDATE runs
          SET status = 'failed', process_id = NULL, process_group_id = NULL,
              process_started_at = NULL, process_ownership_token = NULL,
              lease_expires_at = NULL, ended_at = ?, error_summary = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ?
        `).run(timestamp, errorSummary, timestamp, run.id, attemptToken);
        this.appendEvent(item.id, run.id, "run.finished", {
          state: "blocked",
          exit_code: null,
          error_summary: errorSummary,
        }, timestamp);
        assertTransition(item.state, "blocked");
        this.database
          .prepare("UPDATE work_items SET state = 'blocked', updated_at = ? WHERE id = ?")
          .run(timestamp, item.id);
        this.appendEvent(item.id, run.id, "work.transitioned", {
          from: item.state,
          to: "blocked",
        }, timestamp);
        this.appendEvent(item.id, run.id, "gate.limit_exhausted", {
          limit: limitSnapshot,
        }, timestamp);
        return { kind: "limit_exhausted", workItem: this.requireWorkItem(item.id) };
      }

      if (executeStage !== undefined) {
        const updated = this.database
          .prepare(`
            UPDATE run_stages SET status = 'waiting_for_human'
            WHERE id = ? AND status = 'running'
          `)
          .run(executeStage.id);
        if (updated.changes !== 1) throw new RunAttemptNotActiveError();
        this.appendEvent(item.id, run.id, "stage.transitioned", {
          stage_key: executeStage.stageKey,
          from: executeStage.status,
          to: "waiting_for_human",
          attempt_count: executeStage.attemptCount,
        }, timestamp);
      }

      const gateId = randomUUID();
      const { bindingJson, bindingHash } = this.createExecutionBinding({
        workItemId: item.id,
        runId: run.id,
        stageKey: executeStage?.stageKey ?? null,
        requestHash,
        payloadHash: null,
      });
      this.database.prepare(`
        INSERT INTO human_gates (
          id, work_item_id, run_id, stage_key, kind, status, round, limit_snapshot,
          request_hash, request_json, binding_json, binding_hash, requested_at
        ) VALUES (?, ?, ?, ?, 'input', 'pending', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        gateId,
        item.id,
        run.id,
        executeStage?.stageKey ?? null,
        round,
        limitSnapshot,
        requestHash,
        requestJson,
        bindingJson,
        bindingHash,
        timestamp,
      );
      this.database.prepare(`
        UPDATE runs
        SET status = 'running', process_id = NULL, process_group_id = NULL,
            process_started_at = NULL, process_ownership_token = NULL,
            lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ?
      `).run(timestamp, run.id, attemptToken);
      assertTransition(item.state, "needs_input");
      this.database
        .prepare("UPDATE work_items SET state = 'needs_input', updated_at = ? WHERE id = ?")
        .run(timestamp, item.id);
      this.appendEvent(item.id, run.id, "gate.requested", {
        gate_id: gateId,
        round,
        limit: limitSnapshot,
        request_hash: requestHash,
      }, timestamp);
      this.insertNotification({
        kind: "input_requested",
        workItemId: item.id,
        runId: run.id,
        dedupeKey: `input_requested:${gateId}`,
        payload: { gate_id: gateId, binding_hash: bindingHash },
      }, timestamp);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "needs_input",
      }, timestamp);
      return {
        kind: "waiting",
        gate: this.requireHumanGate(gateId),
        workItem: this.requireWorkItem(item.id),
      };
    });
  }

  pauseRunForPlanReview(
    runId: string,
    attemptToken: string,
    input: PausePlanReviewInput,
  ): PausePlanReviewResult {
    return transaction(this.database, () => {
      const timestamp = new Date().toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      const item = this.requireWorkItem(run.workItemId);
      if (item.state !== "running") throw new RunAttemptNotActiveError();
      const artifact = this.requireExactPlanArtifact(
        input.artifactId,
        input.artifactHash,
        item.id,
        run.id,
      );
      const duplicate = this.database.prepare(`
        SELECT payload_json FROM reviews
        WHERE run_id = ? AND action = 'agent.plan'
      `).all(run.id).some((row) => {
        const parsed = planReviewPayloadSchema.safeParse(JSON.parse(value(row, "payload_json")));
        return parsed.success && parsed.data.artifact_id === artifact.id;
      });
      if (duplicate) throw new Error("Plan artifact already has a review");

      const planRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan'")
        .get(run.id);
      const reviewStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan_review'")
        .get(run.id);
      const synthesisStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'synthesis'")
        .get(run.id);
      if (!planRow || !reviewStageRow) throw new Error("Run has no plan review stages");
      const planStage = mapRunStage(planRow);
      const reviewStage = mapRunStage(reviewStageRow);
      const synthesisStage = synthesisStageRow === undefined
        ? undefined
        : mapRunStage(synthesisStageRow);
      const hasActiveSynthesis = synthesisStage !== undefined && synthesisStage.status !== "skipped";
      if (!hasActiveSynthesis && planStage.status !== "running") {
        throw new Error(`Invalid stage transition: ${planStage.status} -> passed`);
      }
      if (
        hasActiveSynthesis
        && (planStage.status !== "passed" || synthesisStage.status !== "running")
      ) {
        throw new Error("Deliberate plan review requires completed candidates and active synthesis");
      }
      if (reviewStage.status !== "pending") {
        throw new Error(`Invalid stage transition: ${reviewStage.status} -> waiting_for_human`);
      }
      if (this.hasPendingReview(item.id)) throw new Error("Work item already has a pending review");

      if (!hasActiveSynthesis) {
        this.updateSettledStage(run, planStage, "passed", timestamp);
      } else {
        this.updateSettledStage(run, synthesisStage, "passed", timestamp);
      }
      this.updateSettledStage(run, reviewStage, "waiting_for_human", timestamp);
      const payload = {
        artifact_id: artifact.id,
        artifact_sha256: input.artifactHash,
      };
      const review = this.insertReview(item.id, {
        runId: run.id,
        action: "agent.plan",
        payload,
        payloadHash: this.reviewPayloadHash(payload),
      }, timestamp, true);
      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET status = 'running', process_id = NULL, process_group_id = NULL,
            process_started_at = NULL, process_ownership_token = NULL,
            lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ?
          AND status IN ('claimed', 'running') AND lease_expires_at IS NOT NULL
      `).run(timestamp, run.id, attemptToken);
      if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
      assertTransition(item.state, "needs_review");
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = 'needs_review', updated_at = ? WHERE id = ? AND state = 'running'")
        .run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "needs_review",
      }, timestamp);
      return {
        review,
        workItem: this.requireWorkItem(item.id),
      };
    });
  }

  resolveAgentSelectedDirect(runId: string, attemptToken: string): void {
    transaction(this.database, () => {
      const timestamp = new Date().toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      if (run.resolvedMode !== "agent_selected") {
        throw new Error("Run is not agent-selected");
      }
      const item = this.requireWorkItem(run.workItemId);
      if (item.state !== "running") throw new RunAttemptNotActiveError();
      const priorPlanReview = this.database.prepare(`
        SELECT 1 AS present FROM reviews
        WHERE run_id = ? AND action = 'agent.plan'
        LIMIT 1
      `).get(run.id);
      if (priorPlanReview !== undefined) {
        throw new Error("Agent-selected revision requires a plan");
      }
      const stages = this.listRunStages(run.id);
      const prepare = stages.find(({ stageKey }) => stageKey === "prepare");
      const plan = stages.find(({ stageKey }) => stageKey === "plan");
      const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
      const execute = stages.find(({ stageKey }) => stageKey === "execute");
      const review = stages.find(({ stageKey }) => stageKey === "review");
      if (
        prepare?.status !== "passed"
        || plan?.status !== "running"
        || planReview?.status !== "pending"
        || execute?.status !== "pending"
        || review?.status !== "pending"
      ) {
        throw new Error("Agent-selected direct decision has invalid stage state");
      }
      this.updateSettledStage(run, plan, "passed", timestamp);
      this.updateSettledStage(run, planReview, "skipped", timestamp);
    });
  }

  transition(id: string, to: WorkState): WorkItem {
    return transaction(this.database, () => {
      const item = this.requireWorkItem(id);
      if (to === "running" || item.state === "running") {
        throw new Error("Run-owned transition must use claimNext() or finishRun()");
      }
      if (item.state === "needs_review" && this.hasPendingReview(id)) {
        throw new Error("Pending review must be resolved through a review decision");
      }
      if (item.state === "needs_input" && this.hasPendingInputGate(id)) {
        throw new Error("Pending input gate must be resolved through an input decision");
      }
      const activeRun = this.database.prepare(`
        SELECT 1 AS present FROM runs
        WHERE work_item_id = ? AND status IN ('claimed', 'running', 'cancelling')
        LIMIT 1
      `).get(id);
      if (activeRun !== undefined) {
        throw new Error("Active run must be cancelled through requestCancellation");
      }
      assertTransition(item.state, to);
      const now = new Date().toISOString();
      this.database.prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ?").run(to, now, id);
      this.appendEvent(id, undefined, "work.transitioned", { from: item.state, to }, now);
      return this.requireWorkItem(id);
    });
  }

  claimInputContinuation(options: ClaimOptions = {}): ClaimedRun | undefined {
    return transaction(this.database, () => {
      const candidate = this.database.prepare(`
        SELECT work_items.id AS work_item_id, runs.id AS run_id
        FROM work_items
        JOIN runs ON runs.work_item_id = work_items.id
        JOIN human_gates ON human_gates.run_id = runs.id
        WHERE work_items.state = 'ready'
          AND runs.status = 'running'
          AND runs.lease_expires_at IS NULL
          AND human_gates.kind = 'input'
          AND human_gates.status = 'responded'
          AND NOT EXISTS (
            SELECT 1 FROM remote_jobs
            WHERE remote_jobs.run_id = runs.id
              AND remote_jobs.terminal_at IS NULL
          )
          AND human_gates.round = (
            SELECT MAX(newest.round)
            FROM human_gates AS newest
            WHERE newest.run_id = runs.id AND newest.kind = 'input'
          )
        ORDER BY work_items.created_at, work_items.id
        LIMIT 1
      `).get();
      if (!candidate) return undefined;

      const timestamp = (options.now ?? new Date()).toISOString();
      const leaseMs = options.leaseMs ?? 30_000;
      const leaseExpiresAt = new Date(Date.parse(timestamp) + leaseMs).toISOString();
      const workItemId = value(candidate, "work_item_id");
      const runId = value(candidate, "run_id");
      const item = this.requireWorkItem(workItemId);
      const run = this.requireRun(runId);
      const attemptToken = randomUUID();
      assertTransition(item.state, "running");
      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET attempt_token = ?, lease_expires_at = ?, process_id = NULL,
            process_group_id = NULL, process_started_at = NULL,
            process_ownership_token = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status = 'running'
          AND lease_expires_at IS NULL
      `).run(attemptToken, leaseExpiresAt, timestamp, run.id, run.attemptToken);
      if (updatedRun.changes !== 1) return undefined;
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = 'running', updated_at = ? WHERE id = ? AND state = 'ready'")
        .run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "run.continued", {
        attempt: run.attemptNumber,
      }, timestamp);
      return {
        workItem: this.requireWorkItem(item.id),
        run: this.requireRun(run.id),
      };
    });
  }

  claimPlanContinuation(options: ClaimOptions = {}): ClaimedRun | undefined {
    return transaction(this.database, () => {
      const candidate = this.database.prepare(`
        SELECT work_items.id AS work_item_id, runs.id AS run_id
        FROM work_items
        JOIN runs ON runs.work_item_id = work_items.id
        JOIN run_stages AS plan
          ON plan.run_id = runs.id AND plan.stage_key = 'plan'
        JOIN run_stages AS plan_review
          ON plan_review.run_id = runs.id AND plan_review.stage_key = 'plan_review'
        WHERE work_items.state = 'ready'
          AND runs.status = 'running'
          AND runs.lease_expires_at IS NULL
          AND (
            (plan.status = 'retrying' AND plan_review.status = 'pending')
            OR (plan.status = 'passed' AND plan_review.status = 'passed')
          )
          AND EXISTS (
            SELECT 1 FROM reviews
            WHERE reviews.run_id = runs.id
              AND reviews.action = 'agent.plan'
              AND reviews.status IN ('approved', 'rejected')
          )
          AND NOT EXISTS (
            SELECT 1 FROM reviews
            WHERE reviews.run_id = runs.id
              AND reviews.action = 'agent.plan'
              AND reviews.status = 'pending'
          )
        ORDER BY work_items.created_at, work_items.id
        LIMIT 1
      `).get();
      if (!candidate) return undefined;

      const timestamp = (options.now ?? new Date()).toISOString();
      const leaseMs = options.leaseMs ?? 30_000;
      const leaseExpiresAt = new Date(Date.parse(timestamp) + leaseMs).toISOString();
      const item = this.requireWorkItem(value(candidate, "work_item_id"));
      const run = this.requireRun(value(candidate, "run_id"));
      const latestReviewRow = this.database.prepare(`
        SELECT * FROM reviews
        WHERE run_id = ? AND action = 'agent.plan'
        ORDER BY requested_at DESC, rowid DESC
        LIMIT 1
      `).get(run.id);
      if (!latestReviewRow) throw new Error("Plan continuation has no plan decision");
      const latestReview = mapReview(latestReviewRow);
      const payload = this.parseVerifiedPlanReviewPayload(latestReviewRow, latestReview.payloadHash);
      this.requireExactPlanArtifact(
        payload.artifact_id,
        payload.artifact_sha256,
        item.id,
        run.id,
      );
      const stages = this.listRunStages(run.id);
      const planStatus = stages.find(({ stageKey }) => stageKey === "plan")?.status;
      const reviewStatus = stages.find(({ stageKey }) => stageKey === "plan_review")?.status;
      if (
        (latestReview.status === "approved" && (planStatus !== "passed" || reviewStatus !== "passed"))
        || (latestReview.status === "rejected" && (planStatus !== "retrying" || reviewStatus !== "pending"))
      ) {
        throw new Error("Plan continuation state does not match its latest decision");
      }

      const attemptToken = randomUUID();
      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET attempt_token = ?, lease_expires_at = ?, process_id = NULL,
            process_group_id = NULL, process_started_at = NULL,
            process_ownership_token = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status = 'running'
          AND lease_expires_at IS NULL
      `).run(attemptToken, leaseExpiresAt, timestamp, run.id, run.attemptToken);
      if (updatedRun.changes !== 1) return undefined;
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = 'running', updated_at = ? WHERE id = ? AND state = 'ready'")
        .run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "run.continued", {
        attempt: run.attemptNumber,
      }, timestamp);
      return {
        workItem: this.requireWorkItem(item.id),
        run: this.requireRun(run.id),
      };
    });
  }

  claimNext(options: ClaimOptions = {}): ClaimedRun | undefined {
    return transaction(this.database, () => {
      for (;;) {
      const candidate = this.database
        .prepare(`
          SELECT id, state, workflow, payload_json, requested_engine, mode_override, yolo
          FROM work_items
          WHERE state = 'ready'
            AND NOT EXISTS (
              SELECT 1 FROM runs
              WHERE runs.work_item_id = work_items.id
                AND runs.status IN ('claimed', 'running', 'cancelling')
            )
          ORDER BY created_at, id
          LIMIT 1
        `)
        .get();
      if (!candidate) return undefined;

      const now = (options.now ?? new Date()).toISOString();
      const leaseMs = options.leaseMs ?? 30_000;
      const leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      const workItemId = value(candidate, "id");
      const engine = this.controlValue(
        options.engine ?? optionalString(candidate, "requested_engine") ?? "codex",
        "engine",
      );
      const id = randomUUID();
      const attemptToken = randomUUID();
      const attemptRow = this.database
        .prepare("SELECT COUNT(*) AS attempts FROM runs WHERE work_item_id = ?")
        .get(workItemId);
      const attemptNumber = numberValue(attemptRow!, "attempts") + 1;
      const workflow = value(candidate, "workflow");
      const selectedMode = (optionalString(candidate, "mode_override") ?? "workflow_default") as WorkflowMode;
      const yolo = booleanValue(candidate, "yolo");
      let definition: WorkflowDefinition | undefined;
      let policy: ResolvedWorkflowPolicy | undefined;
      try {
        definition = claimWorkflowDefinition(
          workflow,
          selectedMode,
          yolo,
          parseJson(value(candidate, "payload_json")),
        );
        policy = definition === undefined
          ? undefined
          : resolveWorkflowPolicy(definition, {
              mode: selectedMode,
              yolo,
            });
      } catch (error) {
        if (
          !(error instanceof UnsupportedWorkflowModeError)
          && !(error instanceof InvalidWorkflowPackPayloadError)
        ) throw error;
        const reason = String(this.sanitizeForPersistence(error.message));
        assertTransition(value(candidate, "state") as WorkState, "blocked");
        this.database.prepare("UPDATE work_items SET state = 'blocked', updated_at = ? WHERE id = ? AND state = 'ready'")
          .run(now, workItemId);
        this.appendEvent(workItemId, undefined, "work.rejected", { reason }, now);
        this.appendEvent(workItemId, undefined, "work.transitioned", {
          from: value(candidate, "state"), to: "blocked",
        }, now);
        continue;
      }
      if (definition) this.registerWorkflowDefinition(definition, now);

      assertTransition(value(candidate, "state") as WorkState, "running");
      this.database
        .prepare("UPDATE work_items SET state = 'running', updated_at = ? WHERE id = ? AND state = 'ready'")
        .run(now, workItemId);
      this.database
        .prepare(`
          INSERT INTO runs (
            id, work_item_id, status, engine, attempt_number, attempt_token, lease_expires_at,
            started_at, workflow_id, workflow_version, selected_mode, resolved_mode, yolo,
            reduced_deliberation, policy_snapshot_json, policy_snapshot_hash, created_at, updated_at
          ) VALUES (?, ?, 'claimed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          workItemId,
          engine,
          attemptNumber,
          attemptToken,
          leaseExpiresAt,
          now,
          definition?.id ?? null,
          definition?.version ?? null,
          policy?.selectedMode ?? null,
          policy?.resolvedMode ?? null,
          policy?.yolo === true ? 1 : 0,
          policy?.reducedDeliberation === true ? 1 : 0,
          policy?.snapshot ?? null,
          policy?.snapshotHash ?? null,
          now,
          now,
        );
      if (definition && policy) {
        const insertStage = this.database.prepare(`
          INSERT INTO run_stages (id, run_id, stage_key, kind, position, status, ended_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        definition.stages.forEach((stage, position) => {
          const status = initialStageStatus(stage.key, policy);
          insertStage.run(
            randomUUID(),
            id,
            stage.key,
            stage.kind,
            position,
            status,
            status === "skipped" ? now : null,
          );
        });
      }
      this.appendEvent(workItemId, id, "run.claimed", { engine, attempt: attemptNumber }, now);

      return {
        workItem: this.requireWorkItem(workItemId),
        run: this.requireRun(id),
      };
      }
    });
  }

  heartbeat(runId: string, attemptToken: string, leaseMs = 30_000, now = new Date()): boolean {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
      const result = this.database
        .prepare(`
          UPDATE runs
          SET status = CASE WHEN status = 'claimed' THEN 'running' ELSE status END,
              lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
            AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
        `)
        .run(leaseExpiresAt, timestamp, runId, attemptToken, timestamp);
      if (result.changes === 0) return false;
      const run = this.requireRun(runId);
      this.appendEvent(run.workItemId, runId, "run.heartbeat", { lease_expires_at: leaseExpiresAt }, timestamp);
      return true;
    });
  }

  assertRunAttemptActive(runId: string, attemptToken: string, now = new Date()): RunRecord {
    const run = this.requireActiveRunAttempt(runId, attemptToken, now.toISOString());
    if (run.status === "cancelling") throw new RunAttemptNotActiveError();
    return run;
  }

  recordRunEvent(
    runId: string,
    attemptToken: string,
    type: string,
    data: unknown,
    now = new Date(),
  ): EventRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      const eventType = this.controlValue(type, "event type");
      return this.appendEvent(run.workItemId, run.id, eventType, data, timestamp);
    });
  }

  recordRunArtifact(
    runId: string,
    attemptToken: string,
    input: CreateArtifactInput,
    now = new Date(),
  ): ArtifactRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      return this.insertArtifact(run.workItemId, run.id, input, timestamp);
    });
  }

  recordReducedDeliberation(
    runId: string,
    attemptToken: string,
    now = new Date(),
  ): RunRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      if (run.status === "cancelling") throw new RunAttemptNotActiveError();
      if (run.resolvedMode !== "deliberate" || run.policySnapshot === undefined) {
        throw new Error("Run is not eligible for reduced deliberation");
      }
      if (run.reducedDeliberation) return run;
      const snapshot = JSON.parse(run.policySnapshot) as Record<string, unknown>;
      const updatedSnapshot = JSON.stringify({ ...snapshot, reducedDeliberation: true });
      const updatedHash = createHash("sha256").update(updatedSnapshot).digest("hex");
      const updated = this.database.prepare(`
        UPDATE runs
        SET reduced_deliberation = 1, policy_snapshot_json = ?, policy_snapshot_hash = ?, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND reduced_deliberation = 0
      `).run(updatedSnapshot, updatedHash, timestamp, run.id, attemptToken);
      if (updated.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(run.workItemId, run.id, "deliberation.reduced", {}, timestamp);
      return this.requireRun(run.id);
    });
  }

  recordDeliberationCandidate(
    runId: string,
    attemptToken: string,
    input: RecordDeliberationCandidateInput,
    now = new Date(),
  ): DeliberationCandidateRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      this.validateDeliberationInput(run, input.workItemId, input.round, {
        invocationId: input.invocationId,
        artifactId: input.candidateArtifactId,
        plannerOrdinal: input.plannerOrdinal,
      });
      this.requireRunInvocation(run, input.invocationId);
      this.requireRunArtifact(run, input.candidateArtifactId, "agent.plan_candidate", "Candidate");
      this.database.prepare(`
        INSERT INTO deliberation_candidates (
          work_item_id, run_id, round, planner_ordinal, invocation_id, candidate_artifact_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.workItemId,
        run.id,
        input.round,
        input.plannerOrdinal,
        input.invocationId,
        input.candidateArtifactId,
        timestamp,
      );
      this.appendEvent(run.workItemId, run.id, "deliberation.candidate_recorded", {
        round: input.round,
        planner_ordinal: input.plannerOrdinal,
        invocation_id: input.invocationId,
        candidate_artifact_id: input.candidateArtifactId,
      }, timestamp);
      return mapDeliberationCandidate(this.database.prepare(`
        SELECT * FROM deliberation_candidates
        WHERE run_id = ? AND round = ? AND planner_ordinal = ?
      `).get(run.id, input.round, input.plannerOrdinal)!);
    });
  }

  listDeliberationCandidates(
    workItemId: string,
    runId: string,
  ): readonly DeliberationCandidateRecord[] {
    this.requireDeliberationRun(workItemId, runId);
    return Object.freeze(this.database.prepare(`
      SELECT * FROM deliberation_candidates
      WHERE work_item_id = ? AND run_id = ?
      ORDER BY round, planner_ordinal
    `).all(workItemId, runId).map(mapDeliberationCandidate));
  }

  recordDeliberationSynthesis(
    runId: string,
    attemptToken: string,
    input: RecordDeliberationSynthesisInput,
    now = new Date(),
  ): DeliberationSynthesisRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      this.validateDeliberationInput(run, input.workItemId, input.round, {
        invocationId: input.invocationId,
        artifactId: input.synthesizedArtifactId,
      });
      if (input.candidateIds.length === 0) {
        throw new Error("Deliberation synthesis requires at least one candidate");
      }
      if (new Set(input.candidateIds).size !== input.candidateIds.length) {
        throw new Error("Deliberation synthesis candidates must be unique");
      }
      this.requireRunInvocation(run, input.invocationId);
      this.requireRunArtifact(run, input.synthesizedArtifactId, "agent.plan", "Synthesis");
      for (const candidateId of input.candidateIds) {
        this.controlValue(candidateId, "candidate artifact id");
        const candidate = this.database.prepare(`
          SELECT candidate_artifact_id FROM deliberation_candidates
          WHERE run_id = ? AND round = ? AND candidate_artifact_id = ?
        `).get(run.id, input.round, candidateId);
        if (!candidate) throw new Error("Synthesis candidate does not belong to this run and round");
      }
      this.database.prepare(`
        INSERT INTO deliberation_syntheses (
          work_item_id, run_id, round, invocation_id, synthesized_artifact_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        run.workItemId,
        run.id,
        input.round,
        input.invocationId,
        input.synthesizedArtifactId,
        timestamp,
      );
      const insertCandidate = this.database.prepare(`
        INSERT INTO deliberation_synthesis_candidates (run_id, round, candidate_artifact_id, position)
        VALUES (?, ?, ?, ?)
      `);
      input.candidateIds.forEach((candidateId, position) => {
        insertCandidate.run(run.id, input.round, candidateId, position);
      });
      this.appendEvent(run.workItemId, run.id, "deliberation.synthesis_recorded", {
        round: input.round,
        invocation_id: input.invocationId,
        synthesized_artifact_id: input.synthesizedArtifactId,
        candidate_ids: input.candidateIds,
      }, timestamp);
      return this.requireDeliberationSynthesis(run.workItemId, run.id, input.round);
    });
  }

  getDeliberationSynthesis(
    workItemId: string,
    runId: string,
    round: number,
  ): DeliberationSynthesisRecord | undefined {
    this.requireDeliberationRun(workItemId, runId);
    if (!Number.isSafeInteger(round) || round < 1) throw new Error("Deliberation round must be positive");
    const row = this.database.prepare(`
      SELECT * FROM deliberation_syntheses
      WHERE work_item_id = ? AND run_id = ? AND round = ?
    `).get(workItemId, runId, round);
    if (!row) return undefined;
    const candidateIds = this.database.prepare(`
      SELECT candidate_artifact_id FROM deliberation_synthesis_candidates
      WHERE run_id = ? AND round = ?
      ORDER BY position
    `).all(runId, round).map((candidate) => value(candidate, "candidate_artifact_id"));
    return mapDeliberationSynthesis(row, candidateIds);
  }

  recordProcessIdentity(
    runId: string,
    attemptToken: string,
    identity: PersistedProcessIdentity,
    now = new Date(),
  ): RunRecord {
    if (
      !Number.isSafeInteger(identity.pid)
      || identity.pid < 1
      || !Number.isSafeInteger(identity.processGroupId)
      || identity.processGroupId < 1
      || !Number.isFinite(Date.parse(identity.startedAt))
      || !/^[0-9a-f-]{36}$/.test(identity.ownershipToken)
    ) {
      throw new Error("Invalid process identity");
    }
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const result = this.database
        .prepare(`
          UPDATE runs
          SET process_id = ?, process_group_id = ?, process_started_at = ?,
              process_ownership_token = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running')
            AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
            AND process_id IS NULL AND process_group_id IS NULL
            AND process_started_at IS NULL AND process_ownership_token IS NULL
        `)
        .run(
          identity.pid,
          identity.processGroupId,
          identity.startedAt,
          identity.ownershipToken,
          timestamp,
          runId,
          attemptToken,
          timestamp,
        );
      if (result.changes !== 1) throw new RunAttemptNotActiveError();
      const run = this.requireRun(runId);
      this.appendEvent(
        run.workItemId,
        run.id,
        "run.process_started",
        {
          process_id: identity.pid,
          process_group_id: identity.processGroupId,
          process_started_at: identity.startedAt,
          process_ownership_token: identity.ownershipToken,
        },
        timestamp,
      );
      return run;
    });
  }

  clearProcessIdentity(
    runId: string,
    attemptToken: string,
    identity: PersistedProcessIdentity,
  ): RunRecord {
    return transaction(this.database, () => {
      const now = new Date().toISOString();
      const result = this.database
        .prepare(`
          UPDATE runs
          SET process_id = NULL, process_group_id = NULL, process_started_at = NULL,
              process_ownership_token = NULL, updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
            AND process_id = ? AND process_group_id = ? AND process_started_at = ?
            AND process_ownership_token = ?
        `)
        .run(
          now,
          runId,
          attemptToken,
          identity.pid,
          identity.processGroupId,
          identity.startedAt,
          identity.ownershipToken,
        );
      if (result.changes !== 1) throw new RunAttemptNotActiveError();
      const run = this.requireRun(runId);
      this.appendEvent(run.workItemId, run.id, "run.process_finished", {
        process_id: identity.pid,
        process_group_id: identity.processGroupId,
      }, now);
      return run;
    });
  }

  requestCancellation(workItemId: string): boolean {
    return transaction(this.database, () => {
      const now = new Date().toISOString();
      const row = this.database
        .prepare(`
          SELECT * FROM runs
          WHERE work_item_id = ? AND status IN ('claimed', 'running')
          ORDER BY started_at DESC, id DESC
          LIMIT 1
        `)
        .get(workItemId);
      if (!row) return false;
      const run = mapRun(row);
      if (run.leaseExpiresAt === undefined) {
        const item = this.requireWorkItem(workItemId);
        const newestInput = this.database.prepare(`
          SELECT status FROM human_gates
          WHERE run_id = ? AND kind = 'input'
          ORDER BY round DESC
          LIMIT 1
        `).get(run.id);
        const stages = this.listRunStages(run.id);
        const plan = stages.find(({ stageKey }) => stageKey === "plan");
        const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
        const awaitingPlanContinuation = run.resolvedMode !== undefined && (
          (plan?.status === "retrying" && planReview?.status === "pending")
          || (plan?.status === "passed" && planReview?.status === "passed")
        );
        const awaitingInputContinuation = newestInput !== undefined
          && value(newestInput, "status") === "responded";
        if (
          item.state !== "ready"
          || (!awaitingInputContinuation && !awaitingPlanContinuation)
        ) {
          return false;
        }
        const errorSummary = "Cancellation requested";
        this.appendEvent(workItemId, run.id, "run.cancellation_requested", {}, now);
        this.settleRunStages(run, "cancelled", now, { errorSummary });
        this.database.prepare(`
          UPDATE runs
          SET status = 'cancelled', process_id = NULL, process_group_id = NULL,
              process_started_at = NULL, process_ownership_token = NULL,
              lease_expires_at = NULL, ended_at = ?, error_summary = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status = 'running'
            AND lease_expires_at IS NULL
        `).run(now, errorSummary, now, run.id, run.attemptToken);
        assertTransition(item.state, "cancelled");
        this.database
          .prepare("UPDATE work_items SET state = 'cancelled', updated_at = ? WHERE id = ?")
          .run(now, item.id);
        this.appendEvent(workItemId, run.id, "run.cancelled", {
          reason: awaitingPlanContinuation
            ? "plan_continuation_cancelled"
            : "input_continuation_cancelled",
        }, now);
        this.appendEvent(workItemId, run.id, "work.transitioned", {
          from: item.state,
          to: "cancelled",
        }, now);
        return true;
      }
      const result = this.database
        .prepare(`
          UPDATE runs SET status = 'cancelling', updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running')
        `)
        .run(now, run.id, run.attemptToken);
      if (result.changes !== 1) return false;
      this.appendEvent(workItemId, run.id, "run.cancellation_requested", {}, now);
      return true;
    });
  }

  finishRun(runId: string, attemptToken: string, result: FinishRunInput): WorkItem {
    return this.finishRunInternal(runId, attemptToken, result, false);
  }

  finishResearchRun(
    runId: string,
    attemptToken: string,
    result: FinishResearchRunInput,
  ): WorkItem {
    const existing = this.existingResearchCheckpoint(runId, attemptToken, result);
    if (existing !== undefined) return existing;
    return this.finishRunInternal(runId, attemptToken, {
      state: "needs_review",
      output: result.output,
      exitCode: result.exitCode,
    }, false, result);
  }

  finishRunAndRequeue(runId: string, attemptToken: string, result: FinishRunInput): WorkItem {
    if (result.state !== "failed") throw new Error("Only a failed run can be requeued");
    return this.finishRunInternal(runId, attemptToken, result, true);
  }

  private finishRunInternal(
    runId: string,
    attemptToken: string,
    result: FinishRunInput,
    requeue: boolean,
    researchResult?: FinishResearchRunInput,
  ): WorkItem {
    return transaction(this.database, () => {
      const now = new Date().toISOString();
      const row = this.database
        .prepare(`
          SELECT * FROM runs
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
            AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
        `)
        .get(runId, attemptToken, now);
      if (!row) throw new RunAttemptNotActiveError();

      const run = mapRun(row);
      const item = this.requireWorkItem(run.workItemId);
      let effectiveResult: FinishRunInput = run.status === "cancelling"
        ? {
            state: "cancelled",
            output: result.output,
            errorSummary: "Cancellation requested",
            exitCode: result.exitCode,
          }
        : result;
      if (researchResult !== undefined && run.status !== "cancelling" && run.yolo) {
        effectiveResult = { ...effectiveResult, state: "completed" };
      }
      const staged = this.listRunStages(run.id).length > 0;
      const pendingProtectedReview = this.database.prepare(`
        SELECT 1 AS present FROM reviews
        WHERE work_item_id = ? AND status = 'pending'
          AND action NOT IN ('agent.plan', 'agent.output')
        LIMIT 1
      `).get(run.workItemId) !== undefined;
      const requestedProtectedReview = effectiveResult.review !== undefined
        && effectiveResult.review.action !== "agent.plan"
        && effectiveResult.review.action !== "agent.output";
      const protectedYoloReview = staged
        && run.yolo
        && hasRegisteredWorkflowDefinition(run)
        && effectiveResult.state === "completed"
        && (pendingProtectedReview || requestedProtectedReview);
      if (protectedYoloReview) {
        effectiveResult = { ...effectiveResult, state: "needs_review" };
      }
      const yoloSettlement = staged
        && run.yolo
        && hasRegisteredWorkflowDefinition(run)
        && (effectiveResult.state === "completed" || protectedYoloReview);
      if (
        staged
        && hasRegisteredWorkflowDefinition(run)
        && effectiveResult.state === "completed"
        && !yoloSettlement
      ) {
        throw new Error(
          `Staged ${run.workflowId} runs must complete through review approval`,
        );
      }
      if (
        staged
        && effectiveResult.state === "needs_review"
        && !effectiveResult.review
        && researchResult === undefined
        && !protectedYoloReview
      ) {
        throw new Error("Staged needs_review finalization requires a run-bound review");
      }
      assertTransition(item.state, effectiveResult.state);
      const output = effectiveResult.output === undefined
        ? undefined
        : String(this.redact(effectiveResult.output));
      const errorSummary = effectiveResult.errorSummary === undefined
        ? undefined
        : String(this.redact(effectiveResult.errorSummary));
      const runStatus: RunStatus =
        effectiveResult.state === "completed" || effectiveResult.state === "needs_review"
          ? "completed"
          : effectiveResult.state === "cancelled"
            ? "cancelled"
            : "failed";
      const researchCheckpoint = researchResult === undefined || run.status === "cancelling"
        ? undefined
        : this.validateResearchCheckpoint(run, researchResult);
      const requiresResearchOutputReview = researchCheckpoint !== undefined && !run.yolo;

      if (yoloSettlement) {
        const stages = this.listRunStages(run.id);
        const prepare = stages.find(({ stageKey }) => stageKey === "prepare");
        const plan = stages.find(({ stageKey }) => stageKey === "plan");
        const synthesis = stages.find(({ stageKey }) => stageKey === "synthesis");
        const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
        const execute = stages.find(({ stageKey }) => stageKey === "execute");
        const review = stages.find(({ stageKey }) => stageKey === "review");
        if (
          prepare?.status !== "passed"
          || plan?.status !== "skipped"
          || (synthesis !== undefined && synthesis.status !== "skipped")
          || planReview?.status !== "skipped"
          || execute?.status !== "running"
          || review?.status !== "skipped"
        ) {
          throw new Error("YOLO completion has invalid stage state");
        }
        this.updateSettledStage(run, execute, "passed", now, { output, errorSummary });
      } else if (
        staged
        && run.workflowId === undefined
        && run.workflowVersion === undefined
        && effectiveResult.state === "completed"
      ) {
        const stages = this.listRunStages(run.id);
        const execute = stages.length === 1 ? stages[0] : undefined;
        if (
          execute?.stageKey !== "execute"
          || execute.kind !== "agent"
          || (execute.status !== "running" && execute.status !== "retrying")
        ) {
          throw new Error("Synthetic execution completion has invalid stage state");
        }
        this.updateSettledStage(run, execute, "passed", now, { output, errorSummary });
      } else if (effectiveResult.state === "needs_review") {
        this.settleRunStages(run, "review", now, { output, errorSummary });
      } else if (effectiveResult.state === "cancelled") {
        this.settleRunStages(run, "cancelled", now, { output, errorSummary });
      } else if (runStatus === "failed") {
        this.settleRunStages(run, "failed", now, { output, errorSummary });
      }

      this.database
        .prepare(`
          UPDATE runs
          SET status = ?, lease_expires_at = NULL, ended_at = ?, exit_code = ?, output_text = ?,
              error_summary = ?, retry_consumed = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ?
        `)
        .run(
          runStatus,
          now,
          effectiveResult.exitCode ?? null,
          output ?? null,
          errorSummary ?? null,
          requeue && effectiveResult.state === "failed" ? 1 : 0,
          now,
          runId,
          attemptToken,
        );
      this.database
        .prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ?")
        .run(effectiveResult.state, now, run.workItemId);
      this.appendEvent(
        run.workItemId,
        runId,
        "run.finished",
        {
          state: effectiveResult.state,
          exit_code: effectiveResult.exitCode ?? null,
          error_summary: errorSummary ?? null,
        },
        now,
      );
      const workflowPack = workflowPackForDefinition(run.workflowId, run.workflowVersion);
      const packResultArtifacts = workflowPack === undefined
        ? []
        : (effectiveResult.artifacts ?? []).filter((artifact) => (
          artifact.kind === workflowPack.resultArtifactKind
        ));
      for (const artifact of packResultArtifacts) {
        this.insertArtifact(run.workItemId, run.id, artifact, now);
      }
      if (effectiveResult.review) {
        if (effectiveResult.state !== "needs_review") {
          throw new Error("A run review requires the needs_review state");
        }
        this.insertReview(run.workItemId, { ...effectiveResult.review, runId }, now);
      }
      if (researchCheckpoint !== undefined) {
        const reportArtifact = this.insertArtifact(run.workItemId, run.id, {
          kind: "research.report",
          path: researchResult!.report.path,
          metadata: {
            label: "Research report",
            media_type: "text/markdown",
            bytes: researchResult!.report.bytes,
            sha256: researchResult!.report.sha256,
            execution_invocation_id: researchResult!.executionInvocationId,
          },
        }, now);
        const sourcesArtifact = this.insertArtifact(run.workItemId, run.id, {
          kind: "research.sources",
          path: researchResult!.sources.path,
          metadata: {
            label: "Research sources",
            media_type: "application/json",
            bytes: researchResult!.sources.bytes,
            sha256: researchResult!.sources.sha256,
            execution_invocation_id: researchResult!.executionInvocationId,
          },
        }, now);
        if (requiresResearchOutputReview) {
          const payload = {
            execution_invocation_id: researchResult!.executionInvocationId,
            report_artifact_id: reportArtifact.id,
            report_artifact_sha256: researchResult!.report.sha256,
            sources_artifact_id: sourcesArtifact.id,
            sources_artifact_sha256: researchResult!.sources.sha256,
          };
          this.insertReview(run.workItemId, {
            runId,
            action: "agent.output",
            payload,
            payloadHash: this.hashPayload(JSON.stringify(payload)),
          }, now);
        }
      }
      for (const artifact of effectiveResult.artifacts ?? []) {
        if (workflowPack !== undefined && artifact.kind === workflowPack.resultArtifactKind) continue;
        this.insertArtifact(run.workItemId, run.id, artifact, now);
      }
      if (requeue && effectiveResult.state === "failed") {
        assertTransition(effectiveResult.state, "ready");
        this.database
          .prepare("UPDATE work_items SET state = 'ready', updated_at = ? WHERE id = ?")
          .run(now, run.workItemId);
        this.appendEvent(
          run.workItemId,
          runId,
          "run.requeued",
          { attempt: run.attemptNumber },
          now,
        );
      }
      return this.requireWorkItem(run.workItemId);
    });
  }

  recoverStaleRuns(now = new Date()): number {
    const staleRuns = this.listStaleRuns(now);
    for (const run of staleRuns) {
      const recoveryClaim = this.claimStaleRun(run, now);
      if (recoveryClaim === undefined) continue;
      const claimedRun = recoveryClaim.run;
      const outcome: ProcessRecoveryOutcome = claimedRun.processId === undefined
        && claimedRun.processGroupId === undefined
        && claimedRun.processStartedAt === undefined
        && claimedRun.processOwnershipToken === undefined
        ? "not_running"
        : "unverified";
      this.recoverStaleRun(run.id, recoveryClaim.recoveryToken, outcome, now);
    }
    return staleRuns.length;
  }

  claimStaleRun(
    staleRun: RunRecord,
    now = new Date(),
    recoveryLeaseMs = 30_000,
  ): StaleRunRecoveryClaim | undefined {
    const leaseExpiresAt = staleRun.leaseExpiresAt;
    if (leaseExpiresAt === undefined) return undefined;
    const recoveryToken = randomUUID();
    const timestamp = now.toISOString();
    const recoveryLeaseExpiresAt = new Date(now.getTime() + recoveryLeaseMs).toISOString();
    return transaction(this.database, () => {
      const result = this.database
        .prepare(`
          UPDATE runs
          SET attempt_token = $recovery_token,
              lease_expires_at = $recovery_lease_expires_at,
              updated_at = $timestamp
          WHERE id = $id AND attempt_token = $attempt_token AND status = $status
            AND lease_expires_at = $lease_expires_at AND lease_expires_at < $timestamp
            AND process_id IS $process_id AND process_group_id IS $process_group_id
            AND process_started_at IS $process_started_at
            AND process_ownership_token IS $process_ownership_token
        `)
        .run({
          $recovery_token: recoveryToken,
          $recovery_lease_expires_at: recoveryLeaseExpiresAt,
          $timestamp: timestamp,
          $id: staleRun.id,
          $attempt_token: staleRun.attemptToken,
          $status: staleRun.status,
          $lease_expires_at: leaseExpiresAt,
          $process_id: staleRun.processId ?? null,
          $process_group_id: staleRun.processGroupId ?? null,
          $process_started_at: staleRun.processStartedAt ?? null,
          $process_ownership_token: staleRun.processOwnershipToken ?? null,
        });
      if (result.changes !== 1) return undefined;
      return { run: this.requireRun(staleRun.id), recoveryToken };
    });
  }

  recoverStaleRun(
    runId: string,
    recoveryToken: string,
    outcome: ProcessRecoveryOutcome,
    now = new Date(),
    expectedIdentity?: PersistedProcessIdentity,
  ): WorkItem {
    return transaction(this.database, () => {
      const run = this.requireActiveRecoveryRun(runId, recoveryToken, now.toISOString());
      this.validateProcessRecoveryIdentity(run, outcome, expectedIdentity);
      const item = this.requireWorkItem(run.workItemId);
      const timestamp = now.toISOString();
      const ownershipBlocked = outcome === "unverified";
      const userCancelled = run.status === "cancelling";
      const nextState: WorkState = userCancelled
        ? "cancelled"
        : ownershipBlocked || this.retryFailureCount(run.workItemId) >= 1
          ? "failed"
          : "ready";
      const runStatus: RunStatus = userCancelled ? "cancelled" : "failed";
      const errorSummary = ownershipBlocked
        ? "Stale process ownership could not be proven; retry blocked"
        : userCancelled
          ? "Cancellation recovered after worker exit"
          : "Worker lease expired";
      this.settleRunStages(
        run,
        userCancelled ? "cancelled" : "failed",
        timestamp,
        { errorSummary },
        ownershipBlocked || userCancelled,
      );
      this.database
        .prepare(`
          UPDATE runs
          SET status = ?, lease_expires_at = NULL, ended_at = ?, error_summary = ?,
              retry_consumed = ?, updated_at = ?
          WHERE id = ? AND attempt_token = ?
        `)
        .run(
          runStatus,
          timestamp,
          errorSummary,
          nextState === "ready" ? 1 : 0,
          timestamp,
          run.id,
          run.attemptToken,
        );
      this.database
        .prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ?")
        .run(nextState, timestamp, run.workItemId);
      this.appendEvent(
        run.workItemId,
        run.id,
        ownershipBlocked ? "run.recovery_blocked" : "run.recovered",
        { attempt: run.attemptNumber, state: nextState, process_recovery: outcome },
        timestamp,
      );
      return this.requireWorkItem(item.id);
    });
  }

  resumeRecoveredStagedRun(
    runId: string,
    recoveryToken: string,
    outcome: ProcessRecoveryOutcome,
    now = new Date(),
    expectedIdentity?: PersistedProcessIdentity,
    checkpointStageKey?: string,
  ): StagedRecoveryResult {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRecoveryRun(runId, recoveryToken, timestamp);
      this.validateProcessRecoveryIdentity(run, outcome, expectedIdentity);
      if (run.status === "cancelling" || outcome === "unverified") {
        throw new RunAttemptNotActiveError();
      }

      const item = this.requireWorkItem(run.workItemId);
      const stages = this.listRunStages(run.id);
      if (run.workflowId === undefined && run.workflowVersion === undefined) {
        const recoveryLabel = item.workflow === "article" ? "Article" : "unversioned";
        const syntheticStage = stages.length === 1
          && stages[0]?.stageKey === "execute"
          && stages[0].kind === "agent"
          && stages[0].position === 0
          ? stages[0]
          : undefined;
        if (stages.length !== 0 && syntheticStage === undefined) {
          throw new Error(`Recovered ${recoveryLabel} run has inconsistent stage state: ${run.id}`);
        }
        const newestInputRow = this.database.prepare(`
          SELECT * FROM human_gates
          WHERE run_id = ? AND kind = 'input'
          ORDER BY round DESC
          LIMIT 1
        `).get(run.id);
        let newestInput: HumanGateRecord | undefined;
        try {
          newestInput = newestInputRow === undefined ? undefined : mapHumanGate(newestInputRow);
        } catch {
          throw new Error(`Recovered ${recoveryLabel} run has inconsistent input gate state: ${run.id}`);
        }
        if (syntheticStage === undefined) {
          if (
            newestInput === undefined
            || newestInput.stageKey !== undefined
            || newestInput.status !== "responded"
            || newestInput.response === undefined
          ) {
            throw new Error(`Recovered ${recoveryLabel} run has inconsistent input gate state: ${run.id}`);
          }
        } else if (syntheticStage.status === "waiting_for_human") {
          if (
            newestInput === undefined
            || newestInput.stageKey !== syntheticStage.stageKey
            || newestInput.status !== "responded"
            || newestInput.response === undefined
          ) {
            throw new Error(`Recovered ${recoveryLabel} run has inconsistent input gate state: ${run.id}`);
          }
        } else if (syntheticStage.status === "running") {
          this.database.prepare(`
            UPDATE run_stages
            SET status = 'retrying', error_summary = ?,
                attempt_count = attempt_count - ?, started_at = NULL
            WHERE id = ? AND status = 'running'
          `).run(
            "Worker lease expired",
            checkpointStageKey === syntheticStage.stageKey ? 1 : 0,
            syntheticStage.id,
          );
        } else if (syntheticStage.status !== "pending" && syntheticStage.status !== "retrying") {
          throw new Error(`Recovered ${recoveryLabel} run has inconsistent stage state: ${run.id}`);
        }
        const updatedRun = this.database.prepare(`
          UPDATE runs
          SET status = 'running', process_id = NULL, process_group_id = NULL,
              process_started_at = NULL, process_ownership_token = NULL, updated_at = ?
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running')
        `).run(timestamp, run.id, recoveryToken);
        if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
        const updatedWork = this.database
          .prepare("UPDATE work_items SET state = 'running', updated_at = ? WHERE id = ? AND state = 'running'")
          .run(timestamp, run.workItemId);
        if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
        this.appendEvent(run.workItemId, run.id, "run.resumed", {
          attempt: run.attemptNumber,
          process_recovery: outcome,
        }, timestamp);
        return {
          kind: "resumed",
          claim: {
            run: this.requireRun(run.id),
            workItem: this.requireWorkItem(run.workItemId),
          },
        };
      }

      const definition = this.getRunWorkflowDefinition(run.id);
      const stagesMatch = stages.length === definition.stages.length
        && stages.every((stage, position) => {
          const expected = definition.stages[position];
          return expected !== undefined
            && stage.stageKey === expected.key
            && stage.kind === expected.kind
            && stage.position === position;
        });
      if (!stagesMatch) {
        throw new Error(
          `Persisted stages do not match workflow definition: ${definition.id}@${definition.version}`,
        );
      }

      const firstUnfinishedIndex = stages.findIndex((stage) => (
        stage.status === "pending"
        || stage.status === "running"
        || stage.status === "waiting_for_human"
        || stage.status === "retrying"
      ));
      const firstUnfinished = stages[firstUnfinishedIndex];
      const prefixIsComplete = firstUnfinishedIndex >= 0
        && stages.slice(0, firstUnfinishedIndex).every((stage) => (
          stage.status === "passed" || isFrozenApplicabilitySkip(run, stage)
        ));
      const suffixIsRecoverable = firstUnfinished !== undefined
        && stages.slice(firstUnfinishedIndex + 1).every((stage) => (
          stage.status === "pending"
          || stage.status === "retrying"
          || isFrozenApplicabilitySkip(run, stage)
        ));
      if (!firstUnfinished || !prefixIsComplete || !suffixIsRecoverable) {
        throw new Error(`Recovered staged run has inconsistent stage state: ${run.id}`);
      }
      if (firstUnfinished.status === "waiting_for_human") {
        const prepare = stages.find((stage) => stage.stageKey === "prepare");
        const execute = stages.find((stage) => stage.stageKey === "execute");
        const review = stages.find((stage) => stage.stageKey === "review");
        if (
          prepare?.stageKey !== "prepare"
          || prepare.status !== "passed"
          || execute?.stageKey !== "execute"
          || execute.status !== "waiting_for_human"
          || review?.stageKey !== "review"
          || review.status !== "pending"
        ) {
          throw new Error(`Recovered staged run has inconsistent stage state: ${run.id}`);
        }
        const newestInputRow = this.database.prepare(`
          SELECT * FROM human_gates
          WHERE run_id = ? AND kind = 'input'
          ORDER BY round DESC
          LIMIT 1
        `).get(run.id);
        let newestInput: HumanGateRecord | undefined;
        try {
          newestInput = newestInputRow === undefined ? undefined : mapHumanGate(newestInputRow);
        } catch {
          throw new Error(`Recovered staged run has inconsistent input gate state: ${run.id}`);
        }
        if (
          newestInput === undefined
          || newestInput.stageKey !== firstUnfinished.stageKey
          || newestInput.status !== "responded"
          || newestInput.response === undefined
        ) {
          throw new Error(`Recovered staged run has inconsistent input gate state: ${run.id}`);
        }
      }

      this.database.prepare(`
        UPDATE runs
        SET process_id = NULL, process_group_id = NULL, process_started_at = NULL,
            process_ownership_token = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running')
      `).run(timestamp, run.id, recoveryToken);

      const stageDefinition = definition.stages[firstUnfinishedIndex]!;
      const reusingCheckpoint = checkpointStageKey === firstUnfinished.stageKey
        || (firstUnfinished.kind === "deterministic" && firstUnfinished.stageKey === "prepare");
      if (
        (firstUnfinished.status === "running" || firstUnfinished.status === "retrying")
        && firstUnfinished.attemptCount >= stageDefinition.maxAttempts
        && !reusingCheckpoint
      ) {
        const errorSummary = `Stage attempt limit reached: ${firstUnfinished.stageKey}`;
        this.updateSettledStage(run, firstUnfinished, "failed", timestamp, { errorSummary });
        for (const stage of stages.slice(firstUnfinishedIndex + 1)) {
          if (stage.status === "pending" || stage.status === "retrying") {
            this.updateSettledStage(run, stage, "skipped", timestamp);
          }
        }
        this.database.prepare(`
          UPDATE runs
          SET status = 'failed', lease_expires_at = NULL, ended_at = ?, error_summary = ?,
              updated_at = ?
          WHERE id = ? AND attempt_token = ?
        `).run(timestamp, errorSummary, timestamp, run.id, recoveryToken);
        this.database
          .prepare("UPDATE work_items SET state = 'failed', updated_at = ? WHERE id = ?")
          .run(timestamp, run.workItemId);
        this.appendEvent(run.workItemId, run.id, "run.finished", {
          state: "failed",
          exit_code: null,
          error_summary: errorSummary,
        }, timestamp);
        return { kind: "exhausted", workItem: this.requireWorkItem(run.workItemId) };
      }

      if (firstUnfinished.status === "running") {
        this.database
          .prepare(`
            UPDATE run_stages
            SET status = 'retrying', attempt_count = attempt_count - ?, started_at = NULL
            WHERE id = ?
          `)
          .run(reusingCheckpoint ? 1 : 0, firstUnfinished.id);
        this.appendEvent(run.workItemId, run.id, "stage.transitioned", {
          stage_key: firstUnfinished.stageKey,
          from: "running",
          to: "retrying",
          attempt_count: firstUnfinished.attemptCount,
        }, timestamp);
      }
      this.database.prepare(`
        UPDATE runs SET status = 'running', updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running')
      `).run(timestamp, run.id, recoveryToken);
      this.database
        .prepare("UPDATE work_items SET state = 'running', updated_at = ? WHERE id = ?")
        .run(timestamp, run.workItemId);
      this.appendEvent(run.workItemId, run.id, "run.resumed", {
        attempt: run.attemptNumber,
        stage_key: firstUnfinished.stageKey,
        process_recovery: outcome,
      }, timestamp);
      return {
        kind: "resumed",
        claim: {
          run: this.requireRun(run.id),
          workItem: this.requireWorkItem(run.workItemId),
        },
      };
    });
  }

  interruptRun(runId: string, attemptToken: string): WorkItem {
    return transaction(this.database, () => {
      const now = new Date().toISOString();
      const row = this.database
        .prepare(`
          SELECT * FROM runs
          WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
            AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
        `)
        .get(runId, attemptToken, now);
      if (!row) throw new RunAttemptNotActiveError();
      const run = mapRun(row);
      const cancelled = run.status === "cancelling";
      const nextState: WorkState = cancelled ? "cancelled" : "ready";
      const errorSummary = cancelled
        ? "Cancellation requested"
        : "Worker stopped before completion";
      this.settleRunStages(
        run,
        cancelled ? "cancelled" : "failed",
        now,
        { errorSummary },
      );
      this.database
        .prepare(`
          UPDATE runs
          SET status = ?, lease_expires_at = NULL, ended_at = ?, error_summary = ?,
              retry_consumed = 0, updated_at = ?
          WHERE id = ? AND attempt_token = ?
        `)
        .run(
          cancelled ? "cancelled" : "failed",
          now,
          errorSummary,
          now,
          run.id,
          run.attemptToken,
        );
      this.database
        .prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ?")
        .run(nextState, now, run.workItemId);
      this.appendEvent(
        run.workItemId,
        run.id,
        cancelled ? "run.cancelled" : "run.interrupted",
        { state: nextState },
        now,
      );
      return this.requireWorkItem(run.workItemId);
    });
  }

  respondToInputGate(
    id: string,
    expectedRequestHash: string,
    response: string,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): HumanGateRecord {
    return transaction(this.database, () => {
      const gate = this.requirePendingInputGate(id, expectedRequestHash);
      this.assertGateConsumptionBinding(gate, expectedBinding);
      const item = this.requireWorkItem(gate.workItemId);
      const run = this.requireRun(gate.runId);
      if (item.state !== "needs_input" || run.status !== "running" || run.leaseExpiresAt !== undefined) {
        throw new RunAttemptNotActiveError();
      }
      const timestamp = new Date().toISOString();
      const safeResponse = String(this.redact(response));
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updated = this.database.prepare(`
        UPDATE human_gates
        SET status = 'responded', response_json = ?, resolved_at = ?, resolved_by = ?
        WHERE id = ? AND status = 'pending'
      `).run(
        JSON.stringify({ response: safeResponse }),
        timestamp,
        safeDecidedBy ?? null,
        gate.id,
      );
      if (updated.changes !== 1) throw new Error("Input gate is no longer pending");
      this.settleAttentionNotification(`input_requested:${gate.id}`, timestamp);
      this.database.prepare(`
        UPDATE remote_jobs
        SET cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
            next_attempt_at = ?, updated_at = ?
        WHERE run_id = ? AND status = 'waiting_for_human' AND terminal_at IS NULL
      `).run(timestamp, timestamp, timestamp, run.id);
      assertTransition(item.state, "ready");
      this.database
        .prepare("UPDATE work_items SET state = 'ready', updated_at = ? WHERE id = ? AND state = 'needs_input'")
        .run(timestamp, item.id);
      this.appendEvent(item.id, run.id, "gate.responded", {
        gate_id: gate.id,
        request_hash: gate.requestHash,
        decided_by: safeDecidedBy ?? null,
      }, timestamp);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "ready",
      }, timestamp);
      return this.requireHumanGate(gate.id);
    });
  }

  cancelInputGate(
    id: string,
    expectedRequestHash: string,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): HumanGateRecord {
    return transaction(this.database, () => {
      const gate = this.requirePendingInputGate(id, expectedRequestHash);
      this.assertGateConsumptionBinding(gate, expectedBinding);
      const item = this.requireWorkItem(gate.workItemId);
      const run = this.requireRun(gate.runId);
      if (item.state !== "needs_input" || run.status !== "running" || run.leaseExpiresAt !== undefined) {
        throw new RunAttemptNotActiveError();
      }
      const timestamp = new Date().toISOString();
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updated = this.database.prepare(`
        UPDATE human_gates
        SET status = 'cancelled', resolved_at = ?, resolved_by = ?
        WHERE id = ? AND status = 'pending'
      `).run(timestamp, safeDecidedBy ?? null, gate.id);
      if (updated.changes !== 1) throw new Error("Input gate is no longer pending");
      this.settleAttentionNotification(`input_requested:${gate.id}`, timestamp);

      const unfinishedStages = this.listRunStages(run.id).filter((stage) => (
        stage.status === "pending"
        || stage.status === "running"
        || stage.status === "waiting_for_human"
        || stage.status === "retrying"
      ));
      for (const stage of unfinishedStages) {
        this.database
          .prepare("UPDATE run_stages SET status = 'cancelled', ended_at = ? WHERE id = ?")
          .run(timestamp, stage.id);
        this.appendEvent(item.id, run.id, "stage.transitioned", {
          stage_key: stage.stageKey,
          from: stage.status,
          to: "cancelled",
          attempt_count: stage.attemptCount,
        }, timestamp);
      }
      this.database.prepare(`
        UPDATE runs
        SET status = 'cancelled', process_id = NULL, process_group_id = NULL,
            process_started_at = NULL, process_ownership_token = NULL,
            lease_expires_at = NULL, ended_at = ?, error_summary = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_expires_at IS NULL
      `).run(timestamp, "Input gate cancelled", timestamp, run.id);
      assertTransition(item.state, "cancelled");
      this.database
        .prepare("UPDATE work_items SET state = 'cancelled', updated_at = ? WHERE id = ?")
        .run(timestamp, item.id);
      this.appendEvent(item.id, run.id, "gate.cancelled", {
        gate_id: gate.id,
        request_hash: gate.requestHash,
        decided_by: safeDecidedBy ?? null,
      }, timestamp);
      this.appendEvent(item.id, run.id, "run.cancelled", {
        reason: "input_gate_cancelled",
      }, timestamp);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "cancelled",
      }, timestamp);
      return this.requireHumanGate(gate.id);
    });
  }

  createReview(workItemId: string, input: CreateReviewInput): ReviewRecord {
    return transaction(this.database, () => this.insertReview(workItemId, input));
  }

  private insertReview(
    workItemId: string,
    input: CreateReviewInput,
    requestedAt = new Date().toISOString(),
    allowPlanReview = false,
  ): ReviewRecord {
    this.requireWorkItem(workItemId);
    if (input.runId && this.requireRun(input.runId).workItemId !== workItemId) {
      throw new Error("Run does not belong to work item");
    }
    const payload = this.sanitizeReviewPayload(input.payload, input.runId, workItemId);
    const action = this.controlValue(input.action, "review action");
    if (action === "agent.plan" && !allowPlanReview) {
      throw new Error("Plan reviews must be created through pauseRunForPlanReview");
    }
    const payloadJson = JSON.stringify(payload);
    const payloadHash = this.hashPayload(payloadJson);
    if (input.payloadHash !== payloadHash) {
      throw new Error("Review payload hash mismatch");
    }
    const id = randomUUID();
    const run = input.runId === undefined ? undefined : this.requireRun(input.runId);
    const stageKey = action === "agent.plan"
      ? "plan_review"
      : action === "agent.output"
        ? "review"
        : null;
    const { bindingJson, bindingHash } = this.createExecutionBinding({
      workItemId,
      runId: input.runId ?? null,
      stageKey,
      requestHash: null,
      payloadHash,
    }, run);
    this.database
      .prepare(`
        INSERT INTO reviews (
          id, work_item_id, run_id, action, payload_hash, payload_json,
          binding_json, binding_hash, status, requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `)
      .run(
        id,
        workItemId,
        input.runId ?? null,
        action,
        payloadHash,
        payloadJson,
        bindingJson,
        bindingHash,
        requestedAt,
      );
    this.appendEvent(
      workItemId,
      input.runId,
      "review.requested",
      { review_id: id, action, payload_hash: payloadHash },
      requestedAt,
    );
    this.insertNotification({
      kind: "approval_requested",
      workItemId,
      runId: input.runId,
      dedupeKey: `approval_requested:${id}`,
      payload: { review_id: id, binding_hash: bindingHash },
    }, requestedAt);
    return this.requireReview(id);
  }

  getReview(id: string): ReviewRecord | undefined {
    const row = this.database.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
    return row ? mapReview(row) : undefined;
  }

  claimGitApplyReview(
    id: string,
    expectedPayloadHash: string,
    expectedBinding?: ExecutionBinding,
  ): { review: ReviewRecord; claim: GitApplyMutationClaim } {
    return transaction(this.database, () => {
      const { review } = this.requireGitApplyReview(id, expectedPayloadHash, expectedBinding);
      const timestamp = new Date().toISOString();
      const token = randomUUID();
      const claimed = this.database.prepare(`
        UPDATE reviews SET mutation_claim_token = ?, mutation_claimed_at = ?
        WHERE id = ? AND status = 'pending' AND mutation_claim_token IS NULL
      `).run(token, timestamp, id);
      if (claimed.changes !== 1) throw new Error("Git apply mutation is in progress or requires recovery");
      return {
        review: this.requireReview(id),
        claim: { reviewId: id, token, claimedAt: timestamp },
      };
    });
  }

  markGitApplyMutationStarted(
    id: string,
    expectedPayloadHash: string,
    token: string,
    expectedDatabaseSnapshot: GitApplyDatabaseSnapshot,
  ): GitApplyMutationClaim {
    return transaction(this.database, () => {
      this.assertGitApplyDatabaseSnapshot(
        id,
        expectedPayloadHash,
        token,
        false,
        expectedDatabaseSnapshot,
      );
      const timestamp = new Date().toISOString();
      const marked = this.database.prepare(`
        UPDATE reviews SET mutation_started_at = ?
        WHERE id = ? AND status = 'pending' AND mutation_claim_token = ?
          AND mutation_claimed_at IS NOT NULL AND mutation_started_at IS NULL
      `).run(timestamp, id, token);
      if (marked.changes !== 1) throw new Error("Git apply mutation claim changed");
      return this.requireGitApplyMutationClaim(id, token);
    });
  }

  releaseGitApplyMutationClaim(
    id: string,
    expectedPayloadHash: string,
    token: string,
    expectedDatabaseSnapshot: GitApplyDatabaseSnapshot,
  ): void {
    transaction(this.database, () => {
      this.assertGitApplyDatabaseSnapshot(
        id,
        expectedPayloadHash,
        token,
        false,
        expectedDatabaseSnapshot,
      );
      const released = this.database.prepare(`
        UPDATE reviews SET mutation_claim_token = NULL, mutation_claimed_at = NULL
        WHERE id = ? AND status = 'pending' AND mutation_claim_token = ?
          AND mutation_started_at IS NULL
      `).run(id, token);
      if (released.changes !== 1) throw new Error("Git apply mutation claim requires recovery");
    });
  }

  listGitApplyMutationClaims(): GitApplyMutationClaim[] {
    return this.database.prepare(`
      SELECT id, mutation_claim_token, mutation_claimed_at, mutation_started_at
      FROM reviews
      WHERE mutation_claim_token IS NOT NULL AND (
        status != 'approved' OR NOT EXISTS (
          SELECT 1 FROM coding_workspaces
          WHERE coding_workspaces.run_id = reviews.run_id AND coding_workspaces.status = 'applied'
        )
      )
      ORDER BY mutation_claimed_at, id
    `).all().map((row) => this.mapGitApplyMutationClaim(row));
  }

  requireGitApplyRecoveryClaim(
    id: string,
    expectedPayloadHash: string,
    token: string,
    mutationStarted: boolean,
  ): {
    review: ReviewRecord & { runId: string };
    payload: GitApplyPayload;
    claim: GitApplyMutationClaim;
    databaseSnapshot: GitApplyDatabaseSnapshot;
  } {
    return transaction(
      this.database,
      () => this.captureGitApplyDatabaseSnapshot(id, expectedPayloadHash, token, mutationStarted),
    );
  }

  private captureGitApplyDatabaseSnapshot(
    id: string,
    expectedPayloadHash: string,
    token: string,
    mutationStarted: boolean,
  ) {
    const { review, payload } = this.requireGitApplyReview(id, expectedPayloadHash);
    const claim = this.requireGitApplyMutationClaim(id, token);
    if ((claim.mutationStartedAt !== undefined) !== mutationStarted) {
      throw new Error("Git apply mutation claim state changed");
    }
    const run = this.requireRun(review.runId);
    const databaseSnapshot = this.hashPayload(JSON.stringify({
      review,
      claim,
      workItem: this.requireWorkItem(review.workItemId),
      run,
      runStages: this.listRunStages(run.id),
      workspace: this.getCodingWorkspaceByRun(run.id),
      repository: this.getRegisteredRepository(payload.repository_id),
      invocations: this.listAgentInvocations(review.workItemId, run.id),
      artifacts: this.listArtifacts(review.workItemId)
        .filter(({ runId }) => runId === run.id),
    })) as GitApplyDatabaseSnapshot;
    return { review, payload, claim, databaseSnapshot };
  }

  private assertGitApplyDatabaseSnapshot(
    id: string,
    expectedPayloadHash: string,
    token: string,
    mutationStarted: boolean,
    expected: GitApplyDatabaseSnapshot,
  ) {
    try {
      const current = this.captureGitApplyDatabaseSnapshot(
        id,
        expectedPayloadHash,
        token,
        mutationStarted,
      );
      if (current.databaseSnapshot !== expected) throw new Error("changed");
      return current;
    } catch {
      throw new Error("Git apply database binding changed");
    }
  }

  settleGitApplyReview(
    id: string,
    expectedPayloadHash: string,
    claimToken: string,
    expectedDatabaseSnapshot: GitApplyDatabaseSnapshot,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return transaction(this.database, () => {
      const { review, payload } = this.assertGitApplyDatabaseSnapshot(
        id,
        expectedPayloadHash,
        claimToken,
        true,
        expectedDatabaseSnapshot,
      );
      this.assertReviewConsumptionBinding(review, expectedBinding);
      const item = this.requireWorkItem(review.workItemId);
      const run = this.requireRun(review.runId);
      const workspace = this.getCodingWorkspaceByRun(run.id);
      if (
        item.state !== "needs_review"
        || run.workItemId !== item.id
        || workspace?.workItemId !== item.id
        || workspace.status !== "review_pending"
        || workspace.resultCommit !== payload.result_commit
      ) {
        throw new Error("Git apply settlement state changed");
      }
      const pending = this.database
        .prepare("SELECT id FROM reviews WHERE work_item_id = ? AND status = 'pending'")
        .all(item.id);
      if (pending.length !== 1 || value(pending[0]!, "id") !== review.id) {
        throw new Error("Git apply review must be the sole pending review");
      }
      const reviewStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'review'")
        .get(run.id);
      const reviewStage = reviewStageRow === undefined ? undefined : mapRunStage(reviewStageRow);
      if (
        reviewStage === undefined
        || (reviewStage.status !== "waiting_for_human" && !(run.yolo && reviewStage.status === "skipped"))
      ) {
        throw new Error("Git apply review stage is not waiting for approval");
      }

      const timestamp = new Date().toISOString();
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updatedReview = this.database.prepare(`
        UPDATE reviews SET status = 'approved', decided_at = ?, decided_by = ?
        WHERE id = ? AND status = 'pending' AND mutation_claim_token = ?
      `).run(timestamp, safeDecidedBy ?? null, review.id, claimToken);
      if (updatedReview.changes !== 1) throw new Error("Review is no longer pending");
      const updatedWorkspace = this.database.prepare(`
        UPDATE coding_workspaces SET status = 'applied', updated_at = ?
        WHERE run_id = ? AND status = 'review_pending' AND result_commit = ?
      `).run(timestamp, run.id, payload.result_commit);
      if (updatedWorkspace.changes !== 1) throw new Error("Coding workspace is no longer pending application");
      const updatedWork = this.database.prepare(`
        UPDATE work_items SET state = 'completed', updated_at = ?
        WHERE id = ? AND state = 'needs_review'
      `).run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new Error("Work item is no longer pending application");
      this.settleAttentionNotification(`approval_requested:${review.id}`, timestamp);
      if (reviewStage.status === "waiting_for_human") {
        this.updateSettledStage(run, reviewStage, "passed", timestamp);
      }
      this.appendEvent(item.id, run.id, "review.approved", {
        review_id: review.id,
        decided_by: safeDecidedBy ?? null,
        payload_hash: review.payloadHash,
      }, timestamp);
      this.appendEvent(item.id, run.id, "coding.workspace_applied", {
        run_id: run.id,
        result_commit: payload.result_commit,
      }, timestamp);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "completed",
      }, timestamp);
      return this.requireReview(review.id);
    });
  }

  private requireGitApplyReview(
    id: string,
    expectedPayloadHash: string,
    expectedBinding?: ExecutionBinding,
  ): { review: ReviewRecord & { runId: string }; payload: GitApplyPayload } {
    const review = this.requireReview(id);
    this.assertReviewConsumptionBinding(review, expectedBinding);
    if (review.status !== "pending") throw new Error("Review is no longer pending");
    if (review.action !== "git.apply" || review.runId === undefined) {
      throw new Error("Review is not a Git apply review");
    }
    if (
      expectedPayloadHash !== review.payloadHash
      || this.hashPayload(JSON.stringify(review.payload)) !== review.payloadHash
    ) {
      throw new Error("Review payload hash mismatch");
    }
    const item = this.requireWorkItem(review.workItemId);
    if (item.state !== "needs_review") throw new Error("Git apply review requires needs_review state");
    const parsedPayload = gitApplyPayloadSchema.safeParse(review.payload);
    if (!parsedPayload.success) throw new Error("Git apply review payload is invalid");
    const payload = parsedPayload.data;
    const workspace = this.getCodingWorkspaceByRun(review.runId);
    if (
      workspace === undefined
      || workspace.workItemId !== review.workItemId
      || workspace.status !== "review_pending"
      || workspace.resultCommit !== payload.result_commit
    ) {
      throw new Error("Git apply review does not match a pending coding workspace");
    }
    return { review: review as ReviewRecord & { runId: string }, payload };
  }

  private requireGitApplyMutationClaim(
    id: string,
    token: string,
    requireStarted = false,
  ): GitApplyMutationClaim {
    const row = this.database.prepare(`
      SELECT id, mutation_claim_token, mutation_claimed_at, mutation_started_at
      FROM reviews WHERE id = ? AND action = 'git.apply' AND status = 'pending'
    `).get(id);
    if (!row) throw new Error("Git apply mutation claim changed");
    const claim = this.mapGitApplyMutationClaim(row);
    if (claim.token !== token || (requireStarted && claim.mutationStartedAt === undefined)) {
      throw new Error("Git apply mutation claim changed");
    }
    return claim;
  }

  private mapGitApplyMutationClaim(row: Row): GitApplyMutationClaim {
    return {
      reviewId: value(row, "id"),
      token: value(row, "mutation_claim_token"),
      claimedAt: value(row, "mutation_claimed_at"),
      mutationStartedAt: optionalString(row, "mutation_started_at"),
    };
  }

  listReviews(workItemId?: string): ReviewRecord[] {
    const rows = workItemId
      ? this.database
          .prepare("SELECT * FROM reviews WHERE work_item_id = ? ORDER BY requested_at, id")
          .all(workItemId)
      : this.database.prepare("SELECT * FROM reviews ORDER BY requested_at, id").all();
    return rows.map(mapReview);
  }

  listArtifacts(workItemId: string): ArtifactRecord[] {
    return this.database
      .prepare("SELECT * FROM artifacts WHERE work_item_id = ? ORDER BY created_at, rowid")
      .all(workItemId)
      .map(mapArtifact);
  }

  listPlanHistory(workItemId: string, runId: string): PlanHistoryRecord[] {
    this.requireWorkItem(workItemId);
    const run = this.requireRun(runId);
    if (run.workItemId !== workItemId) throw new Error("Run does not belong to work item");
    return this.database.prepare(`
      SELECT * FROM reviews
      WHERE work_item_id = ? AND run_id = ? AND action = 'agent.plan'
      ORDER BY requested_at, rowid
    `).all(workItemId, runId).map((row, index) => {
      const review = mapReview(row);
      const payload = this.parseVerifiedPlanReviewPayload(row, review.payloadHash);
      const artifact = this.requireExactPlanArtifact(
        payload.artifact_id,
        payload.artifact_sha256,
        workItemId,
        runId,
      );
      return {
        round: index + 1,
        artifact,
        review,
        revisionNotes: review.status === "rejected" ? review.decisionNote : undefined,
      };
    });
  }

  getArtifact(id: string): ArtifactRecord | undefined {
    const row = this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id);
    return row ? mapArtifact(row) : undefined;
  }

  verifyPlanArtifact(id: string): ArtifactRecord {
    const artifact = this.getArtifact(id);
    if (!artifact) throw new Error(`Plan artifact not found: ${id}`);
    if (artifact.kind !== "agent.plan") throw new Error("Artifact is not an agent plan");
    const metadata = planArtifactMetadataSchema.safeParse(artifact.metadata);
    if (!metadata.success) throw new Error("Plan artifact hash mismatch");
    readVerifiedPlanFile(artifact.path, metadata.data.bytes, metadata.data.sha256);
    return artifact;
  }

  verifyResearchArtifact(id: string): ArtifactRecord {
    const artifact = this.getArtifact(id);
    if (!artifact) throw new Error(`Research artifact not found: ${id}`);
    if (artifact.kind !== "research.report" && artifact.kind !== "research.sources") {
      throw new Error("Artifact is not a Research result");
    }
    const metadata = researchArtifactMetadataSchema.safeParse(artifact.metadata);
    if (!metadata.success) throw new Error("Research artifact metadata is invalid");
    readVerifiedResearchFile(artifact.path, metadata.data.bytes, metadata.data.sha256);
    return artifact;
  }

  readVerifiedResearchArtifact(id: string): Buffer {
    const artifact = this.verifyResearchArtifact(id);
    const metadata = researchArtifactMetadataSchema.parse(artifact.metadata);
    return readVerifiedResearchFile(artifact.path, metadata.bytes, metadata.sha256);
  }

  reviewPayloadHash(payload: unknown): string {
    const sanitized = this.sanitizeReviewPayload(payload);
    return this.hashPayload(JSON.stringify(sanitized));
  }

  workflowPackReviewPayloadHash(payload: unknown): string {
    return this.hashPayload(JSON.stringify(z.json().parse(payload)));
  }

  private sanitizeReviewPayload(
    input: unknown,
    runId?: string,
    workItemId?: string,
  ): JsonValue {
    const rawPayload = input !== null && typeof input === "object" && !Array.isArray(input)
      ? input as Record<string, unknown>
      : undefined;
    const packResult = rawPayload?.workflow_pack_result;
    if (
      rawPayload !== undefined
      && packResult !== null
      && typeof packResult === "object"
      && !Array.isArray(packResult)
      && typeof rawPayload.output === "string"
      && runId !== undefined
      && workItemId !== undefined
      && this.isTrustedWorkflowPackReviewPayload(runId, workItemId, rawPayload, packResult)
    ) {
      return z.json().parse({
        ...(this.redact({ ...rawPayload, output: null }) as Record<string, unknown>),
        output: rawPayload.output,
      });
    }
    if (rawPayload !== undefined && packResult !== null && typeof packResult === "object" && !Array.isArray(packResult)
      && typeof rawPayload.output === "string" && runId !== undefined && workItemId !== undefined) {
      throw new Error("Workflow pack review authorization is invalid");
    }
    return z.json().parse(this.redact(input));
  }

  private isTrustedWorkflowPackReviewPayload(
    runId: string,
    workItemId: string,
    payload: Record<string, unknown>,
    marker: object,
  ): boolean {
    const markerRecord = marker as Record<string, unknown>;
    const invocationId = markerRecord.invocation_id;
    const outputHash = markerRecord.output_sha256;
    if (
      typeof invocationId !== "string"
      || typeof outputHash !== "string"
      || !/^[0-9a-f]{64}$/.test(outputHash)
    ) return false;
    const run = this.requireRun(runId);
    const pack = run.workItemId === workItemId
      ? workflowPackForDefinition(run.workflowId, run.workflowVersion)
      : undefined;
    if (pack === undefined || createHash("sha256").update(payload.output as string).digest("hex") !== outputHash) {
      return false;
    }
    if (
      markerRecord.pack_contract_sha256 !== pack.contractHash
      || markerRecord.result_contract_version !== pack.resultContractVersion
      || markerRecord.result_contract_sha256 !== pack.resultContractFingerprint
    ) return false;
    const invocationRow = this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(invocationId);
    if (!invocationRow) return false;
    const invocation = mapAgentInvocation(invocationRow);
    if (
      invocation.runId !== runId
      || invocation.workItemId !== workItemId
      || invocation.stageKey !== "execute"
      || invocation.role !== "executor"
      || invocation.status !== "finished"
      || invocation.resultStatus !== "completed"
      || invocation.result?.status !== "completed"
      || invocation.result.output !== payload.output
    ) return false;
    const artifact = this.listArtifacts(workItemId).find((candidate) => (
      candidate.runId === runId && candidate.kind === pack.resultArtifactKind
    ));
    const metadata = workflowPackResultArtifactMetadataSchema.safeParse(artifact?.metadata);
    if (!artifact || !metadata.success) return false;
    if (
      metadata.data.run_id !== runId
      || metadata.data.execution_invocation_id !== invocationId
      || metadata.data.output_sha256 !== outputHash
      || metadata.data.pack_contract_sha256 !== pack.contractHash
      || metadata.data.result_contract_version !== pack.resultContractVersion
      || metadata.data.result_contract_sha256 !== pack.resultContractFingerprint
    ) return false;
    try {
      const result = readVerifiedWorkflowPackResultFile(
        artifact.path,
        metadata.data.bytes,
        metadata.data.sha256,
        pack,
      );
      return result.workflow === pack.workflowId
        && result.version === pack.definitionVersion
        && result.run_id === runId
        && result.invocation_id === invocationId
        && result.output_sha256 === outputHash
        && JSON.stringify(result.output) === JSON.stringify(JSON.parse(payload.output as string));
    } catch {
      return false;
    }
  }

  private isTrustedArticleReviewPayload(
    runId: string,
    workItemId: string,
    payload: unknown,
  ): boolean {
    const parsedPayload = articleReviewPayloadSchema.safeParse(payload);
    if (!parsedPayload.success) return false;
    const run = this.requireRun(runId);
    const pack = run.workItemId === workItemId
      ? workflowPackForDefinition(run.workflowId, run.workflowVersion)
      : undefined;
    if (pack?.workflowId !== "article") return false;
    const proof = parsedPayload.data.article_result;
    if (
      proof.workflow_pack_contract_sha256 !== pack.contractHash
      || proof.result_contract_version !== pack.resultContractVersion
      || proof.result_contract_sha256 !== pack.resultContractFingerprint
    ) return false;
    const rawArtifact = this.getArtifact(proof.raw_artifact_id);
    const manifestArtifact = this.getArtifact(proof.manifest_artifact_id);
    if (
      rawArtifact?.workItemId !== workItemId
      || rawArtifact.runId !== runId
      || rawArtifact.kind !== "agent.final_text"
      || manifestArtifact?.workItemId !== workItemId
      || manifestArtifact.runId !== runId
      || manifestArtifact.kind !== "article.publication_manifest"
    ) return false;
    const rawMetadata = articleRawArtifactMetadataSchema.safeParse(rawArtifact.metadata);
    const manifestMetadata = articleManifestArtifactMetadataSchema.safeParse(manifestArtifact.metadata);
    if (!rawMetadata.success || !manifestMetadata.success) return false;
    if (
      rawMetadata.data.run_id !== runId
      || rawMetadata.data.execution_invocation_id !== proof.invocation_id
      || rawMetadata.data.sha256 !== proof.raw_output_sha256
      || rawMetadata.data.output_sha256 !== proof.raw_output_sha256
      || rawMetadata.data.workflow_pack_contract_sha256 !== pack.contractHash
      || rawMetadata.data.result_contract_version !== pack.resultContractVersion
      || rawMetadata.data.result_contract_sha256 !== pack.resultContractFingerprint
      || manifestMetadata.data.run_id !== runId
      || manifestMetadata.data.execution_invocation_id !== proof.invocation_id
      || manifestMetadata.data.raw_artifact_id !== rawArtifact.id
      || manifestMetadata.data.raw_output_sha256 !== proof.raw_output_sha256
      || manifestMetadata.data.sha256 !== proof.manifest_sha256
      || manifestMetadata.data.workflow_pack_contract_sha256 !== pack.contractHash
      || manifestMetadata.data.result_contract_version !== pack.resultContractVersion
      || manifestMetadata.data.result_contract_sha256 !== pack.resultContractFingerprint
    ) return false;
    try {
      const rawOutput = readVerifiedReadOnlyArtifact(
        rawArtifact.path,
        rawMetadata.data.bytes,
        rawMetadata.data.sha256,
      ).toString("utf8");
      const manifestBytes = readVerifiedReadOnlyArtifact(
        manifestArtifact.path,
        manifestMetadata.data.bytes,
        manifestMetadata.data.sha256,
      );
      const invocationRow = this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?")
        .get(proof.invocation_id);
      if (!invocationRow) return false;
      const invocation = mapAgentInvocation(invocationRow);
      if (
        invocation.workItemId !== workItemId
        || invocation.runId !== runId
        || invocation.stageKey !== "execute"
        || invocation.role !== "executor"
        || invocation.status !== "finished"
        || invocation.resultStatus !== "completed"
        || invocation.result?.status !== "completed"
        || invocation.result.output !== rawOutput
      ) return false;
      const item = this.requireWorkItem(workItemId);
      const articlePayload = articlePayloadSchema.parse(item.payload);
      const parsedOutput = parseArticleAgentOutputForContract(
        pack.resultContractVersion,
        pack.resultContractFingerprint,
        rawOutput,
        item.source_event_id,
        posix.join("wiki", "sources", posix.basename(articlePayload.raw_relative_path)),
      );
      return parsedPayload.data.output === parsedOutput.prose
        && manifestMetadata.data.source_event_id === parsedOutput.manifest.source_event_id
        && JSON.stringify(JSON.parse(manifestBytes.toString("utf8")))
          === JSON.stringify(parsedOutput.manifest);
    } catch {
      return false;
    }
  }

  sanitizeForPersistence(value: unknown): unknown {
    return this.redact(value);
  }

  bytesAreSafeForPersistence(value: Buffer): boolean {
    if (this.sensitiveValues.some((sensitive) => (
      sensitive.length > 0 && value.includes(Buffer.from(sensitive, "utf8"))
    ))) return false;
    const ascii = value.toString("latin1");
    return redactForPersistence(ascii) === ascii;
  }

  recordWorkerFailure(
    scope: string,
    error: unknown,
    context: { workItemId?: string; runId?: string } = {},
  ): WorkerFailureRecord {
    const now = new Date().toISOString();
    const summary = String(this.redact(error instanceof Error ? error.message : String(error)));
    const result = this.database
      .prepare(`
        INSERT INTO worker_failures (scope, work_item_id, run_id, error_summary, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(scope, context.workItemId ?? null, context.runId ?? null, summary, now);
    return {
      id: Number(result.lastInsertRowid),
      scope,
      workItemId: context.workItemId,
      runId: context.runId,
      errorSummary: summary,
      createdAt: now,
    };
  }

  listWorkerFailures(): WorkerFailureRecord[] {
    return this.database
      .prepare("SELECT * FROM worker_failures ORDER BY id")
      .all()
      .map((row) => ({
        id: numberValue(row, "id"),
        scope: value(row, "scope"),
        workItemId: optionalString(row, "work_item_id"),
        runId: optionalString(row, "run_id"),
        errorSummary: value(row, "error_summary"),
        createdAt: value(row, "created_at"),
      }));
  }

  approvePlanReview(
    id: string,
    expectedPayloadHash: string,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return transaction(this.database, () => {
      const row = this.database.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
      if (!row) throw new Error(`Review not found: ${id}`);
      const review = mapReview(row);
      this.assertReviewConsumptionBinding(review, expectedBinding);
      if (review.status !== "pending") throw new Error("Review is no longer pending");
      if (review.action !== "agent.plan") throw new Error("Review is not a plan review");
      if (review.runId === undefined) throw new Error("Plan review is not bound to a run");
      const payload = this.parseVerifiedPlanReviewPayload(row, expectedPayloadHash);
      const item = this.requireWorkItem(review.workItemId);
      const run = this.requireRun(review.runId);
      this.requireExactPlanArtifact(
        payload.artifact_id,
        payload.artifact_sha256,
        item.id,
        run.id,
        true,
      );
      if (item.state !== "needs_review" || run.status !== "running" || run.leaseExpiresAt !== undefined) {
        throw new RunAttemptNotActiveError();
      }
      this.assertSolePendingReview(review);
      const latestReview = this.database.prepare(`
        SELECT id FROM reviews
        WHERE run_id = ? AND action = 'agent.plan'
        ORDER BY requested_at DESC, rowid DESC
        LIMIT 1
      `).get(run.id);
      if (!latestReview || value(latestReview, "id") !== review.id) {
        throw new Error("Plan review is not the current review for this run");
      }
      const planRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan'")
        .get(run.id);
      const reviewStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan_review'")
        .get(run.id);
      const synthesisStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'synthesis'")
        .get(run.id);
      if (!planRow || !reviewStageRow) throw new Error("Run has no plan review stages");
      const planStage = mapRunStage(planRow);
      const reviewStage = mapRunStage(reviewStageRow);
      const synthesisStage = synthesisStageRow === undefined
        ? undefined
        : mapRunStage(synthesisStageRow);
      if (planStage.status !== "passed" || reviewStage.status !== "waiting_for_human") {
        throw new Error("Plan review decision requires the current waiting plan stage");
      }
      if (synthesisStage !== undefined && synthesisStage.status !== "skipped" && synthesisStage.status !== "passed") {
        throw new Error("Plan review decision requires the current synthesized plan");
      }

      const timestamp = new Date().toISOString();
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updatedReview = this.database.prepare(`
        UPDATE reviews
        SET status = 'approved', decided_at = ?, decided_by = ?
        WHERE id = ? AND status = 'pending'
      `).run(timestamp, safeDecidedBy ?? null, review.id);
      if (updatedReview.changes !== 1) throw new Error("Review is no longer pending");
      this.settleAttentionNotification(`approval_requested:${review.id}`, timestamp);
      this.updateSettledStage(run, reviewStage, "passed", timestamp);

      const planOnly = run.resolvedMode === "plan_only";
      if (planOnly) {
        const stages = this.listRunStages(run.id);
        if (stages.some((stage) => (
          (stage.stageKey === "execute" || stage.stageKey === "review")
          && stage.status !== "skipped"
        ))) {
          throw new Error("Plan-only run has invalid terminal stage state");
        }
        const updatedRun = this.database.prepare(`
          UPDATE runs
          SET status = 'completed', process_id = NULL, process_group_id = NULL,
              process_started_at = NULL, process_ownership_token = NULL,
              lease_expires_at = NULL, ended_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_expires_at IS NULL
        `).run(timestamp, timestamp, run.id);
        if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
      } else {
        this.database
          .prepare("UPDATE runs SET updated_at = ? WHERE id = ? AND status = 'running' AND lease_expires_at IS NULL")
          .run(timestamp, run.id);
      }
      const nextState: WorkState = planOnly ? "completed" : "ready";
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ? AND state = 'needs_review'")
        .run(nextState, timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "review.approved", {
        review_id: review.id,
        decided_by: safeDecidedBy ?? null,
        payload_hash: review.payloadHash,
      }, timestamp);
      if (planOnly) {
        this.appendEvent(item.id, run.id, "run.finished", {
          state: "completed",
          exit_code: null,
          error_summary: null,
        }, timestamp);
      }
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: nextState,
      }, timestamp);
      return this.requireReview(review.id);
    });
  }

  requestPlanRevision(
    id: string,
    expectedPayloadHash: string,
    notes: string,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    if (notes.trim().length === 0) throw new Error("Plan revision notes are required");
    return transaction(this.database, () => {
      const row = this.database.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
      if (!row) throw new Error(`Review not found: ${id}`);
      const review = mapReview(row);
      this.assertReviewConsumptionBinding(review, expectedBinding);
      if (review.status !== "pending") throw new Error("Review is no longer pending");
      if (review.action !== "agent.plan") throw new Error("Review is not a plan review");
      if (review.runId === undefined) throw new Error("Plan review is not bound to a run");
      const payload = this.parseVerifiedPlanReviewPayload(row, expectedPayloadHash);
      const item = this.requireWorkItem(review.workItemId);
      const run = this.requireRun(review.runId);
      this.requireExactPlanArtifact(
        payload.artifact_id,
        payload.artifact_sha256,
        item.id,
        run.id,
      );
      if (item.state !== "needs_review" || run.status !== "running" || run.leaseExpiresAt !== undefined) {
        throw new RunAttemptNotActiveError();
      }
      this.assertSolePendingReview(review);
      const latestReview = this.database.prepare(`
        SELECT id FROM reviews
        WHERE run_id = ? AND action = 'agent.plan'
        ORDER BY requested_at DESC, rowid DESC
        LIMIT 1
      `).get(run.id);
      if (!latestReview || value(latestReview, "id") !== review.id) {
        throw new Error("Plan review is not the current review for this run");
      }
      const planRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan'")
        .get(run.id);
      const reviewStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'plan_review'")
        .get(run.id);
      const synthesisStageRow = this.database
        .prepare("SELECT * FROM run_stages WHERE run_id = ? AND stage_key = 'synthesis'")
        .get(run.id);
      if (!planRow || !reviewStageRow) throw new Error("Run has no plan review stages");
      const planStage = mapRunStage(planRow);
      const reviewStage = mapRunStage(reviewStageRow);
      const synthesisStage = synthesisStageRow === undefined
        ? undefined
        : mapRunStage(synthesisStageRow);
      if (planStage.status !== "passed" || reviewStage.status !== "waiting_for_human") {
        throw new Error("Plan review decision requires the current waiting plan stage");
      }
      if (synthesisStage !== undefined && synthesisStage.status !== "skipped" && synthesisStage.status !== "passed") {
        throw new Error("Plan review decision requires the current synthesized plan");
      }

      const limit = this.planRevisionLimit(run);
      const rejectedCount = numberValue(this.database.prepare(`
        SELECT COUNT(*) AS rejected_count FROM reviews
        WHERE run_id = ? AND action = 'agent.plan' AND status = 'rejected'
      `).get(run.id)!, "rejected_count");
      const exhausted = rejectedCount >= limit;
      const timestamp = new Date().toISOString();
      const safeNotes = String(this.redact(notes));
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updatedReview = this.database.prepare(`
        UPDATE reviews
        SET status = 'rejected', decided_at = ?, decided_by = ?, decision_note = ?
        WHERE id = ? AND status = 'pending'
      `).run(timestamp, safeDecidedBy ?? null, safeNotes, review.id);
      if (updatedReview.changes !== 1) throw new Error("Review is no longer pending");
      this.settleAttentionNotification(`approval_requested:${review.id}`, timestamp);
      this.appendEvent(item.id, run.id, "review.rejected", {
        review_id: review.id,
        decided_by: safeDecidedBy ?? null,
        payload_hash: review.payloadHash,
      }, timestamp);

      if (exhausted) {
        const errorSummary = "Plan revision limit exhausted";
        this.settleRunStages(run, "failed", timestamp, { errorSummary });
        const updatedRun = this.database.prepare(`
          UPDATE runs
          SET status = 'failed', process_id = NULL, process_group_id = NULL,
              process_started_at = NULL, process_ownership_token = NULL,
              lease_expires_at = NULL, ended_at = ?, error_summary = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_expires_at IS NULL
        `).run(timestamp, errorSummary, timestamp, run.id);
        if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
        const updatedWork = this.database
          .prepare("UPDATE work_items SET state = 'blocked', updated_at = ? WHERE id = ? AND state = 'needs_review'")
          .run(timestamp, item.id);
        if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
        this.appendEvent(item.id, run.id, "run.finished", {
          state: "blocked",
          exit_code: null,
          error_summary: errorSummary,
        }, timestamp);
        this.appendEvent(item.id, run.id, "work.transitioned", {
          from: item.state,
          to: "blocked",
        }, timestamp);
        return this.requireReview(review.id);
      }

      const updatedPlan = this.database.prepare(`
        UPDATE run_stages
        SET status = 'retrying', attempt_count = 0, started_at = NULL, ended_at = NULL,
            output_text = NULL, error_summary = NULL
        WHERE id = ? AND status = 'passed'
      `).run(planStage.id);
      const updatedReviewStage = this.database.prepare(`
        UPDATE run_stages
        SET status = 'pending', started_at = NULL, ended_at = NULL,
            output_text = NULL, error_summary = NULL
        WHERE id = ? AND status = 'waiting_for_human'
      `).run(reviewStage.id);
      const updatedSynthesis = synthesisStage === undefined || synthesisStage.status === "skipped"
        ? { changes: 1 }
        : this.database.prepare(`
            UPDATE run_stages
            SET status = 'pending', attempt_count = 0, started_at = NULL, ended_at = NULL,
                output_text = NULL, error_summary = NULL
            WHERE id = ? AND status = 'passed'
          `).run(synthesisStage.id);
      if (
        updatedPlan.changes !== 1
        || updatedReviewStage.changes !== 1
        || updatedSynthesis.changes !== 1
      ) {
        throw new RunAttemptNotActiveError();
      }
      this.appendEvent(item.id, run.id, "stage.transitioned", {
        stage_key: "plan",
        from: "passed",
        to: "retrying",
        attempt_count: 0,
      }, timestamp);
      this.appendEvent(item.id, run.id, "stage.transitioned", {
        stage_key: "plan_review",
        from: "waiting_for_human",
        to: "pending",
        attempt_count: reviewStage.attemptCount,
      }, timestamp);
      if (synthesisStage !== undefined && synthesisStage.status !== "skipped") {
        this.appendEvent(item.id, run.id, "stage.transitioned", {
          stage_key: "synthesis",
          from: "passed",
          to: "pending",
          attempt_count: 0,
        }, timestamp);
      }
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = 'ready', updated_at = ? WHERE id = ? AND state = 'needs_review'")
        .run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.database
        .prepare("UPDATE runs SET updated_at = ? WHERE id = ? AND status = 'running' AND lease_expires_at IS NULL")
        .run(timestamp, run.id);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "ready",
      }, timestamp);
      return this.requireReview(review.id);
    });
  }

  cancelPendingReview(
    id: string,
    expectedPayloadHash: string,
    decidedBy?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return transaction(this.database, () => {
      const row = this.database.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
      if (!row) throw new Error(`Review not found: ${id}`);
      const review = mapReview(row);
      this.assertReviewConsumptionBinding(review, expectedBinding);
      if (review.status !== "pending") throw new Error("Review is no longer pending");
      if (review.runId === undefined) throw new Error("Review is not bound to a run");
      if (review.action !== "agent.plan" && review.action !== "agent.output") {
        throw new Error(`Review cannot be cancelled: ${review.action}`);
      }
      const payloadJson = value(row, "payload_json");
      if (
        expectedPayloadHash !== review.payloadHash
        || this.hashPayload(payloadJson) !== review.payloadHash
      ) {
        throw new Error("Review payload hash mismatch");
      }
      const item = this.requireWorkItem(review.workItemId);
      const run = this.requireRun(review.runId);
      if (
        item.state !== "needs_review"
        || run.leaseExpiresAt !== undefined
        || (review.action === "agent.plan" && run.status !== "running")
        || (review.action === "agent.output" && run.status !== "completed")
      ) {
        throw new RunAttemptNotActiveError();
      }
      this.assertSolePendingReview(review);
      if (review.action === "agent.plan") {
        const payload = this.parseVerifiedPlanReviewPayload(row, expectedPayloadHash);
        this.requireExactPlanArtifact(
          payload.artifact_id,
          payload.artifact_sha256,
          item.id,
          run.id,
        );
      }
      const stages = this.listRunStages(run.id);
      const waitingStage = stages.find(({ stageKey }) => (
        stageKey === (review.action === "agent.plan" ? "plan_review" : "review")
      ));
      if (waitingStage?.status !== "waiting_for_human") {
        throw new Error("Review cancellation requires the current waiting stage");
      }

      const timestamp = new Date().toISOString();
      const errorSummary = "Cancellation requested";
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const updatedReview = this.database.prepare(`
        UPDATE reviews
        SET status = 'rejected', decided_at = ?, decided_by = ?, decision_note = ?
        WHERE id = ? AND status = 'pending'
      `).run(timestamp, safeDecidedBy ?? null, errorSummary, review.id);
      if (updatedReview.changes !== 1) throw new Error("Review is no longer pending");
      this.settleAttentionNotification(`approval_requested:${review.id}`, timestamp);
      this.settleRunStages(run, "cancelled", timestamp, { errorSummary });
      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET status = 'cancelled', process_id = NULL, process_group_id = NULL,
            process_started_at = NULL, process_ownership_token = NULL,
            lease_expires_at = NULL, ended_at = ?, error_summary = ?, updated_at = ?
        WHERE id = ? AND status = ? AND lease_expires_at IS NULL
      `).run(timestamp, errorSummary, timestamp, run.id, run.status);
      if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
      const updatedWork = this.database
        .prepare("UPDATE work_items SET state = 'cancelled', updated_at = ? WHERE id = ? AND state = 'needs_review'")
        .run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "run.cancellation_requested", {}, timestamp);
      this.appendEvent(item.id, run.id, "review.rejected", {
        review_id: review.id,
        decided_by: safeDecidedBy ?? null,
        payload_hash: review.payloadHash,
      }, timestamp);
      this.appendEvent(item.id, run.id, "run.cancelled", {
        reason: "review_cancelled",
      }, timestamp);
      this.appendEvent(item.id, run.id, "work.transitioned", {
        from: item.state,
        to: "cancelled",
      }, timestamp);
      return this.requireReview(review.id);
    });
  }

  resolveReview(
    id: string,
    decision: Exclude<ReviewStatus, "pending">,
    expectedPayloadHash: string,
    decidedBy?: string,
    decisionNote?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return transaction(this.database, () => {
      const review = this.requireReview(id);
      if (review.action === "git.apply" && this.listGitApplyMutationClaims().some(({ reviewId }) => reviewId === id)) {
        throw new Error("Git apply mutation is in progress or requires recovery");
      }
      this.assertReviewConsumptionBinding(review, expectedBinding);
      if (review.status !== "pending") throw new Error("Review is no longer pending");
      if (review.action === "agent.plan") {
        throw new Error("Plan reviews require a specialized decision");
      }
      const item = this.requireWorkItem(review.workItemId);
      if (item.state !== "needs_review") {
        throw new Error("Review decision requires needs_review state");
      }
      if (review.action === "agent.output") {
        const stagedReviewRows = this.database.prepare(`
          SELECT run_stages.id, run_stages.run_id, run_stages.status
          FROM run_stages
          JOIN runs ON runs.id = run_stages.run_id
          WHERE runs.work_item_id = ? AND run_stages.stage_key = 'review'
        `).all(review.workItemId);
        const waitingReviewRows = stagedReviewRows.filter(
          (row) => value(row, "status") === "waiting_for_human",
        );
        if (
          stagedReviewRows.length > 0
          && (
            waitingReviewRows.length !== 1
            || review.runId === undefined
            || value(waitingReviewRows[0]!, "run_id") !== review.runId
          )
        ) {
          throw new Error("Staged review decision must target the current waiting run");
        }
      }
      const actualPayloadHash = this.hashPayload(JSON.stringify(review.payload));
      if (expectedPayloadHash !== review.payloadHash || actualPayloadHash !== review.payloadHash) {
        throw new Error("Review payload hash mismatch");
      }
      if (review.action === "agent.output") {
        const payloadRecord = review.payload !== null
          && typeof review.payload === "object"
          && !Array.isArray(review.payload)
          ? review.payload as Record<string, unknown>
          : undefined;
        const workflowPackResult = payloadRecord?.workflow_pack_result;
        const reviewedRun = review.runId === undefined ? undefined : this.requireRun(review.runId);
        const reviewedPack = reviewedRun === undefined
          ? undefined
          : workflowPackForDefinition(reviewedRun.workflowId, reviewedRun.workflowVersion);
        if (
          decision === "approved"
          && reviewedPack !== undefined
          && reviewedPack.workflowId !== "article"
          && (
            review.runId === undefined
            || workflowPackResult === undefined
            || workflowPackResult === null
            || typeof workflowPackResult !== "object"
            || Array.isArray(workflowPackResult)
            || !this.isTrustedWorkflowPackReviewPayload(
              review.runId,
              review.workItemId,
              payloadRecord!,
              workflowPackResult,
            )
          )
        ) {
          throw new Error("Workflow pack review authorization is invalid");
        }
        if (
          decision === "approved"
          && reviewedPack?.workflowId === "article"
          && (
            review.runId === undefined
            || !this.isTrustedArticleReviewPayload(
              review.runId,
              review.workItemId,
              review.payload,
            )
          )
        ) {
          throw new Error("Article review authorization is invalid");
        }
        const isResearchReview = payloadRecord !== undefined
          && "execution_invocation_id" in payloadRecord;
        if (isResearchReview) {
          const parsed = researchReviewPayloadSchema.safeParse(review.payload);
          if (!parsed.success || review.runId === undefined) {
            throw new Error("Research review payload is invalid");
          }
          this.requireExactResearchArtifact(
            parsed.data.report_artifact_id,
            parsed.data.report_artifact_sha256,
            "research.report",
            parsed.data.execution_invocation_id,
            review.workItemId,
            review.runId,
            true,
          );
          this.requireExactResearchArtifact(
            parsed.data.sources_artifact_id,
            parsed.data.sources_artifact_sha256,
            "research.sources",
            parsed.data.execution_invocation_id,
            review.workItemId,
            review.runId,
            true,
          );
        }
      }
      if (decision === "approved" && review.action !== "agent.output") {
        throw new Error(`No trusted dispatcher for review action: ${review.action}`);
      }
      const now = new Date().toISOString();
      const nextState: WorkState = decision === "approved" ? "completed" : "blocked";
      assertTransition(item.state, nextState);
      const safeDecidedBy = decidedBy === undefined ? undefined : String(this.redact(decidedBy));
      const safeDecisionNote = decisionNote === undefined
        ? undefined
        : String(this.redact(decisionNote));
      this.database
        .prepare(`
          UPDATE reviews
          SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?
          WHERE id = ? AND status = 'pending'
        `)
        .run(decision, now, safeDecidedBy ?? null, safeDecisionNote ?? null, id);
      this.settleAttentionNotification(`approval_requested:${review.id}`, now);
      if (review.runId !== undefined && review.action === "agent.output") {
        const stage = this.database
          .prepare("SELECT id, status FROM run_stages WHERE run_id = ? AND stage_key = 'review'")
          .get(review.runId);
        if (stage) {
          const stageStatus = value(stage, "status") as RunStageStatus;
          if (stageStatus !== "waiting_for_human") {
            throw new Error(`Invalid stage transition: ${stageStatus} -> ${decision === "approved" ? "passed" : "failed"}`);
          }
          this.database
            .prepare("UPDATE run_stages SET status = ?, ended_at = ? WHERE id = ?")
            .run(decision === "approved" ? "passed" : "failed", now, value(stage, "id"));
          this.appendEvent(review.workItemId, review.runId, "stage.transitioned", {
            stage_key: "review",
            from: "waiting_for_human",
            to: decision === "approved" ? "passed" : "failed",
          }, now);
        }
      }
      this.database
        .prepare("UPDATE work_items SET state = ?, updated_at = ? WHERE id = ?")
        .run(nextState, now, review.workItemId);
      this.appendEvent(
        review.workItemId,
        review.runId,
        decision === "approved" ? "review.approved" : "review.rejected",
        { review_id: id, decided_by: safeDecidedBy ?? null, payload_hash: review.payloadHash },
        now,
      );
      this.appendEvent(
        review.workItemId,
        review.runId,
        "work.transitioned",
        { from: item.state, to: nextState },
        now,
      );
      return this.requireReview(id);
    });
  }

  approveReview(
    id: string,
    expectedPayloadHash: string,
    decidedBy?: string,
    decisionNote?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return this.resolveReview(id, "approved", expectedPayloadHash, decidedBy, decisionNote, expectedBinding);
  }

  rejectReview(
    id: string,
    expectedPayloadHash: string,
    decidedBy?: string,
    decisionNote?: string,
    expectedBinding?: ExecutionBinding,
  ): ReviewRecord {
    return this.resolveReview(id, "rejected", expectedPayloadHash, decidedBy, decisionNote, expectedBinding);
  }

  createOrGetRemoteJob(input: CreateRemoteJobInput, now = new Date()): RemoteJobRecord {
    return transaction(this.database, () => {
      const invocationRow = this.database
        .prepare("SELECT * FROM agent_invocations WHERE id = ?")
        .get(input.invocationId);
      if (!invocationRow) throw new Error(`Agent invocation not found: ${input.invocationId}`);
      const invocation = mapAgentInvocation(invocationRow);
      if (invocation.status !== "running" || invocation.executionLocation !== "remote") {
        throw new Error("Remote job requires a running remote invocation");
      }
      const idempotencyKey = this.controlValue(input.idempotencyKey, "remote idempotency key");
      const supplied = parseRemoteExecutionRequest(input.request);
      if (supplied.idempotencyKey !== idempotencyKey) {
        throw new Error("Remote request idempotency key mismatch");
      }
      const request = parseRemoteExecutionRequest(this.redact(supplied));
      const requestJson = JSON.stringify(request);
      const requestHash = this.hashPayload(requestJson);
      const existing = this.database
        .prepare("SELECT * FROM remote_jobs WHERE invocation_id = ? OR idempotency_key = ?")
        .get(invocation.id, idempotencyKey);
      if (existing) {
        const job = mapRemoteJob(existing);
        if (job.invocationId !== invocation.id || job.idempotencyKey !== idempotencyKey || job.requestHash !== requestHash) {
          throw new Error("Remote job idempotency collision");
        }
        return this.requireRemoteJob(job.id);
      }
      const timestamp = now.toISOString();
      const id = randomUUID();
      this.database.prepare(`
        INSERT INTO remote_jobs (
          id, work_item_id, run_id, invocation_id, idempotency_key, status,
          request_json, request_hash, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending_dispatch', ?, ?, ?, ?, ?)
      `).run(
        id,
        invocation.workItemId,
        invocation.runId,
        invocation.id,
        idempotencyKey,
        requestJson,
        requestHash,
        timestamp,
        timestamp,
        timestamp,
      );
      return this.requireRemoteJob(id);
    });
  }

  listRemoteJobs(workItemId?: string): RemoteJobRecord[] {
    const rows = workItemId === undefined
      ? this.database.prepare("SELECT * FROM remote_jobs ORDER BY created_at, id").all()
      : this.database.prepare(`
          SELECT * FROM remote_jobs
          WHERE work_item_id = ?
          ORDER BY created_at, id
        `).all(workItemId);
    return rows.map(mapRemoteJob);
  }

  pauseRunForRemoteJob(id: string, runId: string, attemptToken: string, now = new Date()): RunRecord {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const run = this.requireActiveRunAttempt(runId, attemptToken, timestamp);
      const job = this.requireRemoteJob(id);
      if (job.runId !== run.id || job.workItemId !== run.workItemId || job.terminalAt !== undefined) {
        throw new Error("Remote job does not belong to the active run");
      }
      const invocation = this.listAgentInvocations(job.workItemId, job.runId)
        .find(({ id: invocationId }) => invocationId === job.invocationId);
      if (invocation?.status !== "running" || invocation.executionLocation !== "remote") {
        throw new Error("Remote job has no active remote invocation");
      }
      const updated = this.database.prepare(`
        UPDATE runs
        SET status = 'running', process_id = NULL, process_group_id = NULL,
            process_started_at = NULL, process_ownership_token = NULL,
            lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status IN ('claimed','running')
          AND lease_expires_at IS NOT NULL
      `).run(timestamp, run.id, attemptToken);
      if (updated.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(run.workItemId, run.id, "run.remote_waiting", {
        remote_job_id: job.id,
      }, timestamp);
      return this.requireRun(run.id);
    });
  }

  claimRemoteJobContinuation(
    id: string,
    options: { now?: Date; leaseMs?: number } = {},
  ): ClaimedRun {
    return transaction(this.database, () => {
      const timestamp = (options.now ?? new Date()).toISOString();
      const leaseMs = options.leaseMs ?? 30_000;
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Run lease must be positive");
      const job = this.requireRemoteJob(id);
      if (job.status !== "waiting_for_human" && job.terminalAt === undefined) {
        throw new Error("Remote job has no actionable observation");
      }
      const invocationRow = this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(job.invocationId);
      if (!invocationRow) throw new Error(`Agent invocation not found: ${job.invocationId}`);
      const invocation = mapAgentInvocation(invocationRow);
      if (invocation.status !== "running" || invocation.executionLocation !== "remote") {
        throw new Error("Remote continuation requires an active remote invocation");
      }
      const run = this.requireRun(job.runId);
      const item = this.requireWorkItem(job.workItemId);
      const recoveringExpiredClaim = run.leaseExpiresAt !== undefined
        && run.leaseExpiresAt <= timestamp;
      if (
        run.workItemId !== item.id
        || run.status !== "running"
        || (run.leaseExpiresAt !== undefined && !recoveringExpiredClaim)
        || !["running", "needs_input", "needs_review"].includes(item.state)
      ) {
        throw new RunAttemptNotActiveError();
      }
      const stageRow = this.database.prepare(`
        SELECT * FROM run_stages WHERE run_id = ? AND stage_key = ?
      `).get(run.id, invocation.stageKey);
      if (!stageRow) throw new Error(`Run stage not found: ${invocation.stageKey}`);
      const stage = mapRunStage(stageRow);
      if (
        stage.kind !== "agent"
        || !["running", "waiting_for_human", "retrying"].includes(stage.status)
        || (recoveringExpiredClaim && stage.status !== "retrying")
      ) {
        throw new Error("Remote invocation stage is not waiting for reconciliation");
      }

      if (!recoveringExpiredClaim) {
        this.database.prepare(`
          UPDATE human_gates
          SET status = 'cancelled', resolved_at = ?, resolved_by = 'remote_reconciliation'
          WHERE run_id = ? AND status = 'pending'
        `).run(timestamp, run.id);
        this.database.prepare(`
          UPDATE reviews
          SET status = 'rejected', decided_at = ?, decided_by = 'remote_reconciliation',
              decision_note = 'Remote execution reconciled'
          WHERE run_id = ? AND status = 'pending'
        `).run(timestamp, run.id);
        this.database.prepare(`
          UPDATE run_stages
          SET status = 'retrying', started_at = NULL,
              attempt_count = CASE WHEN attempt_count > 0 THEN attempt_count - 1 ELSE 0 END
          WHERE id = ? AND status IN ('running','waiting_for_human')
        `).run(stage.id);
      }
      const attemptToken = randomUUID();
      const leaseExpiresAt = new Date(Date.parse(timestamp) + leaseMs).toISOString();
      const updatedRun = this.database.prepare(`
        UPDATE runs
        SET attempt_token = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND attempt_token = ? AND status = 'running'
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
      `).run(attemptToken, leaseExpiresAt, timestamp, run.id, run.attemptToken, timestamp);
      if (updatedRun.changes !== 1) throw new RunAttemptNotActiveError();
      const updatedWork = this.database.prepare(`
        UPDATE work_items SET state = 'running', updated_at = ?
        WHERE id = ? AND state IN ('running','needs_input','needs_review')
      `).run(timestamp, item.id);
      if (updatedWork.changes !== 1) throw new RunAttemptNotActiveError();
      this.appendEvent(item.id, run.id, "run.remote_reconciled", {
        remote_job_id: job.id,
        remote_status: job.status,
      }, timestamp);
      return { run: this.requireRun(run.id), workItem: this.requireWorkItem(item.id) };
    });
  }

  markRemoteDispatch(
    id: string,
    observation: RemoteExecutionObservation,
    options: { now?: Date; nextAttemptAt?: string } = {},
  ): RemoteJobRecord {
    return this.recordRemoteObservation(id, observation, options, true);
  }

  recordRemoteObservation(
    id: string,
    input: RemoteExecutionObservation,
    options: { now?: Date; nextAttemptAt?: string } = {},
    dispatch = false,
  ): RemoteJobRecord {
    return transaction(this.database, () => {
      const observation = parseRemoteExecutionObservation(this.redact(input));
      const job = this.requireRemoteJob(id);
      if (job.terminalAt !== undefined) throw new Error("Remote job is terminal; observation rejected");
      if (dispatch !== (job.status === "pending_dispatch")) {
        throw new Error(dispatch ? "Remote dispatch already recorded" : "Remote job has not been dispatched");
      }
      if (job.providerJobId !== undefined && observation.remoteJobId !== job.providerJobId) {
        throw new Error("Remote observation provider job mismatch");
      }
      if (job.observationCursor !== undefined && observation.cursor <= job.observationCursor) {
        throw new Error("Remote observation cursor is not monotonic");
      }
      if (job.observationCursor !== undefined && observation.cursor !== job.observationCursor + 1) {
        throw new Error("Remote observation cursor is not contiguous");
      }
      if (job.observationCursor === undefined && observation.cursor !== 0) {
        throw new Error("Initial remote observation cursor must be zero");
      }
      const allowed: Record<PersistedRemoteJobStatus, readonly RemoteJobStatus[]> = {
        pending_dispatch: ["queued", "running", "waiting_for_human", "completed", "failed", "cancelled"],
        queued: ["queued", "running", "waiting_for_human", "completed", "failed", "cancelled"],
        running: ["running", "waiting_for_human", "completed", "failed", "cancelled"],
        waiting_for_human: ["running", "waiting_for_human", "completed", "failed", "cancelled"],
        completed: [], failed: [], cancelled: [],
      };
      if (!allowed[job.status].includes(observation.status)) {
        throw new Error(`Invalid remote observation transition: ${job.status} -> ${observation.status}`);
      }
      const timestamp = (options.now ?? new Date()).toISOString();
      const observationJson = JSON.stringify(observation);
      const observationHash = this.hashPayload(observationJson);
      const terminal = observation.status === "completed"
        || observation.status === "failed"
        || observation.status === "cancelled";
      const resultJson = observation.result === undefined ? null : JSON.stringify(observation.result);
      const resultHash = resultJson === null ? null : this.hashPayload(resultJson);
      const failureReason = observation.status === "failed" && observation.result?.status === "failed"
        ? String(this.redact(observation.result.error))
        : null;
      this.database.prepare(`
        INSERT INTO remote_job_observations (
          remote_job_id, observation_cursor, provider_job_id, status,
          observation_json, observation_hash, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, observation.cursor, observation.remoteJobId, observation.status, observationJson, observationHash, timestamp);
      const updated = this.database.prepare(`
        UPDATE remote_jobs
        SET provider_job_id = ?, status = ?, observation_cursor = ?, result_json = ?, result_hash = ?,
            failure_reason = ?, next_attempt_at = ?, dispatched_at = COALESCE(dispatched_at, ?),
            heartbeat_at = ?, lease_expires_at = NULL, terminal_at = ?, updated_at = ?
        WHERE id = ? AND observation_cursor IS ? AND status = ?
      `).run(
        observation.remoteJobId,
        observation.status,
        observation.cursor,
        resultJson,
        resultHash,
        failureReason,
        terminal ? timestamp : options.nextAttemptAt ?? timestamp,
        timestamp,
        timestamp,
        terminal ? timestamp : null,
        timestamp,
        id,
        job.observationCursor ?? null,
        job.status,
      );
      if (updated.changes !== 1) throw new Error("Remote observation lost an update race");
      if (terminal) {
        const kind: NotificationKind = observation.status === "completed"
          ? "job_completed"
          : observation.status === "failed"
            ? "job_failed"
            : "job_cancelled";
        this.insertNotification({
          kind,
          workItemId: job.workItemId,
          runId: job.runId,
          remoteJobId: job.id,
          dedupeKey: `${kind}:${job.id}`,
          payload: { remote_job_id: job.id, status: observation.status, result: observation.result ?? null },
        }, timestamp);
      }
      return this.requireRemoteJob(id);
    });
  }

  claimDueRemoteJob(now = new Date(), leaseMs = 30_000): RemoteJobRecord | undefined {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Remote lease must be positive");
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const row = this.database.prepare(`
        SELECT * FROM remote_jobs
        WHERE (
            status IN ('pending_dispatch','queued','running')
            OR (status = 'waiting_for_human' AND cancellation_requested_at IS NOT NULL)
          )
          AND next_attempt_at <= ?
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
        ORDER BY next_attempt_at, created_at, id LIMIT 1
      `).get(timestamp, timestamp);
      if (!row) return undefined;
      const job = mapRemoteJob(row);
      const leasedUntil = new Date(now.getTime() + leaseMs).toISOString();
      const updated = this.database.prepare(`
        UPDATE remote_jobs SET lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND next_attempt_at = ? AND status = ? AND lease_expires_at IS ?
      `).run(leasedUntil, timestamp, job.id, job.nextAttemptAt, job.status, job.leaseExpiresAt ?? null);
      return updated.changes === 1 ? this.requireRemoteJob(job.id) : undefined;
    });
  }

  markRemoteHeartbeat(
    id: string,
    options: { now?: Date; nextAttemptAt?: string } = {},
  ): RemoteJobRecord {
    return transaction(this.database, () => {
      const job = this.requireRemoteJob(id);
      if (job.terminalAt !== undefined) throw new Error("Remote job is terminal");
      const timestamp = (options.now ?? new Date()).toISOString();
      this.database.prepare(`
        UPDATE remote_jobs SET heartbeat_at = ?, next_attempt_at = ?, lease_expires_at = NULL,
          updated_at = ? WHERE id = ?
      `).run(timestamp, options.nextAttemptAt ?? timestamp, timestamp, id);
      return this.requireRemoteJob(id);
    });
  }

  requestRemoteCancellation(id: string, now = new Date()): RemoteJobRecord {
    return transaction(this.database, () => {
      const job = this.requireRemoteJob(id);
      if (job.terminalAt !== undefined) return job;
      if (job.cancellationRequestedAt !== undefined) return job;
      const timestamp = now.toISOString();
      this.database.prepare(`
        UPDATE remote_jobs
        SET cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
            next_attempt_at = ?, updated_at = ? WHERE id = ?
      `).run(timestamp, timestamp, timestamp, id);
      return this.requireRemoteJob(id);
    });
  }

  prepareRemoteSubmission(id: string, now = new Date()): RemoteJobRecord {
    return transaction(this.database, () => {
      const job = this.requireRemoteJob(id);
      if (job.status !== "pending_dispatch" || job.terminalAt !== undefined) {
        throw new Error("Remote submission requires a pending dispatch");
      }
      const timestamp = now.toISOString();
      if (job.cancellationRequestedAt !== undefined && job.dispatchedAt === undefined) {
        return this.recordLocalRemoteCancellation(job, timestamp);
      }
      if (job.dispatchedAt !== undefined) return job;
      const updated = this.database.prepare(`
        UPDATE remote_jobs
        SET dispatched_at = ?, updated_at = ?
        WHERE id = ? AND status = 'pending_dispatch' AND terminal_at IS NULL
          AND cancellation_requested_at IS NULL AND dispatched_at IS NULL
      `).run(timestamp, timestamp, id);
      if (updated.changes !== 1) return this.requireRemoteJob(id);
      return this.requireRemoteJob(id);
    });
  }

  settleRemoteCancellationBeforeSubmission(id: string, now = new Date()): RemoteJobRecord | undefined {
    return transaction(this.database, () => {
      const job = this.requireRemoteJob(id);
      if (
        job.status !== "pending_dispatch"
        || job.terminalAt !== undefined
        || job.cancellationRequestedAt === undefined
        || job.dispatchedAt !== undefined
      ) return undefined;
      return this.recordLocalRemoteCancellation(job, now.toISOString());
    });
  }

  cancelRemoteJobBeforeDispatch(id: string, now = new Date()): RemoteJobRecord {
    const cancelled = this.settleRemoteCancellationBeforeSubmission(id, now);
    if (cancelled === undefined) {
      throw new Error("Local remote cancellation requires a cancelled pending dispatch");
    }
    return cancelled;
  }

  recordRemoteAttemptFailure(id: string, input: unknown, now = new Date()): RemoteJobRecord {
    return transaction(this.database, () => {
      const job = this.requireRemoteJob(id);
      if (job.terminalAt !== undefined) return job;
      const timestamp = now.toISOString();
      if (
        job.status === "pending_dispatch"
        && job.cancellationRequestedAt !== undefined
        && job.dispatchedAt === undefined
      ) return this.recordLocalRemoteCancellation(job, timestamp);
      const reason = String(this.redact(input instanceof Error ? input.message : String(input))).slice(0, 2_000);
      if (job.retryCount === 3) {
        this.database.prepare(`
          UPDATE remote_jobs
          SET status = 'failed', next_attempt_at = ?, lease_expires_at = NULL,
              failure_reason = ?, terminal_at = ?, updated_at = ? WHERE id = ?
        `).run(timestamp, reason, timestamp, timestamp, job.id);
        this.insertNotification({
          kind: "job_failed",
          workItemId: job.workItemId,
          runId: job.runId,
          remoteJobId: job.id,
          dedupeKey: `job_failed:${job.id}`,
          payload: { remote_job_id: job.id, status: "failed", reason },
        }, timestamp);
      } else {
        const retryCount = job.retryCount + 1;
        const nextAttemptAt = new Date(now.getTime() + (2 ** (retryCount - 1)) * 1_000).toISOString();
        this.database.prepare(`
          UPDATE remote_jobs
          SET retry_count = ?, next_attempt_at = ?, lease_expires_at = NULL,
              failure_reason = ?, updated_at = ? WHERE id = ?
        `).run(retryCount, nextAttemptAt, reason, timestamp, job.id);
      }
      return this.requireRemoteJob(job.id);
    });
  }

  reconcileRemoteJobs(now = new Date()): RemoteJobRecord[] {
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const staleBefore = new Date(now.getTime() - 60_000).toISOString();
      const rows = this.database.prepare(`
        SELECT * FROM remote_jobs
        WHERE next_attempt_at <= ? AND (
          (status = 'pending_dispatch' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
          OR (
            (
              status IN ('queued','running')
              OR (status = 'waiting_for_human' AND cancellation_requested_at IS NOT NULL)
            )
            AND heartbeat_at IS NOT NULL AND heartbeat_at < ?
            AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
          )
        )
        ORDER BY heartbeat_at, id
      `).all(timestamp, timestamp, staleBefore, timestamp);
      const reconciled: RemoteJobRecord[] = [];
      for (const row of rows) {
        const job = mapRemoteJob(row);
        if (job.status !== "pending_dispatch") {
          this.database.prepare(`
            UPDATE remote_jobs
            SET next_attempt_at = ?, lease_expires_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(timestamp, timestamp, job.id);
        } else if (job.retryCount === 3) {
          const failureReason = job.status === "pending_dispatch"
            ? "Remote dispatch retry limit exhausted"
            : "Remote heartbeat retry limit exhausted";
          this.database.prepare(`
            UPDATE remote_jobs
            SET status = 'failed', retry_count = ?, next_attempt_at = ?, lease_expires_at = NULL,
                failure_reason = ?, terminal_at = ?, updated_at = ? WHERE id = ?
          `).run(job.retryCount, timestamp, failureReason, timestamp, timestamp, job.id);
          this.insertNotification({
            kind: "job_failed",
            workItemId: job.workItemId,
            runId: job.runId,
            remoteJobId: job.id,
            dedupeKey: `job_failed:${job.id}`,
            payload: { remote_job_id: job.id, status: "failed", reason: failureReason },
          }, timestamp);
        } else {
          const retryCount = job.retryCount + 1;
          const nextAttemptAt = new Date(now.getTime() + (2 ** (retryCount - 1)) * 1_000).toISOString();
          this.database.prepare(`
            UPDATE remote_jobs
            SET retry_count = ?, next_attempt_at = ?, lease_expires_at = NULL,
              updated_at = ? WHERE id = ?
          `).run(retryCount, nextAttemptAt, timestamp, job.id);
        }
        reconciled.push(this.requireRemoteJob(job.id));
      }
      return reconciled;
    });
  }

  enqueueNotification(input: EnqueueNotificationInput, now = new Date()): NotificationRecord {
    return transaction(this.database, () => this.insertNotification(input, now.toISOString()));
  }

  claimNotificationDelivery(now = new Date(), leaseMs = 30_000): NotificationRecord | undefined {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Notification lease must be positive");
    return transaction(this.database, () => {
      const timestamp = now.toISOString();
      const row = this.database.prepare(`
        SELECT * FROM notification_outbox
        WHERE (status = 'pending' OR (status = 'delivering' AND lease_expires_at <= ?))
          AND next_attempt_at <= ?
        ORDER BY next_attempt_at, created_at, id LIMIT 1
      `).get(timestamp, timestamp);
      if (!row) return undefined;
      const notification = mapNotification(row);
      const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
      const claimToken = randomUUID();
      const updated = this.database.prepare(`
        UPDATE notification_outbox
        SET status = 'delivering', attempt_count = attempt_count + 1,
            lease_expires_at = ?, claim_token = ?, updated_at = ?
        WHERE id = ? AND status = ? AND attempt_count = ?
      `).run(leaseExpiresAt, claimToken, timestamp, notification.id, notification.status, notification.attemptCount);
      return updated.changes === 1 ? this.requireNotification(notification.id) : undefined;
    });
  }

  settleNotificationDelivery(
    id: string,
    claimToken: string,
    outcome: { delivered: true } | { delivered: false; error: string; nextAttemptAt: string },
    now = new Date(),
  ): NotificationRecord {
    return transaction(this.database, () => {
      const notification = this.requireNotification(id);
      if (notification.status !== "delivering" || notification.claimToken !== claimToken) {
        throw new Error("Notification delivery claim token is stale or invalid");
      }
      const timestamp = now.toISOString();
      if (outcome.delivered) {
        this.database.prepare(`
          UPDATE notification_outbox SET status = 'settled', lease_expires_at = NULL,
            claim_token = NULL, settled_at = ?, updated_at = ?
          WHERE id = ? AND status = 'delivering' AND claim_token = ?
        `).run(timestamp, timestamp, id, claimToken);
      } else {
        const error = String(this.redact(outcome.error));
        this.database.prepare(`
          UPDATE notification_outbox SET status = 'pending', lease_expires_at = NULL, claim_token = NULL,
            last_error = ?, next_attempt_at = ?, updated_at = ?
          WHERE id = ? AND status = 'delivering' AND claim_token = ?
        `).run(error, outcome.nextAttemptAt, timestamp, id, claimToken);
      }
      return this.requireNotification(id);
    });
  }

  listActiveNotifications(): NotificationRecord[] {
    return this.database.prepare(`
      SELECT * FROM notification_outbox WHERE status != 'settled'
      ORDER BY created_at, id
    `).all().map(mapNotification);
  }

  pruneNotifications(now = new Date()): number {
    const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000).toISOString();
    return Number(this.database.prepare(`
      DELETE FROM notification_outbox WHERE status = 'settled' AND settled_at < ?
    `).run(cutoff).changes);
  }

  private findBySource(envelope: IntakeEnvelope): { id: string } | undefined {
    const row = this.database
      .prepare("SELECT id FROM work_items WHERE source = ? AND source_event_id = ?")
      .get(envelope.source, envelope.source_event_id);
    return row ? { id: value(row, "id") } : undefined;
  }

  private registerWorkflowDefinition(
    definition: WorkflowDefinition,
    createdAt: string,
  ): void {
    const definitionJson = JSON.stringify(definition);
    const definitionHash = this.hashPayload(definitionJson);
    this.database.prepare(`
      INSERT INTO workflow_versions (
        workflow_id, version, definition_json, definition_hash, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workflow_id, version) DO NOTHING
    `).run(definition.id, definition.version, definitionJson, definitionHash, createdAt);
    const stored = this.database
      .prepare(`
        SELECT definition_json, definition_hash FROM workflow_versions
        WHERE workflow_id = ? AND version = ?
      `)
      .get(definition.id, definition.version);
    if (
      !stored
      || value(stored, "definition_hash") !== definitionHash
      || this.hashPayload(value(stored, "definition_json")) !== definitionHash
    ) {
      throw new Error(`Workflow definition hash mismatch: ${definition.id}@${definition.version}`);
    }
  }

  private settleRunStages(
    run: RunRecord,
    outcome: "review" | "failed" | "cancelled",
    timestamp: string,
    result: RunStageResult = {},
    allowSkippedPrefix = false,
  ): void {
    const stages = this.listRunStages(run.id);
    if (stages.length === 0) return;

    if (outcome === "review") {
      if (stages.some((stage) => stage.status === "failed" || stage.status === "cancelled")) {
        throw new Error("Review outcome contradicts terminal stage history");
      }
      if (
        run.workflowId === undefined
        && run.workflowVersion === undefined
        && stages.length === 1
        && stages[0]?.stageKey === "execute"
        && stages[0].kind === "agent"
        && (stages[0].status === "running" || stages[0].status === "passed")
      ) {
        if (stages[0].status === "running") {
          this.updateSettledStage(run, stages[0], "passed", timestamp, result);
        }
        return;
      }
      const execute = stages.find((stage) => stage.stageKey === "execute");
      const review = stages.find((stage) => stage.stageKey === "review");
      const executeIndex = stages.findIndex((stage) => stage.stageKey === "execute");
      if (
        !execute
        || executeIndex < 0
        || stages.slice(0, executeIndex).some((stage) => (
          stage.status !== "passed" && !isFrozenApplicabilitySkip(run, stage)
        ))
        || (execute.status !== "running" && execute.status !== "passed")
        || !review
        || review.status !== "pending"
      ) {
        throw new Error("Review-bound run has invalid stage state");
      }
      if (execute.status === "running") {
        this.updateSettledStage(run, execute, "passed", timestamp, result);
      }
      this.updateSettledStage(run, review, "waiting_for_human", timestamp);
      return;
    }

    const isNonterminal = (stage: RunStageRecord): boolean => (
      stage.status === "pending"
      || stage.status === "running"
      || stage.status === "waiting_for_human"
      || stage.status === "retrying"
    );
    const existingTerminal = stages.findIndex(
      (stage) => stage.status === "failed" || stage.status === "cancelled",
    );
    const terminalIndex = existingTerminal >= 0
      ? existingTerminal
      : stages.findIndex(isNonterminal);
    if (terminalIndex < 0) throw new Error("Run outcome contradicts terminal stage history");
    const terminalStage = stages[terminalIndex]!;
    if (stages.slice(0, terminalIndex).some((stage) => (
      stage.status !== "passed"
      && !(allowSkippedPrefix && stage.status === "skipped")
      && !isFrozenApplicabilitySkip(run, stage)
    ))) {
      throw new Error("Run outcome contradicts terminal stage history");
    }
    if (existingTerminal >= 0 && terminalStage.status !== outcome) {
      throw new Error("Run outcome contradicts terminal stage history");
    }
    if (stages.slice(terminalIndex + 1).some((stage) => (
      !isNonterminal(stage) && stage.status !== "skipped"
    ))) {
      throw new Error("Run outcome contradicts terminal stage history");
    }
    if (existingTerminal < 0) {
      this.updateSettledStage(run, terminalStage, outcome, timestamp, result);
    }
    for (const stage of stages.slice(terminalIndex + 1)) {
      if (isNonterminal(stage)) {
        this.updateSettledStage(run, stage, "skipped", timestamp);
      }
    }
  }

  private updateSettledStage(
    run: RunRecord,
    stage: RunStageRecord,
    status: "waiting_for_human" | "passed" | "failed" | "skipped" | "cancelled",
    timestamp: string,
    result: RunStageResult = {},
  ): void {
    const output = result.output === undefined ? undefined : String(this.redact(result.output));
    const errorSummary = result.errorSummary === undefined
      ? undefined
      : String(this.redact(result.errorSummary));
    const starts = status === "waiting_for_human";
    const ends = status !== "waiting_for_human";
    this.database.prepare(`
      UPDATE run_stages
      SET status = ?,
          started_at = CASE WHEN ? = 1 THEN COALESCE(started_at, ?) ELSE started_at END,
          ended_at = CASE WHEN ? = 1 THEN ? ELSE ended_at END,
          output_text = COALESCE(?, output_text),
          error_summary = COALESCE(?, error_summary)
      WHERE id = ?
    `).run(
      status,
      starts ? 1 : 0,
      timestamp,
      ends ? 1 : 0,
      timestamp,
      output ?? null,
      errorSummary ?? null,
      stage.id,
    );
    this.appendEvent(run.workItemId, run.id, "stage.transitioned", {
      stage_key: stage.stageKey,
      from: stage.status,
      to: status,
      attempt_count: stage.attemptCount,
    }, timestamp);
  }

  private parseVerifiedPlanReviewPayload(
    row: Row,
    expectedPayloadHash: string,
  ): z.infer<typeof planReviewPayloadSchema> {
    const storedHash = value(row, "payload_hash");
    const payloadJson = value(row, "payload_json");
    if (
      expectedPayloadHash !== storedHash
      || this.hashPayload(payloadJson) !== storedHash
    ) {
      throw new Error("Review payload hash mismatch");
    }
    const parsed = planReviewPayloadSchema.safeParse(JSON.parse(payloadJson));
    if (!parsed.success) throw new Error("Plan review payload is invalid");
    return parsed.data;
  }

  private assertSolePendingReview(review: ReviewRecord): void {
    const pending = this.database
      .prepare("SELECT id FROM reviews WHERE work_item_id = ? AND status = 'pending'")
      .all(review.workItemId);
    if (pending.length !== 1 || value(pending[0]!, "id") !== review.id) {
      throw new Error("Plan review must be the sole pending review");
    }
  }

  private requireExactPlanArtifact(
    artifactId: string,
    expectedHash: string,
    workItemId: string,
    runId: string,
    verifyPhysical = false,
  ): ArtifactRecord {
    const artifact = this.getArtifact(artifactId);
    if (!artifact) throw new Error(`Plan artifact not found: ${artifactId}`);
    if (artifact.workItemId !== workItemId || artifact.runId !== runId) {
      throw new Error("Plan artifact does not belong to this run");
    }
    if (artifact.kind !== "agent.plan") throw new Error("Artifact is not an agent plan");
    const metadata = planArtifactMetadataSchema.safeParse(artifact.metadata);
    if (!metadata.success || metadata.data.sha256 !== expectedHash) {
      throw new Error("Plan artifact hash mismatch");
    }
    if (verifyPhysical) {
      readVerifiedPlanFile(artifact.path, metadata.data.bytes, metadata.data.sha256);
    }
    return artifact;
  }

  private validateResearchCheckpoint(
    run: RunRecord,
    input: FinishResearchRunInput,
  ): true {
    const item = this.requireWorkItem(run.workItemId);
    if (item.workflow !== "research" || run.workflowId !== "research") {
      throw new Error("Research result checkpoint requires a versioned Research run");
    }
    const invocationRow = this.database
      .prepare("SELECT * FROM agent_invocations WHERE id = ?")
      .get(input.executionInvocationId);
    if (!invocationRow) throw new Error("Research execution invocation was not found");
    const invocation = mapAgentInvocation(invocationRow);
    if (
      invocation.runId !== run.id
      || invocation.workItemId !== run.workItemId
      || invocation.stageKey !== "execute"
      || invocation.role !== "executor"
      || invocation.status !== "finished"
      || invocation.resultStatus !== "completed"
      || invocation.result?.status !== "completed"
      || invocation.result.output !== input.output
    ) {
      throw new Error("Research result checkpoint is not bound to the finished execution invocation");
    }
    const existingArtifacts = this.listArtifacts(run.workItemId).filter((artifact) => (
      artifact.runId === run.id
      && (artifact.kind === "research.report" || artifact.kind === "research.sources")
    ));
    if (existingArtifacts.length !== 0) {
      throw new Error("Research result checkpoint already has artifacts");
    }
    const existingReviews = this.listReviews(run.workItemId).filter((review) => (
      review.runId === run.id && review.action === "agent.output"
    ));
    if (existingReviews.length !== 0) {
      throw new Error("Research result checkpoint already has an output review");
    }
    if (
      dirname(input.report.path) !== dirname(input.sources.path)
      || basename(dirname(input.report.path)) !== run.id
      || basename(input.report.path) !== "research-report.md"
      || basename(input.sources.path) !== "research-sources.json"
    ) {
      throw new Error("Research artifact path is invalid");
    }
    for (const artifact of [input.report, input.sources]) {
      if (
        !Number.isSafeInteger(artifact.bytes)
        || artifact.bytes < 0
        || !artifactSha256Schema.safeParse(artifact.sha256).success
      ) {
        throw new Error("Research artifact metadata is invalid");
      }
    }
    const report = parseResearchResult(invocation.result.output);
    const expectedReport = Buffer.from(researchReportMarkdown(report), "utf8");
    const expectedSources = Buffer.from(researchSourcesJson(report), "utf8");
    const reportContent = readVerifiedResearchFile(
      input.report.path,
      input.report.bytes,
      input.report.sha256,
    );
    const sourcesContent = readVerifiedResearchFile(
      input.sources.path,
      input.sources.bytes,
      input.sources.sha256,
    );
    if (!reportContent.equals(expectedReport) || !sourcesContent.equals(expectedSources)) {
      throw new Error("Research artifact content does not match the execution result");
    }
    return true;
  }

  private existingResearchCheckpoint(
    runId: string,
    attemptToken: string,
    input: FinishResearchRunInput,
  ): WorkItem | undefined {
    const row = this.database.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    if (!row) return undefined;
    const run = mapRun(row);
    if (run.attemptToken !== attemptToken || run.status !== "completed") return undefined;
    if (run.workflowId !== "research" || run.output !== input.output) {
      throw new Error("Persisted Research result checkpoint does not match");
    }
    const invocationRow = this.database
      .prepare("SELECT * FROM agent_invocations WHERE id = ?")
      .get(input.executionInvocationId);
    if (!invocationRow) throw new Error("Persisted Research execution invocation was not found");
    const invocation = mapAgentInvocation(invocationRow);
    if (
      invocation.runId !== run.id
      || invocation.stageKey !== "execute"
      || invocation.role !== "executor"
      || invocation.status !== "finished"
      || invocation.result?.status !== "completed"
      || invocation.result.output !== input.output
    ) {
      throw new Error("Persisted Research execution invocation does not match");
    }
    const artifacts = this.listArtifacts(run.workItemId).filter((artifact) => (
      artifact.runId === run.id
      && (artifact.kind === "research.report" || artifact.kind === "research.sources")
    ));
    const reportArtifact = artifacts.filter(({ kind }) => kind === "research.report");
    const sourcesArtifact = artifacts.filter(({ kind }) => kind === "research.sources");
    if (artifacts.length !== 2 || reportArtifact.length !== 1 || sourcesArtifact.length !== 1) {
      throw new Error("Persisted Research artifact checkpoint is inconsistent");
    }
    const report = this.requireExactResearchArtifact(
      reportArtifact[0]!.id,
      input.report.sha256,
      "research.report",
      input.executionInvocationId,
      run.workItemId,
      run.id,
      true,
    );
    const sources = this.requireExactResearchArtifact(
      sourcesArtifact[0]!.id,
      input.sources.sha256,
      "research.sources",
      input.executionInvocationId,
      run.workItemId,
      run.id,
      true,
    );
    const reportMetadata = researchArtifactMetadataSchema.parse(report.metadata);
    const sourcesMetadata = researchArtifactMetadataSchema.parse(sources.metadata);
    if (
      report.path !== input.report.path
      || reportMetadata.bytes !== input.report.bytes
      || sources.path !== input.sources.path
      || sourcesMetadata.bytes !== input.sources.bytes
    ) {
      throw new Error("Persisted Research artifact checkpoint does not match");
    }
    const reviews = this.listReviews(run.workItemId).filter((review) => (
      review.runId === run.id && review.action === "agent.output"
    ));
    if (run.yolo) {
      if (reviews.length !== 0) throw new Error("Persisted Research checkpoint has an unexpected review");
    } else {
      if (reviews.length !== 1) throw new Error("Persisted Research review checkpoint is inconsistent");
      const expectedPayload = {
        execution_invocation_id: input.executionInvocationId,
        report_artifact_id: report.id,
        report_artifact_sha256: input.report.sha256,
        sources_artifact_id: sources.id,
        sources_artifact_sha256: input.sources.sha256,
      };
      if (
        JSON.stringify(reviews[0]!.payload) !== JSON.stringify(expectedPayload)
        || reviews[0]!.payloadHash !== this.hashPayload(JSON.stringify(expectedPayload))
      ) {
        throw new Error("Persisted Research review checkpoint does not match");
      }
    }
    return this.requireWorkItem(run.workItemId);
  }

  private requireExactResearchArtifact(
    artifactId: string,
    expectedHash: string,
    kind: "research.report" | "research.sources",
    invocationId: string,
    workItemId: string,
    runId: string,
    verifyPhysical = false,
  ): ArtifactRecord {
    const artifact = this.getArtifact(artifactId);
    if (!artifact) throw new Error(`Research artifact not found: ${artifactId}`);
    if (artifact.workItemId !== workItemId || artifact.runId !== runId || artifact.kind !== kind) {
      throw new Error("Research artifact does not belong to this review");
    }
    const metadata = researchArtifactMetadataSchema.safeParse(artifact.metadata);
    if (
      !metadata.success
      || metadata.data.sha256 !== expectedHash
      || metadata.data.execution_invocation_id !== invocationId
    ) {
      throw new Error("Research artifact hash or invocation binding does not match");
    }
    if (verifyPhysical) {
      readVerifiedResearchFile(artifact.path, metadata.data.bytes, metadata.data.sha256);
    }
    return artifact;
  }

  private planRevisionLimit(run: RunRecord): number {
    if (run.policySnapshot === undefined) throw new Error("Run has no frozen planning policy");
    const snapshot = frozenPlanLimitSchema.safeParse(JSON.parse(run.policySnapshot));
    if (!snapshot.success) throw new Error("Run has no frozen plan revision limit");
    return snapshot.data.policy.limits.planRevisions;
  }

  private settleAgentInvocation(
    invocation: AgentInvocationRecord,
    result: FinishAgentInvocationInput,
    endedAt: string,
  ): AgentInvocationRecord {
    let status = agentInvocationResultStatusSchema.parse(result.status);
    let errorSummary = result.errorSummary === undefined
      ? undefined
      : String(this.redact(result.errorSummary));
    let checkpoint: AgentResult | undefined;
    if (result.result !== undefined) {
      const originalCheckpoint = parseAgentInvocationResult(result.result);
      if (originalCheckpoint.status !== status) {
        throw new Error("Agent invocation result status mismatch");
      }
      try {
        const run = this.requireRun(invocation.runId);
        const pack = run.workflowId === "coding"
          ? workflowPackForDefinition(run.workflowId, run.workflowVersion)
          : undefined;
        if (pack !== undefined && originalCheckpoint.status === "completed") {
          const output = JSON.stringify(this.redact(JSON.parse(originalCheckpoint.output)));
          checkpoint = parseAgentInvocationResult({
            ...(this.redact({ ...originalCheckpoint, output: "" }) as Record<string, unknown>),
            output,
          });
        } else {
          checkpoint = parseAgentInvocationResult(this.redact(originalCheckpoint));
        }
      } catch {
        status = "failed";
        errorSummary = "Agent result was invalid after redaction";
        checkpoint = parseAgentInvocationResult({
          status: "failed",
          output: "",
          error: errorSummary,
          transient: false,
        });
      }
    }
    if (checkpoint !== undefined && checkpoint.status !== status) {
      throw new Error("Agent invocation result status mismatch");
    }
    const updated = this.database.prepare(`
      UPDATE agent_invocations
      SET status = 'finished', ended_at = ?, result_status = ?, error_summary = ?, result_json = ?
      WHERE id = ? AND status = 'running'
    `).run(
      endedAt,
      status,
      errorSummary ?? null,
      checkpoint === undefined ? null : JSON.stringify(checkpoint),
      invocation.id,
    );
    if (updated.changes !== 1) throw new Error("Agent invocation is already settled");
    return mapAgentInvocation(
      this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(invocation.id)!,
    );
  }

  private requireWorkItem(id: string): WorkItem {
    const item = this.getWorkItem(id);
    if (!item) throw new Error(`Work item not found: ${id}`);
    return item;
  }

  private requireRun(id: string): RunRecord {
    const row = this.database.prepare("SELECT * FROM runs WHERE id = ?").get(id);
    if (!row) throw new Error(`Run not found: ${id}`);
    return mapRun(row);
  }

  private requireDeliberationRun(workItemId: string, runId: string): RunRecord {
    this.controlValue(workItemId, "work item id");
    this.controlValue(runId, "run id");
    this.requireWorkItem(workItemId);
    const run = this.requireRun(runId);
    if (run.workItemId !== workItemId) throw new Error("Run does not belong to work item");
    return run;
  }

  private validateDeliberationInput(
    run: RunRecord,
    workItemId: string,
    round: number,
    input: { invocationId: string; artifactId: string; plannerOrdinal?: number },
  ): void {
    if (workItemId !== run.workItemId) throw new Error("Deliberation work item does not match run");
    if (!Number.isSafeInteger(round) || round < 1) throw new Error("Deliberation round must be positive");
    if (
      input.plannerOrdinal !== undefined
      && (!Number.isSafeInteger(input.plannerOrdinal) || input.plannerOrdinal < 1)
    ) {
      throw new Error("Planner ordinal must be positive");
    }
    this.controlValue(workItemId, "work item id");
    this.controlValue(input.invocationId, "invocation id");
    this.controlValue(input.artifactId, "artifact id");
  }

  private requireRunInvocation(run: RunRecord, invocationId: string): AgentInvocationRecord {
    const row = this.database.prepare("SELECT * FROM agent_invocations WHERE id = ?").get(invocationId);
    if (!row) throw new Error(`Agent invocation not found: ${invocationId}`);
    const invocation = mapAgentInvocation(row);
    if (invocation.workItemId !== run.workItemId || invocation.runId !== run.id) {
      throw new Error("Agent invocation does not belong to this run");
    }
    return invocation;
  }

  private requireRunArtifact(
    run: RunRecord,
    artifactId: string,
    kind: "agent.plan_candidate" | "agent.plan",
    label: "Candidate" | "Synthesis",
  ): ArtifactRecord {
    const artifact = this.getArtifact(artifactId);
    if (!artifact) throw new Error(`${label} artifact not found: ${artifactId}`);
    if (artifact.workItemId !== run.workItemId || artifact.runId !== run.id) {
      throw new Error(`${label} artifact does not belong to this run`);
    }
    if (artifact.kind !== kind) throw new Error(`${label} artifact has invalid kind`);
    return artifact;
  }

  private requireDeliberationSynthesis(
    workItemId: string,
    runId: string,
    round: number,
  ): DeliberationSynthesisRecord {
    const synthesis = this.getDeliberationSynthesis(workItemId, runId, round);
    if (!synthesis) throw new Error("Deliberation synthesis was not persisted");
    return synthesis;
  }

  private requireHumanGate(id: string): HumanGateRecord {
    const row = this.database.prepare("SELECT * FROM human_gates WHERE id = ?").get(id);
    if (!row) throw new Error(`Input gate not found: ${id}`);
    return mapHumanGate(row);
  }

  private requirePendingInputGate(
    id: string,
    expectedRequestHash: string,
  ): HumanGateRecord {
    const row = this.database.prepare("SELECT * FROM human_gates WHERE id = ?").get(id);
    if (!row) throw new Error(`Input gate not found: ${id}`);
    const gate = mapHumanGate(row);
    if (gate.status !== "pending") throw new Error("Input gate is no longer pending");
    const actualRequestHash = this.hashPayload(value(row, "request_json"));
    if (
      expectedRequestHash !== gate.requestHash
      || actualRequestHash !== gate.requestHash
    ) {
      throw new Error("Input gate request hash mismatch");
    }
    return gate;
  }

  private requireActiveRunAttempt(
    runId: string,
    attemptToken: string,
    timestamp: string,
  ): RunRecord {
    const row = this.database
      .prepare(`
        SELECT * FROM runs
        WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
          AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
      `)
      .get(runId, attemptToken, timestamp);
    if (!row) throw new RunAttemptNotActiveError();
    return mapRun(row);
  }

  private requireActiveRecoveryRun(
    runId: string,
    recoveryToken: string,
    timestamp: string,
  ): RunRecord {
    const row = this.database
      .prepare(`
        SELECT * FROM runs
        WHERE id = ? AND attempt_token = ? AND status IN ('claimed', 'running', 'cancelling')
          AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?
      `)
      .get(runId, recoveryToken, timestamp);
    if (!row) throw new RunAttemptNotActiveError();
    return mapRun(row);
  }

  private validateProcessRecoveryIdentity(
    run: RunRecord,
    outcome: ProcessRecoveryOutcome,
    expectedIdentity?: PersistedProcessIdentity,
  ): void {
    const processIdentityAbsent = run.processId === undefined
      && run.processGroupId === undefined
      && run.processStartedAt === undefined
      && run.processOwnershipToken === undefined;
    const processIdentityComplete = run.processId !== undefined
      && run.processGroupId !== undefined
      && run.processStartedAt !== undefined
      && run.processOwnershipToken !== undefined;
    const processIdentityMatches = expectedIdentity !== undefined
      && run.processId === expectedIdentity.pid
      && run.processGroupId === expectedIdentity.processGroupId
      && run.processStartedAt === expectedIdentity.startedAt
      && run.processOwnershipToken === expectedIdentity.ownershipToken;
    if (
      (outcome === "not_running" && !processIdentityAbsent && !processIdentityMatches)
      || (outcome === "terminated" && (!processIdentityComplete || !processIdentityMatches))
    ) {
      throw new RunAttemptNotActiveError();
    }
  }

  private requireReview(id: string): ReviewRecord {
    const review = this.getReview(id);
    if (!review) throw new Error(`Review not found: ${id}`);
    return review;
  }

  private createExecutionBinding(
    input: Pick<ExecutionBinding, "workItemId" | "runId" | "stageKey" | "requestHash" | "payloadHash">,
    knownRun?: RunRecord,
  ): { binding: ExecutionBinding; bindingJson: string; bindingHash: string } {
    const run = knownRun ?? (input.runId === null ? undefined : this.requireRun(input.runId));
    const invocationRow = input.runId === null
      ? undefined
      : this.database.prepare(`
          SELECT profile_hash FROM agent_invocations
          WHERE run_id = ?
          ORDER BY CASE WHEN stage_key = ? THEN 0 ELSE 1 END,
            sequence DESC, started_at DESC LIMIT 1
        `).get(input.runId, input.stageKey);
    const binding: ExecutionBinding = executionBindingSchema.parse({
      ...input,
      workflowId: run?.workflowId ?? null,
      workflowVersion: run?.workflowVersion ?? null,
      policySnapshotHash: run?.policySnapshotHash ?? null,
      invocationProfileHash: invocationRow === undefined ? null : value(invocationRow, "profile_hash"),
    });
    const bindingJson = JSON.stringify(binding);
    return { binding, bindingJson, bindingHash: this.hashPayload(bindingJson) };
  }

  private backfillLegacyBindings(): void {
    const tables = this.database.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('human_gates','reviews')
    `).all().map((row) => value(row, "name"));
    if (!tables.includes("reviews")) return;
    const reviewColumns = this.database.prepare("PRAGMA table_info(reviews)").all()
      .map((row) => value(row, "name"));
    if (!reviewColumns.includes("binding_json")) return;
    transaction(this.database, () => {
      const reviews = this.database.prepare("SELECT * FROM reviews WHERE binding_json IS NULL").all();
      for (const row of reviews) {
        const runId = optionalString(row, "run_id") ?? null;
        const action = value(row, "action");
        const { bindingJson, bindingHash } = this.createExecutionBinding({
          workItemId: value(row, "work_item_id"),
          runId,
          stageKey: action === "agent.plan" ? "plan_review" : action === "agent.output" ? "review" : null,
          requestHash: null,
          payloadHash: value(row, "payload_hash"),
        });
        this.database.prepare("UPDATE reviews SET binding_json = ?, binding_hash = ? WHERE id = ?")
          .run(bindingJson, bindingHash, value(row, "id"));
      }
      if (tables.includes("human_gates")) {
        const gateColumns = this.database.prepare("PRAGMA table_info(human_gates)").all()
          .map((row) => value(row, "name"));
        if (gateColumns.includes("binding_json")) {
          const gates = this.database.prepare("SELECT * FROM human_gates WHERE binding_json IS NULL").all();
          for (const row of gates) {
            const { bindingJson, bindingHash } = this.createExecutionBinding({
              workItemId: value(row, "work_item_id"),
              runId: value(row, "run_id"),
              stageKey: optionalString(row, "stage_key") ?? null,
              requestHash: value(row, "request_hash"),
              payloadHash: null,
            });
            this.database.prepare("UPDATE human_gates SET binding_json = ?, binding_hash = ? WHERE id = ?")
              .run(bindingJson, bindingHash, value(row, "id"));
          }
        }
      }
    });
  }

  private assertBinding(
    stored: ExecutionBinding,
    storedHash: string,
    expected: ExecutionBinding,
  ): void {
    const expectedBinding = executionBindingSchema.parse(expected) as ExecutionBinding;
    const expectedJson = JSON.stringify(expectedBinding);
    if (expectedJson !== JSON.stringify(stored) || this.hashPayload(expectedJson) !== storedHash) {
      throw new Error("Execution binding mismatch");
    }
  }

  private assertConsumptionBinding(
    stored: ExecutionBinding,
    storedHash: string,
    expected?: ExecutionBinding,
  ): void {
    if (this.hashPayload(JSON.stringify(stored)) !== storedHash) {
      throw new Error("Execution binding hash mismatch");
    }
    let remote = false;
    if (stored.runId !== null) {
      const run = this.requireRun(stored.runId);
      if (
        run.workItemId !== stored.workItemId
        || (run.workflowId ?? null) !== stored.workflowId
        || (run.workflowVersion ?? null) !== stored.workflowVersion
        || (run.policySnapshotHash ?? null) !== stored.policySnapshotHash
      ) {
        throw new Error("Execution binding no longer matches its run");
      }
      if (stored.invocationProfileHash !== null) {
        const invocation = this.database.prepare(`
          SELECT execution_location FROM agent_invocations
          WHERE run_id = ? AND profile_hash = ?
          ORDER BY sequence DESC, started_at DESC LIMIT 1
        `).get(stored.runId, stored.invocationProfileHash);
        if (!invocation) throw new Error("Execution binding invocation is missing");
      }
      remote = this.database.prepare(`
        SELECT 1 AS present FROM agent_invocations
        WHERE run_id = ? AND execution_location = 'remote' LIMIT 1
      `).get(stored.runId) !== undefined;
    } else if (this.requireWorkItem(stored.workItemId).id !== stored.workItemId) {
      throw new Error("Execution binding work item mismatch");
    }
    if (expected === undefined) {
      if (remote) throw new Error("Remote execution binding is required");
      return;
    }
    this.assertBinding(stored, storedHash, expected);
  }

  private assertGateConsumptionBinding(
    gate: HumanGateRecord,
    expected?: ExecutionBinding,
  ): void {
    const binding = gate.binding!;
    if (
      binding.workItemId !== gate.workItemId
      || binding.runId !== gate.runId
      || binding.stageKey !== (gate.stageKey ?? null)
      || binding.requestHash !== gate.requestHash
      || binding.payloadHash !== null
    ) {
      throw new Error("Input gate execution binding mismatch");
    }
    this.assertConsumptionBinding(binding, gate.bindingHash!, expected);
  }

  private assertReviewConsumptionBinding(
    review: ReviewRecord,
    expected?: ExecutionBinding,
  ): void {
    const binding = review.binding!;
    const stageKey = review.action === "agent.plan"
      ? "plan_review"
      : review.action === "agent.output"
        ? "review"
        : null;
    if (
      binding.workItemId !== review.workItemId
      || binding.runId !== (review.runId ?? null)
      || binding.stageKey !== stageKey
      || binding.requestHash !== null
      || binding.payloadHash !== review.payloadHash
    ) {
      throw new Error("Review execution binding mismatch");
    }
    this.assertConsumptionBinding(binding, review.bindingHash!, expected);
  }

  private recordLocalRemoteCancellation(job: RemoteJobRecord, timestamp: string): RemoteJobRecord {
    const observation = parseRemoteExecutionObservation({
      remoteJobId: `local-cancel:${job.id}`,
      cursor: 0,
      status: "cancelled",
      result: { status: "cancelled", output: "" },
    });
    const observationJson = JSON.stringify(observation);
    const resultJson = JSON.stringify(observation.result);
    this.database.prepare(`
      INSERT INTO remote_job_observations (
        remote_job_id, observation_cursor, provider_job_id, status,
        observation_json, observation_hash, observed_at
      ) VALUES (?, 0, ?, 'cancelled', ?, ?, ?)
    `).run(
      job.id,
      observation.remoteJobId,
      observationJson,
      this.hashPayload(observationJson),
      timestamp,
    );
    const updated = this.database.prepare(`
      UPDATE remote_jobs
      SET provider_job_id = ?, status = 'cancelled', observation_cursor = 0,
          result_json = ?, result_hash = ?, failure_reason = NULL,
          next_attempt_at = ?, lease_expires_at = NULL, terminal_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending_dispatch' AND terminal_at IS NULL
        AND cancellation_requested_at IS NOT NULL AND dispatched_at IS NULL
        AND observation_cursor IS NULL
    `).run(
      observation.remoteJobId,
      resultJson,
      this.hashPayload(resultJson),
      timestamp,
      timestamp,
      timestamp,
      job.id,
    );
    if (updated.changes !== 1) throw new Error("Local remote cancellation lost an update race");
    this.insertNotification({
      kind: "job_cancelled",
      workItemId: job.workItemId,
      runId: job.runId,
      remoteJobId: job.id,
      dedupeKey: `job_cancelled:${job.id}`,
      payload: { remote_job_id: job.id, status: "cancelled", result: observation.result },
    }, timestamp);
    return this.requireRemoteJob(job.id);
  }

  private requireRemoteJob(id: string): RemoteJobRecord {
    const row = this.database.prepare("SELECT * FROM remote_jobs WHERE id = ?").get(id);
    if (!row) throw new Error(`Remote job not found: ${id}`);
    const job = mapRemoteJob(row);
    if (job.terminalAt !== undefined && job.result !== undefined) {
      const observationRow = this.database.prepare(`
        SELECT * FROM remote_job_observations
        WHERE remote_job_id = ? AND observation_cursor = ?
      `).get(job.id, job.observationCursor ?? -1);
      if (!observationRow) throw new Error("Remote terminal observation is missing");
      const observationJson = value(observationRow, "observation_json");
      if (this.hashPayload(observationJson) !== value(observationRow, "observation_hash")) {
        throw new Error("Remote terminal observation hash mismatch");
      }
      const observation = parseRemoteExecutionObservation(JSON.parse(observationJson));
      if (
        observation.remoteJobId !== job.providerJobId
        || observation.cursor !== job.observationCursor
        || observation.status !== job.status
        || JSON.stringify(observation.result) !== JSON.stringify(job.result)
      ) {
        throw new Error("Remote terminal observation result mismatch");
      }
    }
    return job;
  }

  private requireNotification(id: string): NotificationRecord {
    const row = this.database.prepare("SELECT * FROM notification_outbox WHERE id = ?").get(id);
    if (!row) throw new Error(`Notification not found: ${id}`);
    return mapNotification(row);
  }

  private settleAttentionNotification(dedupeKey: string, settledAt: string): void {
    this.database.prepare(`
      UPDATE notification_outbox
      SET status = 'settled', lease_expires_at = NULL, claim_token = NULL,
          settled_at = COALESCE(settled_at, ?), updated_at = ?
      WHERE dedupe_key = ? AND status != 'settled'
    `).run(settledAt, settledAt, dedupeKey);
  }

  private insertNotification(input: EnqueueNotificationInput, createdAt: string): NotificationRecord {
    this.requireWorkItem(input.workItemId);
    if (input.runId !== undefined && this.requireRun(input.runId).workItemId !== input.workItemId) {
      throw new Error("Notification run does not belong to work item");
    }
    if (input.remoteJobId !== undefined) {
      const remoteJob = this.requireRemoteJob(input.remoteJobId);
      if (remoteJob.workItemId !== input.workItemId || remoteJob.runId !== input.runId) {
        throw new Error("Notification remote job binding mismatch");
      }
    }
    const dedupeKey = this.controlValue(input.dedupeKey, "notification dedupe key");
    const payload = z.json().parse(this.redact(input.payload));
    const payloadJson = JSON.stringify(payload);
    const payloadHash = this.hashPayload(payloadJson);
    const existing = this.database
      .prepare("SELECT * FROM notification_outbox WHERE dedupe_key = ?")
      .get(dedupeKey);
    if (existing) {
      const notification = mapNotification(existing);
      if (
        notification.kind !== input.kind
        || notification.workItemId !== input.workItemId
        || notification.runId !== input.runId
        || notification.remoteJobId !== input.remoteJobId
        || notification.payloadHash !== payloadHash
      ) {
        throw new Error("Notification dedupe collision");
      }
      return notification;
    }
    const id = randomUUID();
    this.database.prepare(`
      INSERT INTO notification_outbox (
        id, work_item_id, run_id, remote_job_id, kind, dedupe_key,
        payload_json, payload_hash, status, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      id,
      input.workItemId,
      input.runId ?? null,
      input.remoteJobId ?? null,
      input.kind,
      dedupeKey,
      payloadJson,
      payloadHash,
      createdAt,
      createdAt,
      createdAt,
    );
    return this.requireNotification(id);
  }

  private insertArtifact(
    workItemId: string,
    runId: string,
    input: CreateArtifactInput,
    createdAt: string,
  ): ArtifactRecord {
    const id = randomUUID();
    const kind = String(this.redact(input.kind));
    const path = String(this.redact(input.path));
    const metadata = input.metadata === undefined
      ? undefined
      : z.json().parse(this.redact(input.metadata));
    this.database
      .prepare(`
        INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        workItemId,
        runId,
        kind,
        path,
        metadata === undefined ? null : JSON.stringify(metadata),
        createdAt,
      );
    this.appendEvent(
      workItemId,
      runId,
      "artifact.created",
      { artifact_id: id, kind, path },
      createdAt,
    );
    return mapArtifact(this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id)!);
  }

  private hasPendingReview(workItemId: string): boolean {
    return this.database
      .prepare("SELECT 1 AS present FROM reviews WHERE work_item_id = ? AND status = 'pending' LIMIT 1")
      .get(workItemId) !== undefined;
  }

  private hasPendingInputGate(workItemId: string): boolean {
    return this.database
      .prepare("SELECT 1 AS present FROM human_gates WHERE work_item_id = ? AND status = 'pending' LIMIT 1")
      .get(workItemId) !== undefined;
  }

  private redact(value: unknown): unknown {
    return redactForPersistence(value, this.sensitiveValues);
  }

  private controlValue(value: string, label: string): string {
    if (this.redact(value) !== value) throw new Error(`${label} contains sensitive data`);
    return value;
  }

  private hashPayload(payloadJson: string): string {
    return `sha256:${createHash("sha256").update(payloadJson).digest("hex")}`;
  }

  private appendEvent(
    workItemId: string,
    runId: string | undefined,
    type: string,
    data: unknown,
    createdAt: string,
  ): EventRecord {
    const payload = z.json().parse(this.redact(data));
    const result = this.database
      .prepare(`
        INSERT INTO events (work_item_id, run_id, type, data_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(workItemId, runId ?? null, type, JSON.stringify(payload), createdAt);
    return {
      id: Number(result.lastInsertRowid),
      workItemId,
      runId,
      type,
      data: payload,
      createdAt,
    };
  }
}
