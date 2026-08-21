import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { z } from "zod";

import { articlePayloadSchema } from "../article/context-pack.js";
import type { WorkItem } from "../core/schema.js";
import { WORKFLOW_PACK_CONTEXT_LIMIT_BYTES, workflowPack } from "./pack.js";

const MANIFEST_FILENAME = "workflow-pack-context.json";
const REDACTED = "[REDACTED]";
const manifestSchema = z.strictObject({
  manifest_version: z.literal(1),
  work_item_id: z.string().min(1),
  source_event_id: z.string().min(1),
  workflow: z.enum(["coding", "slack_task", "meeting_followup", "presentation", "strategy"]),
  pack_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  result_contract_version: z.string().min(1),
  result_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  stored_limit_bytes: z.literal(WORKFLOW_PACK_CONTEXT_LIMIT_BYTES),
  total_bytes: z.number().int().nonnegative().max(WORKFLOW_PACK_CONTEXT_LIMIT_BYTES),
  prompt: z.string(),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sources: z.array(z.strictObject({
    source: z.enum([
      "repository_id", "base_ref", "repository", "relevant_specs", "work_item", "slack_thread", "channel_policy",
      "meeting_transcript", "attendees", "linked_material", "source_material", "brand_guidance",
      "objectives", "constraints", "evidence",
    ]),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })),
});

const codingPayloadSchema = z.strictObject({
  instructions: z.string(),
  repository_id: z.string().trim().min(1),
  base_ref: z.string().trim().min(1),
  repository: z.string().trim().min(1),
  relevant_specs: z.array(z.string().trim().min(1)).max(100),
});

const slackTaskPayloadSchema = z.strictObject({
  instructions: z.string(),
  work_item: z.string().trim().min(1),
  slack_thread: z.array(z.strictObject({
    ts: z.string().trim().min(1),
    author: z.string().trim().min(1),
    text: z.string().trim().min(1),
  })).min(1).max(100),
  channel_policy: z.strictObject({
    channel: z.string().trim().min(1),
    guidance: z.string().trim().min(1),
  }),
});

const meetingFollowupPayloadSchema = z.strictObject({
  instructions: z.string(),
  work_item: z.string().trim().min(1),
  meeting_transcript: z.array(z.strictObject({
    timestamp: z.string().trim().min(1),
    speaker: z.strictObject({
      name: z.string().trim().min(1),
      email: z.string().trim().min(1),
    }),
    text: z.string().trim().min(1),
  })).min(1).max(1_000),
  attendees: z.array(z.strictObject({
    name: z.string().trim().min(1),
    email: z.string().trim().min(1),
  })).min(1).max(1_000),
  linked_material: z.array(z.string().trim().min(1)).max(100),
});

const presentationPayloadSchema = z.strictObject({
  instructions: z.string(),
  work_item: z.string().trim().min(1),
  source_material: z.array(z.string().trim().min(1)).min(1).max(100),
  brand_guidance: z.string().trim().min(1),
});

const strategyPayloadSchema = z.strictObject({
  instructions: z.string(),
  work_item: z.string().trim().min(1),
  objectives: z.array(z.string().trim().min(1)).min(1).max(100),
  constraints: z.array(z.string().trim().min(1)).max(100),
  evidence: z.array(z.string().trim().min(1)).min(1).max(100),
});

const workflowPackPayloadSchema = z.union([
  codingPayloadSchema,
  slackTaskPayloadSchema,
  meetingFollowupPayloadSchema,
  presentationPayloadSchema,
  strategyPayloadSchema,
]);
type WorkflowPackPayload = z.infer<typeof workflowPackPayloadSchema>;

