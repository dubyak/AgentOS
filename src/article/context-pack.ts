import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, resolve, win32 } from "node:path";

import { z } from "zod";

import { trustedWikiRoot } from "../config.js";
import type { WorkItem } from "../core/schema.js";

export const articlePayloadSchema = z.strictObject({
  raw_relative_path: z.string().min(1).max(4_096),
  canonical_url: z.string().max(2_048).pipe(z.url()).optional(),
  captured_at: z.iso.datetime(),
  capture_channel: z.string().min(1).max(200),
});

export class ArticleWorkflowBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArticleWorkflowBlockedError";
  }
}

export interface ArticleContextPack {
  prompt: string;
  manifestPath: string;
  manifestSha256: string;
  selectedPaths: readonly string[];
  hashes: Readonly<Record<string, string>>;
  totalBytes: number;
}

interface ContextFile {
  path: string;
  content: string;
  bytes: number;
  sha256: string;
  runPath: string;
}

interface CandidateFile extends ContextFile {
  score: number;
}

const contextManifestSchema = z.object({
  source_event_id: z.string().min(1),
  workflow_pack_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  result_contract_version: z.string().min(1).optional(),
  result_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  workflow_instructions: z.string().min(1).optional(),
  workflow_instructions_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  selected_paths: z.array(z.string().min(1)),
  total_bytes: z.number().int().nonnegative(),
  files: z.array(z.object({
    path: z.string().min(1),
    run_path: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().nonnegative(),
  }).strict()).min(1),
}).strict();

const REQUIRED_PATHS = ["AGENTS.md", "index.md", "wiki/overview.md"] as const;
const RAW_PREFIX = ["Research", "karpathy-llm-wiki", "raw"] as const;

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function blocked(message: string): ArticleWorkflowBlockedError {
  return new ArticleWorkflowBlockedError(message);
}

function requireDirectory(path: string, label: string): void {
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!status.isDirectory()) throw blocked(`${label} must be a directory`);
  } catch (error) {
    if (error instanceof ArticleWorkflowBlockedError) throw error;
    throw blocked(`${label} is missing or unavailable`);
  }
}

function readRegularFile(path: string, label: string): string {
  let descriptor: number | undefined;
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!status.isFile()) throw blocked(`${label} must be a regular file`);
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) throw blocked(`${label} must be a regular file`);
    return readFileSync(descriptor, "utf8");
  } catch (error) {
    if (error instanceof ArticleWorkflowBlockedError) throw error;
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      throw blocked(`${label} must not be a symlink`);
    }
    throw blocked(`${label} is missing or unavailable`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function immutableRunPath(runDirectory: string, runPath: string, label: string): string {
  if (
    isAbsolute(runPath)
    || win32.isAbsolute(runPath)
    || runPath.includes("\\")
    || runPath.includes("\0")
  ) {
    throw blocked(`${label} must be contained below the run directory`);
  }
  const segments = runPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw blocked(`${label} must be contained below the run directory`);
  }
  const runRoot = resolve(runDirectory);
  let current = runRoot;
  try {
    const rootStatus = lstatSync(current);
    if (rootStatus.isSymbolicLink() || !rootStatus.isDirectory()) {
      throw blocked("Run directory must be a physical directory");
    }
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      const status = lstatSync(current);
      if (status.isSymbolicLink() || !status.isDirectory()) {
        throw blocked(`${label} path must contain only physical directories`);
      }
    }
  } catch (error) {
    if (error instanceof ArticleWorkflowBlockedError) throw error;
    throw blocked(`${label} is missing or unavailable`);
  }
  const path = resolve(runRoot, ...segments);
  if (dirname(path) !== current) {
    throw blocked(`${label} must be contained below the run directory`);
  }
  return path;
}

function readImmutableRunFile(path: string, label: string): Buffer {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile()) throw blocked(`${label} must be a regular file`);
    if ((status.mode & 0o777) !== 0o400) throw blocked(`${label} must have mode 0400`);
    return readFileSync(descriptor);
  } catch (error) {
    if (error instanceof ArticleWorkflowBlockedError) throw error;
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      throw blocked(`${label} must not be a symlink`);
    }
    throw blocked(`${label} is missing or unavailable`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function rawPathSegments(rawRelativePath: string): string[] {
  if (
    isAbsolute(rawRelativePath)
    || win32.isAbsolute(rawRelativePath)
    || rawRelativePath.includes("\\")
    || rawRelativePath.includes("\0")
  ) {
    throw blocked("Raw article path must be a relative path");
  }
  const segments = rawRelativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw blocked("Raw article path must not contain traversal");
  }
  const canonicalPrefix = RAW_PREFIX.every((segment, index) => segments[index] === segment);
  const beneathRaw = canonicalPrefix
    ? segments.slice(RAW_PREFIX.length)
    : segments[0] === "raw"
      ? segments.slice(1)
      : [];
  if (beneathRaw.length === 0 || extname(beneathRaw.at(-1)!) !== ".md") {
    throw blocked("Raw article path must identify a Markdown file beneath raw/");
  }
  return beneathRaw;
}

