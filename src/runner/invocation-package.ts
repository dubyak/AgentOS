import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import { z } from "zod";

import type { CreateArtifactInput } from "../db/repository.js";

const SHA256 = /^[0-9a-f]{64}$/;
const MANIFEST_FILENAME = "agentos-context.json";
const MAX_FILE_BYTES = 1_048_576;
const MAX_TOTAL_BYTES = 4_194_304;
const ACCEPTED_EXTENSIONS = new Set([".txt", ".md", ".json"]);

const hashSchema = z.string().regex(SHA256);

export const invocationPackageManifestSchema = z.strictObject({
  manifest_version: z.literal(1),
  invocation_id: z.string().min(1),
  workflow_id: z.string().min(1),
  workflow_version: z.string().min(1),
  prompt: z.string(),
  prompt_sha256: hashSchema,
  pack_contract_sha256: hashSchema.nullable(),
  result_contract_sha256: hashSchema.nullable(),
  preference_hashes: z.array(z.strictObject({
    id: z.string().min(1),
    sha256: hashSchema,
  })),
  skill_hashes: z.array(z.strictObject({
    id: z.string().min(1),
    version: z.string().min(1),
    sha256: hashSchema,
    asset_hashes: z.array(z.strictObject({
      path: z.string().min(1),
      sha256: hashSchema,
    })),
  })),
  approval_constraints: z.array(z.string().min(1)),
});

export type InvocationPackageManifest = Readonly<z.infer<typeof invocationPackageManifestSchema>>;

export interface InvocationPackageSkillInput {
  readonly id: string;
  readonly version: string;
  readonly instructions: string;
  readonly assets?: readonly {
    readonly path: string;
    readonly content: string | Uint8Array;
  }[];
}

export interface InvocationPackagePreferenceInput {
  readonly id: string;
  readonly content: string;
}

export interface PrepareInvocationPackageInput {
  readonly runDirectory: string;
  readonly invocationId: string;
  readonly prompt: string;
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly packContractSha256?: string | null;
  readonly resultContractSha256?: string | null;
  readonly selectedSkills: readonly InvocationPackageSkillInput[];
  readonly selectedPreferences: readonly InvocationPackagePreferenceInput[];
  readonly approvalConstraints?: readonly string[];
}

export interface PreparedInvocationPackage {
  readonly manifest: InvocationPackageManifest;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly storedBytes: number;
  readonly workspacePath: string;
  readonly manifestDevice: number;
  readonly manifestInode: number;
}

export interface CollectInvocationWorkspaceArtifactsInput {
  readonly runDirectory: string;
  readonly invocationId: string;
  readonly workspacePath: string;
  readonly sanitizeForPersistence: (value: unknown) => unknown;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function ensurePhysicalDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isDirectory()) {
    throw new Error(`Invocation package path is not a physical directory: ${path}`);
  }
  chmodSync(path, 0o700);
}

function invocationPaths(runDirectory: string, invocationId: string) {
  const root = resolve(runDirectory);
  const invocationsRoot = resolve(root, "invocations");
  const invocationDirectory = resolve(invocationsRoot, invocationId);
  const workspacePath = resolve(invocationDirectory, "workspace");
  const manifestPath = resolve(workspacePath, MANIFEST_FILENAME);
  if (
    dirname(invocationsRoot) !== root
    || dirname(invocationDirectory) !== invocationsRoot
    || dirname(workspacePath) !== invocationDirectory
    || dirname(manifestPath) !== workspacePath
  ) {
    throw new Error("Invalid invocation package path");
  }
  return { root, invocationsRoot, invocationDirectory, workspacePath, manifestPath };
}

function persistReadOnlyFile(path: string, bytes: Buffer): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const status = lstatSync(path);
    if (status.isSymbolicLink() || !status.isFile() || !readFileSync(path).equals(bytes)) {
      throw new Error(`Recovered immutable artifact does not match: ${path}`);
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  chmodSync(path, 0o400);
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function assetBytes(content: string | Uint8Array): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
}

