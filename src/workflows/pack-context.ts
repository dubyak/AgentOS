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

import type { WorkItem } from "../core/schema.js";
import { WORKFLOW_PACK_CONTEXT_LIMIT_BYTES, workflowPack } from "./pack.js";

const MANIFEST_FILENAME = "workflow-pack-context.json";
const manifestSchema = z.strictObject({
  manifest_version: z.literal(1),
  work_item_id: z.string().min(1),
  source_event_id: z.string().min(1),
  workflow: z.literal("coding"),
  pack_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  stored_limit_bytes: z.literal(WORKFLOW_PACK_CONTEXT_LIMIT_BYTES),
  total_bytes: z.number().int().nonnegative().max(WORKFLOW_PACK_CONTEXT_LIMIT_BYTES),
  prompt: z.string(),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sources: z.array(z.strictObject({
    source: z.enum(["repository", "relevant_specs"]),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })),
});

const codingPayloadSchema = z.strictObject({
  instructions: z.string(),
  repository: z.string().trim().min(1),
  relevant_specs: z.array(z.string().trim().min(1)).max(100),
});

export interface WorkflowPackSourceDescriptor {
  readonly source: "repository" | "relevant_specs";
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

function parsePayload(item: WorkItem): z.infer<typeof codingPayloadSchema> {
  if (item.workflow !== "coding") throw blocked("Workflow pack context requires a Coding work item");
  const parsed = codingPayloadSchema.safeParse(item.payload);
  if (!parsed.success) throw blocked("Coding workflow pack payload is invalid");
  return parsed.data;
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

function promptFor(payload: z.infer<typeof codingPayloadSchema>): string {
  return [
    "# Coding workflow context",
    "Use only the approved repository boundary and relevant specifications below.",
    "Do not access or mutate external services, provider tools, or repositories outside this boundary.",
    "## Approved repository boundary",
    payload.repository,
    "## Relevant specifications",
    ...payload.relevant_specs.map((specification) => `- ${specification}`),
  ].join("\n");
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
  if (workflowPack(item.workflow) === undefined) throw blocked("Workflow has no declarative pack");
  const parsed = parsePayload(item);
  const sanitized = repository.sanitizeForPersistence(parsed);
  const safe = codingPayloadSchema.safeParse(sanitized);
  if (!safe.success) throw blocked("Redacted Coding workflow pack payload is invalid");
  const prompt = promptFor(safe.data);
  const totalBytes = bytes(prompt);
  if (totalBytes > WORKFLOW_PACK_CONTEXT_LIMIT_BYTES) {
    throw blocked(`Workflow pack context exceeds ${WORKFLOW_PACK_CONTEXT_LIMIT_BYTES} bytes`);
  }
  const sources = [
    { source: "repository" as const, bytes: bytes(safe.data.repository), sha256: sha256(safe.data.repository) },
    { source: "relevant_specs" as const, bytes: bytes(JSON.stringify(safe.data.relevant_specs)), sha256: sha256(JSON.stringify(safe.data.relevant_specs)) },
  ];
  const manifest = manifestSchema.parse({
    manifest_version: 1,
    work_item_id: item.id,
    source_event_id: item.source_event_id,
    workflow: "coding",
    pack_contract_sha256: workflowPack(item.workflow)!.contractHash,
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
  if (manifest.pack_contract_sha256 !== pack.contractHash) {
    throw blocked("Workflow pack context manifest contract does not match the frozen pack");
  }
  if (manifest.work_item_id !== item.id || manifest.source_event_id !== item.source_event_id || manifest.workflow !== item.workflow) {
    throw blocked("Workflow pack context manifest identity does not match the work item");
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
