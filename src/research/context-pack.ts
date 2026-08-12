import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { TextDecoder } from "node:util";

import { z } from "zod";

import type { WorkItem } from "../core/schema.js";
import type { AgentRepository } from "../db/repository.js";

const MAX_TOTAL_BYTES = 120_000;
const MAX_ENTRY_BYTES = 20_000;
const MAX_PROJECT_FILES = 50;
const MAX_SOURCES = 50;
const MAX_MANIFEST_BYTES = 256_000;
const MANIFEST_RUN_PATH = "research-context-manifest.json";
const CONTEXT_ROOT_RUN_PATH = "research-context";

const projectFileInputSchema = z.strictObject({
  path: z.string().min(1),
  content: z.string(),
});

const sourceInputSchema = z.strictObject({
  url: z.string().min(1),
  title: z.string().trim().min(1),
  excerpt: z.string().optional(),
});

const projectFileManifestSchema = z.strictObject({
  path: z.string().min(1),
  run_path: z.string().min(1),
  bytes: z.number().int().nonnegative().max(MAX_ENTRY_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const sourceManifestSchema = z.strictObject({
  url: z.string().min(1),
  title: z.string().min(1),
  excerpt_run_path: z.string().min(1).optional(),
  excerpt_bytes: z.number().int().nonnegative().max(MAX_ENTRY_BYTES).optional(),
  excerpt_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).refine((source) => (
  source.excerpt_run_path === undefined
    ? source.excerpt_bytes === undefined && source.excerpt_sha256 === undefined
    : source.excerpt_bytes !== undefined && source.excerpt_sha256 !== undefined
), { message: "Research source excerpt descriptor is incomplete" });

const manifestSchema = z.strictObject({
  manifest_version: z.literal(1),
  work_item_id: z.string().min(1),
  source_event_id: z.string().min(1),
  workflow: z.literal("research"),
  stored_limit_bytes: z.literal(MAX_TOTAL_BYTES),
  total_bytes: z.number().int().nonnegative().max(MAX_TOTAL_BYTES),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  project_files: z.array(projectFileManifestSchema).max(MAX_PROJECT_FILES),
  sources: z.array(sourceManifestSchema).max(MAX_SOURCES),
});

type ResearchManifest = z.infer<typeof manifestSchema>;

export class ResearchContextBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchContextBlockedError";
  }
}

export interface ResearchProjectFileDescriptor {
  readonly path: string;
  readonly runPath: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ResearchSeedSourceDescriptor {
  readonly url: string;
  readonly title: string;
  readonly excerptRunPath?: string;
  readonly excerptBytes?: number;
  readonly excerptSha256?: string;
}

export interface ResearchContextPack {
  readonly prompt: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly totalBytes: number;
  readonly projectFiles: readonly ResearchProjectFileDescriptor[];
  readonly seedSources: readonly ResearchSeedSourceDescriptor[];
}

interface ProjectFile extends ResearchProjectFileDescriptor {
  readonly content: string;
}

interface SeedSource extends ResearchSeedSourceDescriptor {
  readonly excerpt?: string;
}

function blocked(message: string): ResearchContextBlockedError {
  return new ResearchContextBlockedError(message);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function safeProjectPath(value: string): string {
  if (
    isAbsolute(value)
    || win32.isAbsolute(value)
    || value.includes("\\")
    || /[\0-\x1f\x7f]/.test(value)
  ) {
    throw blocked("Research project path must be a safe relative POSIX path");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw blocked("Research project path must not contain traversal or empty segments");
  }
  return segments.join("/");
}

function canonicalUrl(value: string): string {
  if (value.includes("\\") || /[\0-\x1f\x7f]/.test(value)) {
    throw blocked("Research source URL must use HTTP(S)");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw blocked("Research source URL must use HTTP(S)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw blocked("Research source URL must use HTTP(S)");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw blocked("Research source URL must not contain credentials");
  }
  return parsed.href;
}

function parsePayload(payload: unknown): {
  projectFiles: Array<{ path: string; content: string }>;
  sources: Array<{ url: string; title: string; excerpt?: string }>;
} {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw blocked("Research work item payload must be an object");
  }
  const record = payload as Record<string, unknown>;
  const projectValue = record.project_files ?? [];
  const sourceValue = record.sources ?? [];
  if (!Array.isArray(projectValue)) throw blocked("Research project_files must be an array");
  if (!Array.isArray(sourceValue)) throw blocked("Research sources must be an array");
  if (projectValue.length > MAX_PROJECT_FILES) {
    throw blocked(`Research context accepts at most ${MAX_PROJECT_FILES} project files`);
  }
  if (sourceValue.length > MAX_SOURCES) {
    throw blocked(`Research context accepts at most ${MAX_SOURCES} sources`);
  }
  const projectFiles = projectValue.map((entry) => {
    const parsed = projectFileInputSchema.safeParse(entry);
    if (!parsed.success) throw blocked("Research project file descriptor is invalid");
    const path = safeProjectPath(parsed.data.path);
    if (utf8Bytes(parsed.data.content) > MAX_ENTRY_BYTES) {
      throw blocked(`Research project file ${path} exceeds ${MAX_ENTRY_BYTES} bytes`);
    }
    return { path, content: parsed.data.content };
  }).sort((left, right) => compare(left.path, right.path));
  if (new Set(projectFiles.map(({ path }) => path)).size !== projectFiles.length) {
    throw blocked("Research context contains a duplicate project path");
  }
  const declaredProjectPaths = new Set(projectFiles.map(({ path }) => path));
  for (const { path } of projectFiles) {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      if (declaredProjectPaths.has(segments.slice(0, index).join("/"))) {
        throw blocked("Research context contains colliding project paths");
      }
    }
  }

  const sources = sourceValue.map((entry) => {
    const parsed = sourceInputSchema.safeParse(entry);
    if (!parsed.success) throw blocked("Research seed-source descriptor is invalid");
    const url = canonicalUrl(parsed.data.url);
    if (parsed.data.excerpt !== undefined && utf8Bytes(parsed.data.excerpt) > MAX_ENTRY_BYTES) {
      throw blocked(`Research source excerpt ${url} exceeds ${MAX_ENTRY_BYTES} bytes`);
    }
    return {
      url,
      title: parsed.data.title,
      ...(parsed.data.excerpt === undefined ? {} : { excerpt: parsed.data.excerpt }),
    };
  }).sort((left, right) => compare(left.url, right.url));
  if (new Set(sources.map(({ url }) => url)).size !== sources.length) {
    throw blocked("Research context contains a duplicate source URL");
  }
  return { projectFiles, sources };
}

function projectFilesWithDescriptors(
  values: readonly { path: string; content: string }[],
): ProjectFile[] {
  return values.map(({ path, content }) => ({
    path,
    content,
    runPath: posix.join(CONTEXT_ROOT_RUN_PATH, "project-files", path),
    bytes: utf8Bytes(content),
    sha256: sha256(content),
  }));
}

function sourcesWithDescriptors(
  values: readonly { url: string; title: string; excerpt?: string }[],
): SeedSource[] {
  return values.map((source, index) => {
    if (source.excerpt === undefined) return source;
    return {
      ...source,
      excerptRunPath: posix.join(
        CONTEXT_ROOT_RUN_PATH,
        "sources",
        `${String(index + 1).padStart(3, "0")}.txt`,
      ),
      excerptBytes: utf8Bytes(source.excerpt),
      excerptSha256: sha256(source.excerpt),
    };
  });
}

function buildPrompt(projectFiles: readonly ProjectFile[], sources: readonly SeedSource[]): string {
  const sections = [
    [
      "# Research workflow context",
      "Use the verified snapshot below as supplied project and seed-source context.",
      "Public web access is read-only: retrieve only HTTP(S) resources; do not publish, authenticate to third-party accounts, or mutate external state.",
    ].join("\n"),
    ...projectFiles.map((file) => `## Project file: ${file.path}\n${file.content}`),
    ...sources.map((source) => [
      `## Seed source: ${source.title}`,
      `URL: ${source.url}`,
      ...(source.excerpt === undefined ? [] : ["Excerpt:", source.excerpt]),
    ].join("\n")),
  ];
  return sections.join("\n\n");
}

function manifestValue(
  item: WorkItem,
  projectFiles: readonly ProjectFile[],
  sources: readonly SeedSource[],
  prompt: string,
): ResearchManifest {
  return {
    manifest_version: 1,
    work_item_id: item.id,
    source_event_id: item.source_event_id,
    workflow: "research",
    stored_limit_bytes: MAX_TOTAL_BYTES,
    total_bytes: utf8Bytes(prompt),
    prompt_sha256: sha256(prompt),
    project_files: projectFiles.map((file) => ({
      path: file.path,
      run_path: file.runPath,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    sources: sources.map((source) => ({
      url: source.url,
      title: source.title,
      ...(source.excerptRunPath === undefined
        ? {}
        : {
            excerpt_run_path: source.excerptRunPath,
            excerpt_bytes: source.excerptBytes!,
            excerpt_sha256: source.excerptSha256!,
          }),
    })),
  };
}

function manifestBytes(manifest: ResearchManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function requirePhysicalDirectory(path: string, label: string, mode?: number): void {
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!status.isDirectory()) throw blocked(`${label} must be a physical directory`);
    if (mode !== undefined && (status.mode & 0o777) !== mode) {
      throw blocked(`${label} must have mode 0${mode.toString(8)}`);
    }
  } catch (error) {
    if (error instanceof ResearchContextBlockedError) throw error;
    throw blocked(`${label} is missing or unavailable`);
  }
}

function fsyncPhysicalDirectory(path: string): void {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink() || !pathStatus.isDirectory()) {
      throw blocked("Research context durability target must be a physical directory");
    }
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const descriptorStatus = fstatSync(descriptor);
    if (
      !descriptorStatus.isDirectory()
      || descriptorStatus.dev !== pathStatus.dev
      || descriptorStatus.ino !== pathStatus.ino
    ) {
      throw blocked("Research context durability target changed during verification");
    }
    fsyncSync(descriptor);
  } catch (error) {
    if (error instanceof ResearchContextBlockedError) throw error;
    throw blocked("Research context directory durability sync failed");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function ensureDirectory(
  parent: string,
  segment: string,
  assertActive: () => void,
): string {
  requirePhysicalDirectory(parent, "Research context parent directory");
  const path = join(parent, segment);
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink() || !status.isDirectory()) {
      throw blocked("Research context path must contain only physical directories");
    }
    if ((status.mode & 0o777) !== 0o700) {
      throw blocked("Research context directories must have mode 0700");
    }
    return path;
  } catch (error) {
    if (error instanceof ResearchContextBlockedError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw blocked("Research context path is unavailable");
    }
  }
  assertActive();
  mkdirSync(path, { mode: 0o700 });
  requirePhysicalDirectory(path, "Research context directory", 0o700);
  fsyncPhysicalDirectory(parent);
  return path;
}

function ensureRunPathParent(
  runDirectory: string,
  runPath: string,
  assertActive: () => void,
): string {
  let current = resolve(runDirectory);
  for (const segment of runPath.split("/").slice(0, -1)) {
    current = ensureDirectory(current, segment, assertActive);
  }
  return current;
}

function writeImmutable(
  runDirectory: string,
  runPath: string,
  content: Buffer | string,
  attemptToken: string,
  assertActive: () => void,
): string {
  const parent = ensureRunPathParent(runDirectory, runPath, assertActive);
  const path = join(parent, basename(runPath));
  const expectedBytes = Buffer.isBuffer(content) ? content.byteLength : utf8Bytes(content);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(attemptToken)) {
    throw blocked("Research run attempt token is not safe for snapshot staging");
  }
  const stagingPath = join(
    resolve(runDirectory),
    `.research-context-stage-${attemptToken}-${randomUUID()}`,
  );
  assertActive();
  let descriptor: number;
  try {
    descriptor = openSync(
      stagingPath,
      constants.O_WRONLY
        | constants.O_CREAT
        | constants.O_EXCL
        | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    throw blocked(`Research snapshot staging failed: ${runPath}`);
  }
  try {
    const created = fstatSync(descriptor);
    if (!created.isFile()) throw blocked(`Research snapshot ${runPath} must be a regular file`);
    writeFileSync(descriptor, content);
    fchmodSync(descriptor, 0o400);
    fsyncSync(descriptor);
    const sealed = fstatSync(descriptor);
    if (
      !sealed.isFile()
      || sealed.dev !== created.dev
      || sealed.ino !== created.ino
      || sealed.size !== expectedBytes
      || (sealed.mode & 0o777) !== 0o400
    ) {
      throw blocked(`Research snapshot ${runPath} failed immutable verification`);
    }
    verifyCreatedPath(stagingPath, `Research snapshot staging ${runPath}`, {
      dev: sealed.dev,
      ino: sealed.ino,
      size: sealed.size,
      mode: sealed.mode & 0o777,
    });
    assertActive();
    try {
      linkSync(stagingPath, path);
    } catch (error) {
      throw blocked((error as NodeJS.ErrnoException).code === "EEXIST"
        ? `Research snapshot path already exists: ${runPath}`
        : `Research snapshot publication failed: ${runPath}`);
    }
    verifyCreatedPath(path, `Research snapshot ${runPath}`, {
      dev: sealed.dev,
      ino: sealed.ino,
      size: sealed.size,
      mode: sealed.mode & 0o777,
    });
    fsyncPhysicalDirectory(parent);
  } finally {
    try {
      closeSync(descriptor);
    } finally {
      try {
        unlinkSync(stagingPath);
      } catch {}
    }
  }
  return path;
}

function immutableRunPath(runDirectory: string, runPath: string, label: string): string {
  if (
    isAbsolute(runPath)
    || win32.isAbsolute(runPath)
    || runPath.includes("\\")
    || /[\0-\x1f\x7f]/.test(runPath)
  ) throw blocked(`${label} must be contained below the run directory`);
  const segments = runPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw blocked(`${label} must be contained below the run directory`);
  }
  const root = resolve(runDirectory);
  requirePhysicalDirectory(root, "Run directory");
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    requirePhysicalDirectory(current, `${label} parent`, 0o700);
  }
  const path = resolve(root, ...segments);
  if (dirname(path) !== current) throw blocked(`${label} must be contained below the run directory`);
  return path;
}

function immutableDescriptor(
  path: string,
  label: string,
  maxBytes: number,
  expectedBytes?: number,
): number {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!pathStatus.isFile()) throw blocked(`${label} must be a regular file`);
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile()) throw blocked(`${label} must be a regular file`);
    if (pathStatus.dev !== status.dev || pathStatus.ino !== status.ino) {
      throw blocked(`${label} changed while it was being verified`);
    }
    if ((status.mode & 0o777) !== 0o400) throw blocked(`${label} must have mode 0400`);
    if (status.size > maxBytes) throw blocked(`${label} exceeds ${maxBytes} bytes`);
    if (expectedBytes !== undefined && status.size !== expectedBytes) {
      throw blocked(`${label} byte count does not match`);
    }
    return descriptor;
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    if (error instanceof ResearchContextBlockedError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw blocked(`${label} must not be a symlink`);
    throw blocked(`${label} is missing or unavailable`);
  }
}