export function prepareInvocationPackage(input: PrepareInvocationPackageInput): PreparedInvocationPackage {
  const paths = invocationPaths(input.runDirectory, input.invocationId);
  for (const path of [paths.root, paths.invocationsRoot, paths.invocationDirectory, paths.workspacePath]) {
    ensurePhysicalDirectory(path);
  }
  const manifest = invocationPackageManifestSchema.parse({
    manifest_version: 1,
    invocation_id: input.invocationId,
    workflow_id: input.workflowId,
    workflow_version: input.workflowVersion,
    prompt: input.prompt,
    prompt_sha256: sha256(input.prompt),
    pack_contract_sha256: input.packContractSha256 ?? null,
    result_contract_sha256: input.resultContractSha256 ?? null,
    preference_hashes: input.selectedPreferences.map(({ id, content }) => ({
      id,
      sha256: sha256(content),
    })),
    skill_hashes: input.selectedSkills.map(({ id, version, instructions, assets = [] }) => ({
      id,
      version,
      sha256: sha256(instructions),
      asset_hashes: assets.map((asset) => ({
        path: asset.path,
        sha256: sha256(assetBytes(asset.content)),
      })),
    })),
    approval_constraints: input.approvalConstraints ?? [],
  }) as InvocationPackageManifest;
  const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
  persistReadOnlyFile(paths.manifestPath, bytes);
  const manifestStatus = lstatSync(paths.manifestPath);
  return Object.freeze({
    manifest: Object.freeze(manifest),
    manifestPath: paths.manifestPath,
    manifestSha256: sha256(bytes),
    storedBytes: bytes.byteLength,
    workspacePath: paths.workspacePath,
    manifestDevice: manifestStatus.dev,
    manifestInode: manifestStatus.ino,
  });
}

export function verifyInvocationPackage(prepared: PreparedInvocationPackage): void {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(prepared.manifestPath);
    if (pathStatus.isSymbolicLink() || !pathStatus.isFile()) {
      throw new Error("manifest is not a regular physical file");
    }
    descriptor = openSync(prepared.manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const openedStatus = fstatSync(descriptor);
    const bytes = readFileSync(descriptor);
    const finalStatus = fstatSync(descriptor);
    const currentPathStatus = lstatSync(prepared.manifestPath);
    if (
      !openedStatus.isFile()
      || !finalStatus.isFile()
      || currentPathStatus.isSymbolicLink()
      || !currentPathStatus.isFile()
      || openedStatus.dev !== prepared.manifestDevice
      || openedStatus.ino !== prepared.manifestInode
      || finalStatus.dev !== prepared.manifestDevice
      || finalStatus.ino !== prepared.manifestInode
      || currentPathStatus.dev !== prepared.manifestDevice
      || currentPathStatus.ino !== prepared.manifestInode
    ) {
      throw new Error("manifest file identity changed");
    }
    if ((finalStatus.mode & 0o777) !== 0o400 || (currentPathStatus.mode & 0o777) !== 0o400) {
      throw new Error("manifest permissions changed");
    }
    if (
      finalStatus.size !== prepared.storedBytes
      || currentPathStatus.size !== prepared.storedBytes
      || bytes.byteLength !== prepared.storedBytes
    ) {
      throw new Error("manifest byte count changed");
    }
    if (sha256(bytes) !== prepared.manifestSha256) {
      throw new Error("manifest content changed");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invocation package manifest integrity check failed: ${message}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

interface ValidatedWorkspaceFile {
  readonly relativePath: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

function workspaceFiles(input: CollectInvocationWorkspaceArtifactsInput): readonly ValidatedWorkspaceFile[] {
  const workspaceRoot = resolve(input.workspacePath);
  const status = lstatSync(workspaceRoot);
  if (status.isSymbolicLink() || !status.isDirectory()) {
    throw new Error(`Invocation workspace is not a physical directory: ${workspaceRoot}`);
  }
  const files: ValidatedWorkspaceFile[] = [];
  let totalBytes = 0;
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((left, right) => left.name.localeCompare(right.name))) {
      const path = resolve(directory, entry.name);
      const relativePath = relative(workspaceRoot, path);
      if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
        throw new Error("Invocation workspace artifact escapes its physical root");
      }
      const entryStatus = lstatSync(path);
      if (entryStatus.isSymbolicLink()) throw new Error(`Invocation workspace contains a symlink: ${relativePath}`);
      if (entryStatus.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entryStatus.isFile()) throw new Error(`Invocation workspace contains a special file: ${relativePath}`);
      if (relativePath === MANIFEST_FILENAME) continue;
      if (!ACCEPTED_EXTENSIONS.has(extname(relativePath).toLowerCase())) {
        throw new Error(`Invocation workspace artifact type is not allowed: ${relativePath}`);
      }
      const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let bytes: Buffer;
      try {
        const openedStatus = fstatSync(descriptor);
        if (!openedStatus.isFile()) throw new Error(`Invocation workspace contains a special file: ${relativePath}`);
        if (openedStatus.size > MAX_FILE_BYTES) {
          throw new Error(`Invocation workspace artifact exceeds ${MAX_FILE_BYTES} bytes: ${relativePath}`);
        }
        bytes = readFileSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error(`Invocation workspace artifacts exceed the ${MAX_TOTAL_BYTES}-byte aggregate limit`);
      }
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`Invocation workspace artifact is not valid UTF-8: ${relativePath}`);
      }
      const sanitized = input.sanitizeForPersistence(content);
      if (typeof sanitized !== "string" || sanitized !== content) {
        throw new Error(`Invocation workspace artifact contains credential-like content: ${relativePath}`);
      }
      files.push({ relativePath, bytes: Buffer.from(sanitized, "utf8"), sha256: sha256(sanitized) });
    }
  };
  visit(workspaceRoot);
  return files;
}