const legacyCodingPayloadSchema = z.strictObject({ instructions: z.string() });
const legacyCodingPromptPayloadSchema = z.strictObject({ prompt: z.string() });
const legacyCodingTextPayloadSchema = z.strictObject({ text: z.string() });
const legacySlackTaskPayloadSchema = z.strictObject({
  channel: z.string().trim().min(1),
  text: z.string(),
});
const legacySlackIntakePayloadSchema = z.strictObject({
  channel_id: z.string().trim().min(1),
  message_ts: z.string().trim().min(1),
  sender_user_id: z.string().trim().min(1),
  text: z.string(),
});
const legacyMeetingIntakePayloadSchema = z.strictObject({
  calendar_event_id: z.string().trim().min(1),
  notes_document_id: z.string().trim().min(1),
  notes_document_url: z.string().max(2_048).pipe(z.url()),
  ended_at: z.iso.datetime(),
});

export type WorkflowPackPayloadClassification = "pack" | "legacy" | "invalid";

export function classifyWorkflowPackPayload(
  workflowId: string,
  payload: unknown,
): WorkflowPackPayloadClassification {
  const packPayload = workflowId === "article"
    ? articlePayloadSchema.safeParse(payload).success
    : workflowId === "coding"
      ? codingPayloadSchema.safeParse(payload).success
      : workflowId === "slack_task"
        ? slackTaskPayloadSchema.safeParse(payload).success
        : workflowId === "meeting_followup"
          ? meetingFollowupPayloadSchema.safeParse(payload).success
          : workflowId === "presentation"
            ? presentationPayloadSchema.safeParse(payload).success
            : workflowId === "strategy"
              ? strategyPayloadSchema.safeParse(payload).success
              : false;
  if (packPayload) return "pack";
  if (
    workflowId === "coding"
    && (
      legacyCodingPayloadSchema.safeParse(payload).success
      || legacyCodingPromptPayloadSchema.safeParse(payload).success
      || legacyCodingTextPayloadSchema.safeParse(payload).success
    )
  ) return "legacy";
  if (
    workflowId === "slack_task"
    && (
      legacySlackTaskPayloadSchema.safeParse(payload).success
      || legacySlackIntakePayloadSchema.safeParse(payload).success
    )
  ) return "legacy";
  if (
    workflowId === "meeting_followup"
    && legacyMeetingIntakePayloadSchema.safeParse(payload).success
  ) return "legacy";
  return "invalid";
}

export function supportsWorkflowPackPayload(workflowId: string, payload: unknown): boolean {
  return classifyWorkflowPackPayload(workflowId, payload) === "pack";
}

export interface WorkflowPackSourceDescriptor {
  readonly source: "repository_id" | "base_ref" | "repository" | "relevant_specs" | "work_item" | "slack_thread" | "channel_policy" | "meeting_transcript" | "attendees" | "linked_material" | "source_material" | "brand_guidance" | "objectives" | "constraints" | "evidence";
  readonly bytes: number;
  readonly sha256: string;
}

export interface WorkflowPackContext {
  readonly prompt: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly selectedSources: readonly WorkflowPackSourceDescriptor[];
  readonly totalBytes: number;
}

interface ContextRepository {
  sanitizeForPersistence(value: unknown): unknown;
  assertRunAttemptActive(runId: string, attemptToken: string): { workItemId: string };
}

interface ContextArtifactRepository {
  listArtifacts(workItemId: string): readonly {
    path: string;
    metadata?: unknown;
  }[];
}

export class WorkflowPackContextBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowPackContextBlockedError";
  }
}

function blocked(message: string): WorkflowPackContextBlockedError {
  return new WorkflowPackContextBlockedError(message);
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function canonicalManifest(manifest: z.infer<typeof manifestSchema>): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) frozen(nested);
    Object.freeze(value);
  }
  return value;
}