function readRawSource(wikiRoot: string, rawRelativePath: string): string {
  requireDirectory(wikiRoot, "Wiki root");
  const rawRoot = join(wikiRoot, "raw");
  requireDirectory(rawRoot, "Raw article directory");
  const segments = rawPathSegments(rawRelativePath);
  let current = rawRoot;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    requireDirectory(current, "Raw article path component");
  }
  return readRegularFile(join(current, segments.at(-1)!), "Raw article source");
}

function contextFile(path: string, content: string): ContextFile {
  return {
    path,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    sha256: sha256(content),
    runPath: posix.join("article-context", "files", path),
  };
}

function tokens(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((term) => term.length >= 3));
}

function headings(content: string): string {
  return [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1]).join("\n");
}

function candidateScore(rawTerms: ReadonlySet<string>, path: string, content: string): number {
  const candidateTerms = tokens(`${basename(path, ".md")}\n${headings(content)}`);
  let score = 0;
  for (const term of candidateTerms) {
    if (rawTerms.has(term)) score += 1;
  }
  return score;
}

function listCandidatePaths(wikiRoot: string): string[] {
  const wikiDirectory = join(wikiRoot, "wiki");
  requireDirectory(wikiDirectory, "Wiki page directory");
  const paths: string[] = [];
  const visit = (directory: string, relativeDirectory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => comparePaths(left.name, right.name));
    } catch {
      throw blocked("Wiki page directory is unavailable");
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = join(directory, entry.name);
      const relativePath = posix.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
      } else if (entry.isFile() && extname(entry.name) === ".md" && relativePath !== "wiki/overview.md") {
        paths.push(relativePath);
      }
    }
  };
  visit(wikiDirectory, "wiki");
  return paths;
}

function safeText(
  value: string,
  sanitizeForPersistence: ((value: unknown) => unknown) | undefined,
): string {
  const sanitized = sanitizeForPersistence?.(value) ?? value;
  if (typeof sanitized !== "string") throw blocked("Redacted Article context must remain text");
  return sanitized;
}

function optionalCandidates(
  wikiRoot: string,
  rawTerms: ReadonlySet<string>,
  sanitizeForPersistence: ((value: unknown) => unknown) | undefined,
): CandidateFile[] {
  const candidates: CandidateFile[] = [];
  for (const path of listCandidatePaths(wikiRoot)) {
    let content: string;
    try {
      content = readRegularFile(join(wikiRoot, ...path.split("/")), `Wiki page ${path}`);
    } catch {
      continue;
    }
    const safeContent = safeText(content, sanitizeForPersistence);
    const score = candidateScore(rawTerms, path, safeContent);
    if (score > 0) candidates.push({ ...contextFile(path, safeContent), score });
  }
  return candidates.sort((left, right) => right.score - left.score || comparePaths(left.path, right.path));
}

function copyContextFile(runDirectory: string, file: ContextFile): void {
  const destination = join(runDirectory, ...file.runPath.split("/"));
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  writeFileSync(destination, file.content, { encoding: "utf8", flag: "wx", mode: 0o400 });
}

function withoutLiveVault(value: string, wikiRoot: string): string {
  return wikiRoot === "" ? value : value.replaceAll(wikiRoot, "[live-vault]");
}

function buildPrompt(
  item: WorkItem,
  rawFile: ContextFile,
  selectedFiles: readonly ContextFile[],
  workflowInstructions: string,
  wikiRoot: string,
): string {
  const sections = [
    "# Article workflow context",
    `Source event: ${item.source_event_id}`,
    `## ${rawFile.runPath}\n\n${rawFile.content}`,
    ...selectedFiles.map((file) => `## ${file.runPath}\n\n${file.content}`),
    `## Workflow instructions\n\n${workflowInstructions}`,
  ];
  return withoutLiveVault(sections.join("\n\n"), wikiRoot);
}

