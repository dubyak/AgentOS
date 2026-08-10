import { createHash, randomUUID } from "node:crypto";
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
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";

import { trustedWikiRoot } from "../config.js";
import type { ArticlePublicationManifest } from "./manifest.js";

export interface PublishedArticleFile {
  vaultRelativePath: string;
  sha256: string;
  bytes: number;
  snapshotPath: string;
  outcome: "written" | "already_current";
}

export class ArticlePublicationBlockedError extends Error {
  constructor(message: string, readonly published: readonly PublishedArticleFile[] = []) {
    super(message);
    this.name = "ArticlePublicationBlockedError";
  }
}

interface PublishedContent {
  content: string;
  outcome: PublishedArticleFile["outcome"];
  postCommitError?: unknown;
}

const CONTROL_CHARACTER = /\p{Cc}/u;

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function blocked(message: string): ArticlePublicationBlockedError {
  return new ArticlePublicationBlockedError(message);
}

function validateRelativeWritePath(path: string): string {
  if (CONTROL_CHARACTER.test(path)) throw blocked("Publication path contains a control character");
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\\")) {
    throw blocked("Publication paths must be relative POSIX paths");
  }
  if (path.split("/").includes("..")) throw blocked("Publication path contains traversal");
  const normalized = posix.normalize(path);
  if (normalized !== path) throw blocked("Publication path must use normalized POSIX form");
  if (
    normalized === "raw"
    || normalized.startsWith("raw/")
    || normalized === "log.md"
    || normalized === "Research/articles"
    || normalized.startsWith("Research/articles/")
  ) {
    throw blocked(`Publication path is reserved: ${path}`);
  }
  if (
    normalized !== "index.md"
    && normalized !== "wiki/overview.md"
    && !(normalized.startsWith("wiki/") && normalized.endsWith(".md"))
  ) {
    throw blocked(`Publication path is not allowed: ${path}`);
  }
  return normalized;
}

function requireRealDirectory(path: string, label: string): string {
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!status.isDirectory()) throw blocked(`${label} must be a directory`);
    return realpathSync(path);
  } catch (error) {
    if (error instanceof ArticlePublicationBlockedError) throw error;
    throw blocked(`${label} is missing or unavailable`);
  }
}

function isBeneath(root: string, path: string): boolean {
  return path.startsWith(`${root}${sep}`);
}

function destinationPath(root: string, relativePath: string): string {
  const destination = resolve(root, ...relativePath.split("/"));
  if (!isBeneath(root, destination)) throw blocked("Publication destination escapes its trusted root");
  return destination;
}

function validateExistingPathChain(root: string, relativePath: string): void {
  const components = relativePath.split("/");
  let current = root;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    let status;
    try {
      status = lstatSync(current);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw blocked("Snapshot path is unavailable");
    }
    if (status.isSymbolicLink()) throw blocked("Snapshot path must not contain symlinks");
    if (index < components.length - 1 && !status.isDirectory()) {
      throw blocked("Snapshot parent must be a directory");
    }
    const real = realpathSync(current);
    if (!isBeneath(root, real)) throw blocked("Snapshot path escapes the run directory");
  }
}

function requireSafeDirectory(path: string, root: string): void {
  const status = lstatSync(path);
  if (status.isSymbolicLink()) throw blocked("Publication directory must not be a symlink");
  if (!status.isDirectory()) throw blocked("Publication parent must be a directory");
  const real = realpathSync(path);
  if (real !== root && !isBeneath(root, real)) {
    throw blocked("Publication directory escapes the wiki root");
  }
}

function ensureSafeParent(root: string, relativePath: string): string {
  const components = posix.dirname(relativePath).split("/").filter((part) => part !== ".");
  let current = root;
  for (const component of components) {
    current = join(current, component);
    try {
      requireSafeDirectory(current, root);
    } catch (error) {
      if (!(error instanceof Error) || errorCode(error) !== "ENOENT") {
        if (error instanceof ArticlePublicationBlockedError) throw error;
      }
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (errorCode(mkdirError) !== "EEXIST") {
          throw blocked("Publication parent directory could not be created");
        }
      }
      try {
        requireSafeDirectory(current, root);
      } catch (directoryError) {
        if (directoryError instanceof ArticlePublicationBlockedError) throw directoryError;
        throw blocked("Publication parent directory is unavailable");
      }
    }
  }
  return dirname(destinationPath(root, relativePath));
}