function verifyCreatedPath(
  path: string,
  label: string,
  created: { dev: number; ino: number; size: number; mode: number },
): void {
  const descriptor = immutableDescriptor(path, label, created.size, created.size);
  try {
    const status = fstatSync(descriptor);
    if (
      status.dev !== created.dev
      || status.ino !== created.ino
      || status.size !== created.size
      || (status.mode & 0o777) !== created.mode
    ) throw blocked(`${label} changed while it was being verified`);
  } finally {
    closeSync(descriptor);
  }
}

function readImmutable(
  path: string,
  label: string,
  maxBytes: number,
  expectedBytes?: number,
): Buffer {
  const descriptor = immutableDescriptor(path, label, maxBytes, expectedBytes);
  try {
    const content = readFileSync(descriptor);
    if (expectedBytes !== undefined && content.byteLength !== expectedBytes) {
      throw blocked(`${label} byte count does not match`);
    }
    return content;
  } finally {
    closeSync(descriptor);
  }
}

function decodeUtf8(content: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw blocked(`${label} is not valid UTF-8`);
  }
}

function freezePack(
  prompt: string,
  manifestPath: string,
  manifestContent: Buffer,
  totalBytes: number,
  projectFiles: readonly ProjectFile[],
  sources: readonly SeedSource[],
): ResearchContextPack {
  const projectDescriptors = Object.freeze(projectFiles.map((file) => Object.freeze({
    path: file.path,
    runPath: file.runPath,
    bytes: file.bytes,
    sha256: file.sha256,
  })));
  const sourceDescriptors = Object.freeze(sources.map((source) => Object.freeze({
    url: source.url,
    title: source.title,
    ...(source.excerptRunPath === undefined
      ? {}
      : {
          excerptRunPath: source.excerptRunPath,
          excerptBytes: source.excerptBytes,
          excerptSha256: source.excerptSha256,
        }),
  })));
  return Object.freeze({
    prompt,
    manifestPath,
    manifestSha256: sha256(manifestContent),
    totalBytes,
    projectFiles: projectDescriptors,
    seedSources: sourceDescriptors,
  });
}