function parsePayload(item: WorkItem): WorkflowPackPayload {
  if (item.workflow === "coding") {
    const parsed = codingPayloadSchema.safeParse(item.payload);
    if (!parsed.success) throw blocked("Coding workflow pack payload is invalid");
    return parsed.data;
  }
  if (item.workflow === "slack_task") {
    const parsed = slackTaskPayloadSchema.safeParse(item.payload);
    if (!parsed.success) throw blocked("Slack workflow pack payload is invalid");
    return parsed.data;
  }
  if (item.workflow === "meeting_followup") {
    const parsed = meetingFollowupPayloadSchema.safeParse(item.payload);
    if (!parsed.success) throw blocked("Meeting follow-up workflow pack payload is invalid");
    return parsed.data;
  }
  if (item.workflow === "presentation") {
    const parsed = presentationPayloadSchema.safeParse(item.payload);
    if (!parsed.success) throw blocked("Presentation workflow pack payload is invalid");
    return parsed.data;
  }
  if (item.workflow === "strategy") {
    const parsed = strategyPayloadSchema.safeParse(item.payload);
    if (!parsed.success) throw blocked("Strategy workflow pack payload is invalid");
    return parsed.data;
  }
  throw blocked("Workflow pack context requires a declarative pack work item");
}

function redactMeetingSensitiveMetadata(
  payload: z.infer<typeof meetingFollowupPayloadSchema>,
): z.infer<typeof meetingFollowupPayloadSchema> {
  return {
    ...payload,
    meeting_transcript: payload.meeting_transcript.map((entry) => ({
      ...entry,
      speaker: { ...entry.speaker, email: REDACTED },
    })),
    attendees: payload.attendees.map((attendee) => ({ ...attendee, email: REDACTED })),
  };
}