export function buildArticleContextPack(
  item: WorkItem,
  options: {
    vaultRoot: string;
    wikiRoot: string;
    runDirectory: string;
    maxBytes: number;
    workflowInstructions: string;
    workflowPackContractHash?: string;
    resultContractVersion?: string;
    resultContractFingerprint?: string;
    sanitizeForPersistence?: (value: unknown) => unknown;
  },
): ArticleContextPack {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw blocked("Article context maximum must be a positive safe integer");
  }
  let wikiRoot: string;
  try {
    wikiRoot = trustedWikiRoot(options.vaultRoot, options.wikiRoot);
  } catch (error) {
    throw blocked(error instanceof Error ? error.message : "Wiki root is unavailable");
  }
  const payloadResult = articlePayloadSchema.safeParse(item.payload);
  if (!payloadResult.success) throw blocked("Article work item has an invalid payload");
  const payload = payloadResult.data;
  const rawContent = safeText(
    readRawSource(wikiRoot, payload.raw_relative_path),
    options.sanitizeForPersistence,
  );
  const rawFile: ContextFile = {
    ...contextFile(payload.raw_relative_path, rawContent),
    runPath: "article-context/raw.md",
  };
  const requiredFiles = REQUIRED_PATHS.map((path) => contextFile(
    path,
    safeText(
      readRegularFile(join(wikiRoot, ...path.split("/")), `Required context ${path}`),
      options.sanitizeForPersistence,
    ),
  ));

  const rawTerms = tokens(`${item.title}\n${rawContent}`);
  const selectedCandidates = optionalCandidates(
    wikiRoot,
    rawTerms,
    options.sanitizeForPersistence,
  ).slice(0, 6);
  const workflowInstructions = safeText(
    options.workflowInstructions,
    options.sanitizeForPersistence,
  );
  let selectedFiles: ContextFile[] = [...requiredFiles, ...selectedCandidates];
  let prompt = buildPrompt(
    item,
    rawFile,
    selectedFiles,
    workflowInstructions,
    wikiRoot,
  );
  let totalBytes = Buffer.byteLength(prompt, "utf8");
  while (totalBytes > options.maxBytes && selectedCandidates.length > 0) {
    selectedCandidates.pop();
    selectedFiles = [...requiredFiles, ...selectedCandidates];
    prompt = buildPrompt(
      item,
      rawFile,
      selectedFiles,
      workflowInstructions,
      wikiRoot,
    );
    totalBytes = Buffer.byteLength(prompt, "utf8");
  }
  if (totalBytes > options.maxBytes) {
    throw blocked(`Required article context exceeds ${options.maxBytes} bytes`);
  }
  const selectedPaths = selectedFiles.map((file) => file.path);
  const hashes = Object.fromEntries(selectedFiles.map((file) => [file.path, file.sha256]));

  requireDirectory(options.runDirectory, "Run directory");
  copyContextFile(options.runDirectory, rawFile);
  for (const file of selectedFiles) copyContextFile(options.runDirectory, file);

  const manifestPath = join(options.runDirectory, "article-context.json");
  const manifest = {
    source_event_id: item.source_event_id,
    ...(options.workflowPackContractHash === undefined ? {} : {
      workflow_pack_contract_sha256: options.workflowPackContractHash,
      result_contract_version: options.resultContractVersion,
      result_contract_sha256: options.resultContractFingerprint,
      workflow_instructions: workflowInstructions,
      workflow_instructions_sha256: sha256(workflowInstructions),
      prompt_sha256: sha256(prompt),
    }),
    selected_paths: selectedPaths,
    total_bytes: totalBytes,
    files: [rawFile, ...selectedFiles].map((file) => ({
      path: file.path,
      run_path: file.runPath,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });

  return {
    prompt,
    manifestPath,
    manifestSha256: sha256(JSON.stringify(manifest, null, 2) + "\n"),
    selectedPaths,
    hashes,
    totalBytes,
  };
}

export function loadArticleContextPack(
  item: WorkItem,
  options: {
    runDirectory: string;
    workflowInstructions: string;
    workflowPackContractHash?: string;
    resultContractVersion?: string;
    resultContractFingerprint?: string;
    wikiRoot?: string;
    maxBytes?: number;
  },
): ArticleContextPack {
  if (
    options.maxBytes !== undefined
    && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)
  ) {
    throw blocked("Article context maximum must be a positive safe integer");
  }
  const payloadResult = articlePayloadSchema.safeParse(item.payload);
  if (!payloadResult.success) throw blocked("Article work item has an invalid payload");
  rawPathSegments(payloadResult.data.raw_relative_path);

  const manifestPath = immutableRunPath(
    options.runDirectory,
    "article-context.json",
    "Article context manifest",
  );
  const manifestContent = readImmutableRunFile(manifestPath, "Article context manifest");
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestContent.toString("utf8"));
  } catch {
    throw blocked("Article context manifest is invalid");
  }
  const manifestResult = contextManifestSchema.safeParse(manifestValue);
  if (!manifestResult.success) throw blocked("Article context manifest is invalid");
  const manifest = manifestResult.data;
  if (manifest.workflow_pack_contract_sha256 !== undefined) {
    if (
      options.workflowPackContractHash === undefined
      || manifest.workflow_pack_contract_sha256 !== options.workflowPackContractHash
      || options.resultContractVersion === undefined
      || manifest.result_contract_version !== options.resultContractVersion
      || options.resultContractFingerprint === undefined
      || manifest.result_contract_sha256 !== options.resultContractFingerprint
      || manifest.workflow_instructions === undefined
      || manifest.workflow_instructions_sha256 === undefined
      || manifest.prompt_sha256 === undefined
      || sha256(manifest.workflow_instructions) !== manifest.workflow_instructions_sha256
    ) {
      throw blocked("Article context workflow pack contract does not match the frozen context");
    }
  } else if (
    options.workflowPackContractHash !== undefined
    || options.resultContractVersion !== undefined
    || options.resultContractFingerprint !== undefined
  ) {
    throw blocked("Article context is missing the frozen workflow pack contract");
  }
  if (manifest.source_event_id !== item.source_event_id) {
    throw blocked("Article context source event does not match the work item");
  }
  if (
    new Set(manifest.selected_paths).size !== manifest.selected_paths.length
    || new Set(manifest.files.map((file) => file.path)).size !== manifest.files.length
    || new Set(manifest.files.map((file) => file.run_path)).size !== manifest.files.length
  ) {
    throw blocked("Article context manifest contains duplicate paths");
  }

  const files = manifest.files.map((file): ContextFile => {
    const snapshotPath = immutableRunPath(options.runDirectory, file.run_path, `Article context ${file.path}`);
    const content = readImmutableRunFile(snapshotPath, `Article context ${file.path}`);
    if (content.byteLength !== file.bytes) {
      throw blocked(`Article context ${file.path} byte count does not match the manifest`);
    }
    if (createHash("sha256").update(content).digest("hex") !== file.sha256) {
      throw blocked(`Article context ${file.path} hash does not match the manifest`);
    }
    return {
      path: file.path,
      content: content.toString("utf8"),
      bytes: file.bytes,
      sha256: file.sha256,
      runPath: file.run_path,
    };
  });
  const rawFile = files.find((file) => file.runPath === "article-context/raw.md");
  if (rawFile === undefined || rawFile.path !== payloadResult.data.raw_relative_path) {
    throw blocked("Article context raw snapshot does not match the work item");
  }
  const selectedByPath = new Map(files.map((file) => [file.path, file]));
  const selectedFiles: ContextFile[] = [];
  for (const path of manifest.selected_paths) {
    const file = selectedByPath.get(path);
    if (file === undefined || file === rawFile) {
      throw blocked("Article context selected paths do not match the manifest files");
    }
    selectedFiles.push(file);
  }
  if (files.length !== manifest.selected_paths.length + 1) {
    throw blocked("Article context manifest contains undeclared files");
  }

  const prompt = buildPrompt(
    item,
    rawFile,
    selectedFiles,
    manifest.workflow_instructions ?? options.workflowInstructions,
    options.wikiRoot ?? "",
  );
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  if (
    promptBytes !== manifest.total_bytes
    || (options.maxBytes !== undefined && promptBytes > options.maxBytes)
    || (manifest.prompt_sha256 !== undefined && sha256(prompt) !== manifest.prompt_sha256)
  ) {
    throw blocked("Article context prompt exceeds the stored byte maximum");
  }
  return {
    prompt,
    manifestPath,
    manifestSha256: sha256(manifestContent.toString("utf8")),
    selectedPaths: manifest.selected_paths,
    hashes: Object.fromEntries(selectedFiles.map((file) => [file.path, file.sha256])),
    totalBytes: manifest.total_bytes,
  };
}