function verifyInvocationWorkspacePath(input: CollectInvocationWorkspaceArtifactsInput): string {
  const paths = invocationPaths(input.runDirectory, input.invocationId);
  if (resolve(input.workspacePath) !== paths.workspacePath) {
    throw new Error("Invocation workspace does not match its invocation");
  }
  const chain = [paths.root, paths.invocationsRoot, paths.invocationDirectory, paths.workspacePath];
  for (const path of chain) {
    const status = lstatSync(path);
    if (status.isSymbolicLink() || !status.isDirectory()) {
      throw new Error(`Invocation workspace ancestry is not physical: ${path}`);
    }
  }
  let physicalParent = realpathSync(paths.root);
  for (const path of chain.slice(1)) {
    const physicalPath = realpathSync(path);
    if (dirname(physicalPath) !== physicalParent) {
      throw new Error("Invocation workspace escapes its physical ancestry");
    }
    physicalParent = physicalPath;
  }
  return paths.workspacePath;
}

export function collectInvocationWorkspaceArtifacts(
  input: CollectInvocationWorkspaceArtifactsInput,
): readonly CreateArtifactInput[] {
  const workspacePath = verifyInvocationWorkspacePath(input);
  const files = workspaceFiles({ ...input, workspacePath });
  const runRoot = resolve(input.runDirectory);
  const artifactsRoot = resolve(runRoot, "artifacts");
  const invocationArtifactsRoot = resolve(artifactsRoot, "invocations", input.invocationId);
  if (
    dirname(artifactsRoot) !== runRoot
    || dirname(dirname(invocationArtifactsRoot)) !== artifactsRoot
  ) {
    throw new Error("Invalid invocation artifact path");
  }
  if (files.length === 0) return Object.freeze([]);
  ensurePhysicalDirectory(artifactsRoot);
  ensurePhysicalDirectory(resolve(artifactsRoot, "invocations"));
  ensurePhysicalDirectory(invocationArtifactsRoot);
  const artifacts = files.map((file) => {
    const destination = resolve(invocationArtifactsRoot, file.relativePath);
    if (relative(invocationArtifactsRoot, destination).startsWith(`..${sep}`)) {
      throw new Error("Invocation artifact copy escapes its physical root");
    }
    const parentRelative = relative(invocationArtifactsRoot, dirname(destination));
    let current = invocationArtifactsRoot;
    if (parentRelative !== "") {
      for (const segment of parentRelative.split(sep)) {
        current = join(current, segment);
        ensurePhysicalDirectory(current);
      }
    }
    persistReadOnlyFile(destination, file.bytes);
    return {
      kind: "agent.workspace_file",
      path: destination,
      metadata: {
        invocation_id: input.invocationId,
        relative_path: file.relativePath,
        bytes: file.bytes.byteLength,
        sha256: file.sha256,
      },
    } satisfies CreateArtifactInput;
  });
  return Object.freeze(artifacts);
}