function physicalFile(path: string, label: string, maximum: number): Buffer {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink() || !pathStatus.isFile() || (pathStatus.mode & 0o777) !== 0o400) {
      throw blocked(`${label} is not a read-only physical file`);
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || status.dev !== pathStatus.dev || status.ino !== pathStatus.ino || status.size > maximum) {
      throw blocked(`${label} is invalid`);
    }
    return readFileSync(descriptor);
  } catch (error) {
    if (error instanceof WorkflowPackContextBlockedError) throw error;
    throw blocked(`${label} is missing or unavailable`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function immutableWrite(runDirectory: string, content: Buffer, attemptToken: string, assertActive: () => void): string {
  const root = resolve(runDirectory);
  const status = lstatSync(root);
  if (status.isSymbolicLink() || !status.isDirectory()) throw blocked("Run directory must be physical");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(attemptToken)) {
    throw blocked("Workflow pack attempt token is not safe for snapshot staging");
  }
  const path = join(root, MANIFEST_FILENAME);
  const temporary = join(root, `.workflow-pack-context-stage-${attemptToken}-${randomUUID()}`);
  let descriptor: number | undefined;
  try {
    assertActive();
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(descriptor, content);
    fchmodSync(descriptor, 0o400);
    fsyncSync(descriptor);
    const sealed = fstatSync(descriptor);
    if (!sealed.isFile() || sealed.size !== content.byteLength || (sealed.mode & 0o777) !== 0o400) {
      throw blocked("Workflow pack snapshot immutable verification failed");
    }
  } catch (error) {
    if (error instanceof WorkflowPackContextBlockedError) throw error;
    throw blocked("Workflow pack snapshot write failed");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  try {
    assertActive();
    renameSync(temporary, path);
    const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return path;
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    if (error instanceof WorkflowPackContextBlockedError) throw error;
    throw blocked("Workflow pack snapshot publication failed");
  }
}

function codingPromptFor(payload: z.infer<typeof codingPayloadSchema>): string {
  return [
    "# Coding workflow context",
    "Use only the approved repository boundary and relevant specifications below.",
    "Do not access or mutate external services, provider tools, or repositories outside this boundary.",
    "## Approved repository boundary",
    payload.repository,
    "## Immutable execution coordinates",
    `Repository ID: ${payload.repository_id}`,
    `Base ref: ${payload.base_ref}`,
    "## Relevant specifications",
    ...payload.relevant_specs.map((specification) => `- ${specification}`),
  ].join("\n");
}

function slackPromptFor(payload: z.infer<typeof slackTaskPayloadSchema>): string {
  return [
    "# Slack drafting workflow context",
    "Produce a reviewable draft or curation candidate only. Do not post, dispatch, authenticate, or mutate any external service.",
    "## Work item",
    payload.work_item,
    "## Slack thread",
    ...payload.slack_thread.map((message) => `[${message.ts}] ${message.author}: ${message.text}`),
    "## Channel policy",
    `Channel: ${payload.channel_policy.channel}`,
    payload.channel_policy.guidance,
  ].join("\n");
}

function meetingFollowupPromptFor(payload: z.infer<typeof meetingFollowupPayloadSchema>): string {
  return [
    "# Meeting follow-up workflow context",
    "Produce a reviewable follow-up only. Do not send, schedule, create, or post anything externally.",
    "## Work item",
    payload.work_item,
    "## Meeting transcript",
    ...payload.meeting_transcript.map((entry) => (
      `[${entry.timestamp}] ${entry.speaker.name} <${entry.speaker.email}>: ${entry.text}`
    )),
    "## Attendees",
    ...payload.attendees.map((attendee) => `- ${attendee.name} <${attendee.email}>`),
    "## Linked material",
    ...payload.linked_material.map((material) => `- ${material}`),
  ].join("\n");
}

function presentationPromptFor(payload: z.infer<typeof presentationPayloadSchema>): string {
  return [
    "# Presentation workflow context",
    "Produce a structured deck specification only. Do not create slides or invoke Figma, Google Slides, PowerPoint, browser, or network capabilities.",
    "## Work item",
    payload.work_item,
    "## Source material",
    ...payload.source_material.map((material) => `- ${material}`),
    "## Brand guidance",
    payload.brand_guidance,
  ].join("\n");
}

function strategyPromptFor(payload: z.infer<typeof strategyPayloadSchema>): string {
  return [
    "# Strategy workflow context",
    "Produce a reviewable recommendation only. Do not take, request, or dispatch any external action.",
    "## Work item",
    payload.work_item,
    "## Objectives",
    ...payload.objectives.map((objective) => `- ${objective}`),
    "## Constraints",
    ...payload.constraints.map((constraint) => `- ${constraint}`),
    "## Evidence",
    ...payload.evidence.map((evidence) => `- ${evidence}`),
  ].join("\n");
}

function promptFor(payload: WorkflowPackPayload): string {
  if ("repository" in payload) return codingPromptFor(payload);
  if ("meeting_transcript" in payload) return meetingFollowupPromptFor(payload);
  if ("source_material" in payload) return presentationPromptFor(payload);
  if ("objectives" in payload) return strategyPromptFor(payload);
  return slackPromptFor(payload);
}

function sourcesFor(payload: WorkflowPackPayload): WorkflowPackSourceDescriptor[] {
  if ("repository" in payload) {
    return [
      { source: "repository_id", bytes: bytes(payload.repository_id), sha256: sha256(payload.repository_id) },
      { source: "base_ref", bytes: bytes(payload.base_ref), sha256: sha256(payload.base_ref) },
      { source: "repository", bytes: bytes(payload.repository), sha256: sha256(payload.repository) },
      { source: "relevant_specs", bytes: bytes(JSON.stringify(payload.relevant_specs)), sha256: sha256(JSON.stringify(payload.relevant_specs)) },
    ];
  }
  if ("meeting_transcript" in payload) {
    return [
      { source: "work_item", bytes: bytes(payload.work_item), sha256: sha256(payload.work_item) },
      { source: "meeting_transcript", bytes: bytes(JSON.stringify(payload.meeting_transcript)), sha256: sha256(JSON.stringify(payload.meeting_transcript)) },
      { source: "attendees", bytes: bytes(JSON.stringify(payload.attendees)), sha256: sha256(JSON.stringify(payload.attendees)) },
      { source: "linked_material", bytes: bytes(JSON.stringify(payload.linked_material)), sha256: sha256(JSON.stringify(payload.linked_material)) },
    ];
  }
  if ("source_material" in payload) {
    return [
      { source: "work_item", bytes: bytes(payload.work_item), sha256: sha256(payload.work_item) },
      { source: "source_material", bytes: bytes(JSON.stringify(payload.source_material)), sha256: sha256(JSON.stringify(payload.source_material)) },
      { source: "brand_guidance", bytes: bytes(payload.brand_guidance), sha256: sha256(payload.brand_guidance) },
    ];
  }
  if ("objectives" in payload) {
    return [
      { source: "work_item", bytes: bytes(payload.work_item), sha256: sha256(payload.work_item) },
      { source: "objectives", bytes: bytes(JSON.stringify(payload.objectives)), sha256: sha256(JSON.stringify(payload.objectives)) },
      { source: "constraints", bytes: bytes(JSON.stringify(payload.constraints)), sha256: sha256(JSON.stringify(payload.constraints)) },
      { source: "evidence", bytes: bytes(JSON.stringify(payload.evidence)), sha256: sha256(JSON.stringify(payload.evidence)) },
    ];
  }
  return [
    { source: "work_item", bytes: bytes(payload.work_item), sha256: sha256(payload.work_item) },
    { source: "slack_thread", bytes: bytes(JSON.stringify(payload.slack_thread)), sha256: sha256(JSON.stringify(payload.slack_thread)) },
    { source: "channel_policy", bytes: bytes(JSON.stringify(payload.channel_policy)), sha256: sha256(JSON.stringify(payload.channel_policy)) },
  ];
}

function hasExpectedSources(
  workflow: "coding" | "slack_task" | "meeting_followup" | "presentation" | "strategy",
  sources: readonly WorkflowPackSourceDescriptor[],
): boolean {
  const expected = workflow === "coding"
    ? ["repository_id", "base_ref", "repository", "relevant_specs"]
    : workflow === "slack_task"
      ? ["work_item", "slack_thread", "channel_policy"]
      : workflow === "meeting_followup"
        ? ["work_item", "meeting_transcript", "attendees", "linked_material"]
        : workflow === "presentation"
          ? ["work_item", "source_material", "brand_guidance"]
          : ["work_item", "objectives", "constraints", "evidence"];
  return sources.length === expected.length
    && sources.every(({ source }, index) => source === expected[index]);
}

function contextFromManifest(
  manifestPath: string,
  content: Buffer,
  manifest: z.infer<typeof manifestSchema>,
): WorkflowPackContext {
  const descriptors = manifest.sources.map((source) => frozen({ ...source }));
  return frozen({
    prompt: manifest.prompt,
    manifestPath,
    manifestSha256: sha256(content),
    selectedSources: frozen(descriptors),
    totalBytes: manifest.total_bytes,
  });
}

export function prepareWorkflowPackContext(
  item: WorkItem,
  runDirectory: string,
  repository: ContextRepository,
  attemptToken: string,
): WorkflowPackContext {
  const pack = workflowPack(item.workflow);
  if (pack === undefined) throw blocked("Workflow has no declarative pack");
  const parsed = parsePayload(item);
  const sanitized = repository.sanitizeForPersistence(
    item.workflow === "meeting_followup"
      ? redactMeetingSensitiveMetadata(parsed as z.infer<typeof meetingFollowupPayloadSchema>)
      : parsed,
  );
  const safe = workflowPackPayloadSchema.safeParse(sanitized);
  if (!safe.success) throw blocked("Redacted workflow pack payload is invalid");
  if (
    (item.workflow === "coding" && !("repository" in safe.data))
    || (item.workflow === "slack_task" && !("slack_thread" in safe.data))
    || (item.workflow === "meeting_followup" && !("meeting_transcript" in safe.data))
    || (item.workflow === "presentation" && !("source_material" in safe.data))
    || (item.workflow === "strategy" && !("objectives" in safe.data))
  ) {
    throw blocked("Redacted workflow pack payload does not match the work item");
  }
  const prompt = promptFor(safe.data);
  const totalBytes = bytes(prompt);
  if (totalBytes > WORKFLOW_PACK_CONTEXT_LIMIT_BYTES) {
    throw blocked(`Workflow pack context exceeds ${WORKFLOW_PACK_CONTEXT_LIMIT_BYTES} bytes`);
  }
  const sources = sourcesFor(safe.data);
  const manifest = manifestSchema.parse({
    manifest_version: 1,
    work_item_id: item.id,
    source_event_id: item.source_event_id,
    workflow: item.workflow,
    pack_contract_sha256: pack.contractHash,
    result_contract_version: pack.resultContractVersion,
    result_contract_sha256: pack.resultContractFingerprint,
    stored_limit_bytes: WORKFLOW_PACK_CONTEXT_LIMIT_BYTES,
    total_bytes: totalBytes,
    prompt,
    prompt_sha256: sha256(prompt),
    sources,
  });
  const content = canonicalManifest(manifest);
  const runId = basename(resolve(runDirectory));
  const manifestPath = immutableWrite(runDirectory, content, attemptToken, () => {
    const run = repository.assertRunAttemptActive(runId, attemptToken);
    if (run.workItemId !== item.id) throw blocked("Workflow pack run directory does not match the work item");
  });
  return contextFromManifest(manifestPath, content, manifest);
}

export function loadWorkflowPackContext(
  item: WorkItem,
  runDirectory: string,
  repository?: ContextArtifactRepository,
): WorkflowPackContext {
  const pack = workflowPack(item.workflow);
  if (pack === undefined) throw blocked("Workflow has no declarative pack");
  const manifestPath = join(resolve(runDirectory), MANIFEST_FILENAME);
  const content = physicalFile(manifestPath, "Workflow pack context manifest", WORKFLOW_PACK_CONTEXT_LIMIT_BYTES * 2);
  let manifest: z.infer<typeof manifestSchema>;
  try {
    manifest = manifestSchema.parse(JSON.parse(content.toString("utf8")));
  } catch {
    throw blocked("Workflow pack context manifest is invalid");
  }
  if (!content.equals(canonicalManifest(manifest))) throw blocked("Workflow pack context manifest is not canonical");
  if (
    manifest.pack_contract_sha256 !== pack.contractHash
    || manifest.result_contract_version !== pack.resultContractVersion
    || manifest.result_contract_sha256 !== pack.resultContractFingerprint
  ) {
    throw blocked("Workflow pack context manifest contract does not match the frozen pack");
  }
  if (manifest.work_item_id !== item.id || manifest.source_event_id !== item.source_event_id || manifest.workflow !== item.workflow) {
    throw blocked("Workflow pack context manifest identity does not match the work item");
  }
  if (!hasExpectedSources(manifest.workflow, manifest.sources)) {
    throw blocked("Workflow pack context manifest sources do not match the frozen pack");
  }
  if (repository !== undefined) {
    const matching = repository.listArtifacts(item.id).filter((artifact) => artifact.path === manifestPath);
    if (matching.length !== 1) throw blocked("Workflow pack context manifest artifact is missing or ambiguous");
    const metadata = matching[0]!.metadata;
    const recordedHash = metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>).sha256
      : undefined;
    if (recordedHash !== sha256(content)) {
      throw blocked("Workflow pack context manifest artifact hash does not match");
    }
  }
  if (bytes(manifest.prompt) !== manifest.total_bytes || sha256(manifest.prompt) !== manifest.prompt_sha256) {
    throw blocked("Workflow pack context prompt does not match the stored manifest");
  }
  return contextFromManifest(manifestPath, content, manifest);
}