function readRegularFile(path: string, label: string): string | undefined {
  let descriptor: number | undefined;
  try {
    const status = lstatSync(path);
    if (status.isSymbolicLink()) throw blocked(`${label} must not be a symlink`);
    if (!status.isFile()) throw blocked(`${label} must be a regular file`);
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) throw blocked(`${label} must be a regular file`);
    return readFileSync(descriptor, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    if (errorCode(error) === "ELOOP") throw blocked(`${label} must not be a symlink`);
    if (error instanceof ArticlePublicationBlockedError) throw error;
    throw blocked(`${label} is unavailable`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function fsyncDirectory(path: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isDirectory()) throw blocked("Publication parent is not a directory");
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function writeAtomic(
  destination: string,
  parent: string,
  content: string,
  expectedLiveHash: string | null,
): unknown | undefined {
  const temporaryPath = join(parent, `.${posix.basename(destination)}.agentos-${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;

    const live = readRegularFile(destination, "Publication destination");
    if (expectedLiveHash === null) {
      if (live !== undefined) throw blocked("New publication destination appeared before commit");
    } else if (live === undefined || sha256(live) !== expectedLiveHash) {
      throw blocked("Publication destination changed before commit");
    }

    renameSync(temporaryPath, destination);
    try {
      fsyncDirectory(parent);
    } catch (error) {
      return error;
    }
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporaryPath, { force: true });
  }
}

function publishWrite(
  write: ArticlePublicationManifest["writes"][number],
  context: { hashes: Readonly<Record<string, string>> },
  wikiRoot: string,
): PublishedContent {
  const parent = ensureSafeParent(wikiRoot, write.path);
  const destination = destinationPath(wikiRoot, write.path);
  const current = readRegularFile(destination, "Publication destination");
  const desiredHash = sha256(write.content);
  if (current !== undefined && sha256(current) === desiredHash) {
    return { content: current, outcome: "already_current" };
  }

  if (current === undefined) {
    if (write.expected_sha256 !== null) {
      throw blocked("Replacement publication destination is missing");
    }
    const postCommitError = writeAtomic(destination, parent, write.content, null);
    return { content: write.content, outcome: "written", postCommitError };
  }

  if (write.expected_sha256 === null) {
    throw blocked("New publication destination already exists");
  }
  const stagedHash = context.hashes[write.path];
  const currentHash = sha256(current);
  if (stagedHash === undefined || stagedHash !== write.expected_sha256 || currentHash !== stagedHash) {
    throw blocked("Publication destination does not match the staged expected hash");
  }
  const postCommitError = writeAtomic(destination, parent, write.content, currentHash);
  return { content: write.content, outcome: "written", postCommitError };
}

function logBlock(manifest: ArticlePublicationManifest, existing: string): string {
  const separator = existing.length === 0
    ? ""
    : existing.endsWith("\n\n")
      ? ""
      : existing.endsWith("\n")
        ? "\n"
        : "\n\n";
  const date = new Date().toISOString().slice(0, 10);
  const title = manifest.summary.replace(/\s+/g, " ").trim();
  return [
    `${separator}## [${date}] ingest | ${title}`,
    "",
    manifest.log_entry,
    "",
    `<!-- agentos-source:${manifest.source_event_id} -->`,
    "",
  ].join("\n");
}

function publishLog(manifest: ArticlePublicationManifest, wikiRoot: string): PublishedContent {
  const path = join(wikiRoot, "log.md");
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    if (!fstatSync(descriptor).isFile()) throw blocked("Article log must be a regular file");
    const existing = readFileSync(descriptor, "utf8");
    const marker = `<!-- agentos-source:${manifest.source_event_id} -->`;
    if (existing.includes(marker)) {
      return { content: existing, outcome: "already_current" };
    }
    const appended = logBlock(manifest, existing);
    writeFileSync(descriptor, appended, "utf8");
    let postCommitError: unknown;
    try {
      fsyncSync(descriptor);
    } catch (error) {
      postCommitError = error;
    }
    try {
      fsyncDirectory(wikiRoot);
    } catch (error) {
      postCommitError ??= error;
    }
    return { content: `${existing}${appended}`, outcome: "written", postCommitError };
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw blocked("Article log must not be a symlink");
    if (error instanceof ArticlePublicationBlockedError) throw error;
    throw blocked("Article log is unavailable");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function snapshotContent(
  runRoot: string,
  relativePath: string,
  content: string,
): string {
  const snapshotRelativePath = posix.join("published", relativePath);
  ensureSafeParent(runRoot, snapshotRelativePath);
  const snapshotPath = destinationPath(runRoot, snapshotRelativePath);
  const existing = readRegularFile(snapshotPath, "Published snapshot");
  if (existing !== undefined) {
    if (existing !== content) throw blocked("Published snapshot already exists with different content");
    chmodSync(snapshotPath, 0o400);
    return snapshotPath;
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      snapshotPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o400,
    );
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  chmodSync(snapshotPath, 0o400);
  return snapshotPath;
}

function asBlocked(error: unknown, published: readonly PublishedArticleFile[]): ArticlePublicationBlockedError {
  const message = error instanceof Error ? error.message : "Article publication failed";
  return new ArticlePublicationBlockedError(message, [...published]);
}

export function publishArticleManifest(
  manifest: ArticlePublicationManifest,
  context: { hashes: Readonly<Record<string, string>> },
  options: {
    vaultRoot: string;
    wikiRoot: string;
    runDirectory: string;
    signal: AbortSignal;
    assertActive(): void;
    onEvent(type: string, data: unknown): void;
    onPublished(file: PublishedArticleFile): void;
  },
): readonly PublishedArticleFile[] {
  const published: PublishedArticleFile[] = [];
  try {
    const wikiRoot = trustedWikiRoot(options.vaultRoot, options.wikiRoot);
    const runRoot = requireRealDirectory(options.runDirectory, "Run directory");
    if (
      manifest.summary.includes("<!-- agentos-source:")
      || manifest.log_entry.includes("<!-- agentos-source:")
    ) {
      throw blocked("Article publication text contains reserved source-marker syntax");
    }
    const paths = manifest.writes.map((write) => validateRelativeWritePath(write.path));
    if (new Set(paths).size !== paths.length) throw blocked("Publication paths must be unique");
    const writes = manifest.writes.map((write, index) => ({ ...write, path: paths[index]! }));
    for (const relativePath of [...paths, "log.md"]) {
      validateExistingPathChain(runRoot, posix.join("published", relativePath));
    }

    options.onEvent("obsidian.publish_started", {
      source_event_id: manifest.source_event_id,
      file_count: writes.length + 1,
    });

    const record = (
      relativePath: string,
      result: PublishedContent,
    ): void => {
      const snapshotPath = join(options.runDirectory, "published", ...relativePath.split("/"));
      const file: PublishedArticleFile = {
        vaultRelativePath: relativePath,
        sha256: sha256(result.content),
        bytes: Buffer.byteLength(result.content, "utf8"),
        snapshotPath,
        outcome: result.outcome,
      };
      published.push(file);
      let postCommitError = result.postCommitError;
      try {
        snapshotContent(runRoot, relativePath, result.content);
      } catch (error) {
        postCommitError ??= error;
      }
      try {
        options.onPublished(file);
      } catch (error) {
        postCommitError ??= error;
      }
      try {
        options.onEvent("obsidian.file_published", {
          source_event_id: manifest.source_event_id,
          vault_relative_path: file.vaultRelativePath,
          sha256: file.sha256,
          bytes: file.bytes,
          outcome: file.outcome,
        });
      } catch (error) {
        postCommitError ??= error;
      }
      if (postCommitError !== undefined) throw postCommitError;
    };

    for (const write of writes) {
      if (options.signal.aborted) throw blocked("Article publication was aborted");
      options.assertActive();
      record(write.path, publishWrite(write, context, wikiRoot));
    }
    if (options.signal.aborted) throw blocked("Article publication was aborted");
    options.assertActive();
    record("log.md", publishLog(manifest, wikiRoot));
    return published;
  } catch (error) {
    throw asBlocked(error, published);
  }
}
