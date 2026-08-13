import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { z } from "zod";

import {
  WORKFLOW_PACK_RESULT_LIMIT_BYTES,
  type WorkflowPack,
  workflowPackResultSchema,
} from "./pack.js";

const RESULT_FILENAME = "workflow-pack-result.json";

export interface WorkflowPackResultCheckpoint {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly runId: string;
  readonly invocationId: string;
}

export interface WorkflowPackResultArtifact {
  readonly workflow: WorkflowPack["workflowId"];
  readonly version: WorkflowPack["definitionVersion"];
  readonly pack_contract_sha256: string;
  readonly result_contract_version: string;
  readonly result_contract_sha256: string;
  readonly run_id: string;
  readonly invocation_id: string;
  readonly output_sha256: string;
  readonly output: unknown;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

function existingCheckpoint(
  path: string,
  pack: WorkflowPack,
  output: string,
  runId: string,
  invocationId: string,
): WorkflowPackResultCheckpoint | undefined {
  if (!existsSync(path)) return undefined;
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isFile() || (status.mode & 0o777) !== 0o400) {
    throw new Error("Workflow pack result checkpoint is not a read-only physical file");
  }
  const content = readFileSync(path, "utf8");
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(content);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    parsed = value as Record<string, unknown>;
  } catch {
    throw new Error("Workflow pack result checkpoint is invalid");
  }
  if (
    parsed.workflow !== pack.workflowId
    || parsed.version !== pack.definitionVersion
    || parsed.pack_contract_sha256 !== pack.contractHash
    || parsed.result_contract_version !== pack.resultContractVersion
    || parsed.result_contract_sha256 !== pack.resultContractFingerprint
    || parsed.run_id !== runId
    || parsed.invocation_id !== invocationId
    || parsed.output_sha256 !== sha256(output)
    || JSON.stringify(parsed.output) !== JSON.stringify(JSON.parse(output))
  ) {
    throw new Error("Workflow pack result checkpoint does not match the execution result");
  }
  return freeze({ path, bytes: Buffer.byteLength(content, "utf8"), sha256: sha256(content), runId, invocationId });
}

export function parseWorkflowPackResult(
  pack: WorkflowPack,
  output: string,
): unknown {
  try {
    if (Buffer.byteLength(output, "utf8") > WORKFLOW_PACK_RESULT_LIMIT_BYTES) {
      throw new Error(`result exceeds ${WORKFLOW_PACK_RESULT_LIMIT_BYTES} bytes`);
    }
    return freeze(workflowPackResultSchema(pack).parse(JSON.parse(output)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Workflow pack result protocol error: ${message}`);
  }
}

export function parseWorkflowPackResultArtifact(
  pack: WorkflowPack,
  value: unknown,
): WorkflowPackResultArtifact {
  return freeze(z.strictObject({
    workflow: z.literal(pack.workflowId),
    version: z.literal(pack.definitionVersion),
    pack_contract_sha256: z.literal(pack.contractHash),
    result_contract_version: z.literal(pack.resultContractVersion),
    result_contract_sha256: z.literal(pack.resultContractFingerprint),
    run_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    invocation_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    output_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    output: workflowPackResultSchema(pack),
  }).parse(value));
}

export function writeWorkflowPackResult(
  pack: WorkflowPack,
  output: string,
  runDirectory: string,
  runId: string,
  invocationId: string,
): WorkflowPackResultCheckpoint {
  parseWorkflowPackResult(pack, output);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(invocationId)) {
    throw new Error("Workflow pack invocation ID is not safe for result staging");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error("Workflow pack run ID is not safe for result staging");
  }
  const content = `${JSON.stringify({
    workflow: pack.workflowId,
    version: pack.definitionVersion,
    pack_contract_sha256: pack.contractHash,
    result_contract_version: pack.resultContractVersion,
    result_contract_sha256: pack.resultContractFingerprint,
    run_id: runId,
    invocation_id: invocationId,
    output_sha256: sha256(output),
    output: JSON.parse(output),
  }, null, 2)}\n`;
  const root = resolve(runDirectory);
  const path = join(root, RESULT_FILENAME);
  const existing = existingCheckpoint(path, pack, output, runId, invocationId);
  if (existing !== undefined) return existing;
  const temporary = join(root, `.workflow-pack-result-stage-${invocationId}-${randomUUID()}`);
  const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
    if (!fstatSync(descriptor).isFile()) throw new Error("Workflow pack result staging path is invalid");
  } finally {
    fsyncSync(descriptor);
    closeSync(descriptor);
  }
  try {
    chmodSync(temporary, 0o400);
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
  return freeze({ path, bytes: Buffer.byteLength(content, "utf8"), sha256: sha256(content), runId, invocationId });
}