export function prepareResearchContext(
  workItem: WorkItem,
  runDirectory: string,
  repository: AgentRepository,
  attemptToken: string,
): ResearchContextPack {
  if (workItem.workflow !== "research") throw blocked("Research context requires a Research work item");
  requirePhysicalDirectory(resolve(runDirectory), "Run directory");
  const runId = basename(resolve(runDirectory));
  const assertActive = (): void => {
    const run = repository.assertRunAttemptActive(runId, attemptToken);
    if (run.workItemId !== workItem.id) {
      throw blocked("Research run directory does not match the work item");
    }
  };

  const parsed = parsePayload(workItem.payload);
  const sanitized = repository.sanitizeForPersistence({
    project_files: parsed.projectFiles,
    sources: parsed.sources,
  });
  const safe = parsePayload(sanitized);
  const projectFiles = projectFilesWithDescriptors(safe.projectFiles);
  const sources = sourcesWithDescriptors(safe.sources);
  const prompt = buildPrompt(projectFiles, sources);
  const totalBytes = utf8Bytes(prompt);
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw blocked(`Research context exceeds ${MAX_TOTAL_BYTES} bytes`);
  }
  const manifest = manifestValue(workItem, projectFiles, sources, prompt);
  const serializedManifest = manifestBytes(manifest);
  if (serializedManifest.byteLength > MAX_MANIFEST_BYTES) {
    throw blocked(`Research context manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }

  for (const file of projectFiles) {
    writeImmutable(runDirectory, file.runPath, file.content, attemptToken, assertActive);
  }
  for (const source of sources) {
    if (source.excerptRunPath !== undefined) {
      writeImmutable(
        runDirectory,
        source.excerptRunPath,
        source.excerpt!,
        attemptToken,
        assertActive,
      );
    }
  }
  ensureRunPathParent(runDirectory, posix.join(CONTEXT_ROOT_RUN_PATH, "project-files", ".keep"), assertActive);
  ensureRunPathParent(runDirectory, posix.join(CONTEXT_ROOT_RUN_PATH, "sources", ".keep"), assertActive);
  const manifestPath = writeImmutable(
    runDirectory,
    MANIFEST_RUN_PATH,
    serializedManifest,
    attemptToken,
    assertActive,
  );
  return freezePack(
    prompt,
    manifestPath,
    serializedManifest,
    totalBytes,
    projectFiles,
    sources,
  );
}

function validateDeclaredSet(
  runDirectory: string,
  expectedFiles: ReadonlySet<string>,
): void {
  const root = immutableRunPath(runDirectory, CONTEXT_ROOT_RUN_PATH, "Research context root");
  const expectedDirectories = new Set([
    CONTEXT_ROOT_RUN_PATH,
    posix.join(CONTEXT_ROOT_RUN_PATH, "project-files"),
    posix.join(CONTEXT_ROOT_RUN_PATH, "sources"),
  ]);
  for (const file of expectedFiles) {
    const segments = file.split("/").slice(0, -1);
    for (let index = 1; index <= segments.length; index += 1) {
      expectedDirectories.add(segments.slice(0, index).join("/"));
    }
  }
  const foundFiles = new Set<string>();
  const foundDirectories = new Set<string>();
  const visit = (directory: string, runPath: string): void => {
    requirePhysicalDirectory(directory, "Research context directory", 0o700);
    foundDirectories.add(runPath);
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => compare(left.name, right.name));
    } catch {
      throw blocked("Research context directory is unavailable");
    }
    for (const entry of entries) {
      const childRunPath = posix.join(runPath, entry.name);
      const childPath = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw blocked("Research context contains a symlink");
      if (entry.isDirectory()) visit(childPath, childRunPath);
      else if (entry.isFile()) foundFiles.add(childRunPath);
      else throw blocked("Research context contains a non-file entry");
    }
  };
  visit(root, CONTEXT_ROOT_RUN_PATH);
  if (
    foundFiles.size !== expectedFiles.size
    || [...foundFiles].some((path) => !expectedFiles.has(path))
    || foundDirectories.size !== expectedDirectories.size
    || [...foundDirectories].some((path) => !expectedDirectories.has(path))
  ) {
    throw blocked("Research context manifest contains undeclared snapshot entries");
  }
}

export function loadResearchContext(
  workItem: WorkItem,
  runDirectory: string,
): ResearchContextPack {
  if (workItem.workflow !== "research") throw blocked("Research context requires a Research work item");
  const manifestPath = immutableRunPath(runDirectory, MANIFEST_RUN_PATH, "Research context manifest");
  const serializedManifest = readImmutable(
    manifestPath,
    "Research context manifest",
    MAX_MANIFEST_BYTES,
  );
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(serializedManifest, "Research context manifest"));
  } catch (error) {
    if (error instanceof ResearchContextBlockedError) throw error;
    throw blocked("Research context manifest is invalid");
  }
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) throw blocked("Research context manifest is invalid");
  const manifest = parsed.data;
  if (!serializedManifest.equals(manifestBytes(manifest))) {
    throw blocked("Research context manifest bytes are not canonical");
  }
  if (
    manifest.work_item_id !== workItem.id
    || manifest.source_event_id !== workItem.source_event_id
    || manifest.workflow !== workItem.workflow
  ) throw blocked("Research context manifest identity does not match the work item");

  const projectPaths = manifest.project_files.map(({ path }) => safeProjectPath(path));
  if (
    new Set(projectPaths).size !== projectPaths.length
    || projectPaths.some((path, index) => path !== manifest.project_files[index]!.path)
    || projectPaths.some((path, index) => index > 0 && compare(projectPaths[index - 1]!, path) >= 0)
  ) throw blocked("Research context manifest contains duplicate or unsorted project paths");

  const sourceUrls = manifest.sources.map(({ url }) => canonicalUrl(url));
  if (
    new Set(sourceUrls).size !== sourceUrls.length
    || sourceUrls.some((url, index) => url !== manifest.sources[index]!.url)
    || sourceUrls.some((url, index) => index > 0 && compare(sourceUrls[index - 1]!, url) >= 0)
  ) throw blocked("Research context manifest contains duplicate or unsorted source URLs");

  const expectedFiles = new Set<string>();
  const projectFiles = manifest.project_files.map((file): ProjectFile => {
    const expectedRunPath = posix.join(CONTEXT_ROOT_RUN_PATH, "project-files", file.path);
    if (file.run_path !== expectedRunPath) throw blocked("Research project snapshot path is invalid");
    expectedFiles.add(file.run_path);
    const path = immutableRunPath(runDirectory, file.run_path, `Research project file ${file.path}`);
    const content = readImmutable(
      path,
      `Research project file ${file.path}`,
      MAX_ENTRY_BYTES,
      file.bytes,
    );
    if (sha256(content) !== file.sha256) throw blocked(`Research project file ${file.path} hash does not match`);
    return {
      path: file.path,
      runPath: file.run_path,
      bytes: file.bytes,
      sha256: file.sha256,
      content: decodeUtf8(content, `Research project file ${file.path}`),
    };
  });
  const sources = manifest.sources.map((source, index): SeedSource => {
    if (source.excerpt_run_path === undefined) return { url: source.url, title: source.title };
    const expectedRunPath = posix.join(
      CONTEXT_ROOT_RUN_PATH,
      "sources",
      `${String(index + 1).padStart(3, "0")}.txt`,
    );
    if (source.excerpt_run_path !== expectedRunPath) throw blocked("Research source excerpt path is invalid");
    expectedFiles.add(source.excerpt_run_path);
    const path = immutableRunPath(runDirectory, source.excerpt_run_path, `Research source excerpt ${source.url}`);
    const content = readImmutable(
      path,
      `Research source excerpt ${source.url}`,
      MAX_ENTRY_BYTES,
      source.excerpt_bytes,
    );
    if (sha256(content) !== source.excerpt_sha256) throw blocked(`Research source excerpt ${source.url} hash does not match`);
    return {
      url: source.url,
      title: source.title,
      excerptRunPath: source.excerpt_run_path,
      excerptBytes: source.excerpt_bytes,
      excerptSha256: source.excerpt_sha256,
      excerpt: decodeUtf8(content, `Research source excerpt ${source.url}`),
    };
  });
  validateDeclaredSet(runDirectory, expectedFiles);

  const prompt = buildPrompt(projectFiles, sources);
  const totalBytes = utf8Bytes(prompt);
  if (
    totalBytes !== manifest.total_bytes
    || totalBytes > manifest.stored_limit_bytes
    || sha256(prompt) !== manifest.prompt_sha256
  ) throw blocked("Research context prompt does not match the stored manifest");
  return freezePack(
    prompt,
    manifestPath,
    serializedManifest,
    totalBytes,
    projectFiles,
    sources,
  );
}
