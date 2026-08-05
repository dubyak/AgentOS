import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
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
import { dirname, join, posix } from "node:path";

import { z } from "zod";

import { shouldAutoReady } from "../core/intake-policy.js";
import type { WorkItem } from "../core/schema.js";
import type { AgentRepository } from "../db/repository.js";

export const articleCaptureInputSchema = z.object({
  source_url: z.url().optional(),
  title: z.string().trim().min(1).optional(),
  raw_markdown: z.string().min(1),
  captured_at: z.iso.datetime().optional(),
  capture_channel: z.string().trim().min(1).default("openclaw"),
  requested_engine: z.enum(["codex", "claude", "fake"]).default("codex"),
});

export type ArticleCaptureInput = z.input<typeof articleCaptureInputSchema>;
type ParsedArticleCaptureInput = z.output<typeof articleCaptureInputSchema>;

interface CaptureMetadata {
  sourceEventId: string;
  capturedAt?: string;
}

interface LiteralArticleUrlParts {
  protocol: "http:" | "https:";
  hostname: string;
  port?: string;
  path: string;
  query: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalRawMarkdown(value: string): string {
  return `${value.replace(/\r\n?/g, "\n").replace(/\n+$/g, "")}\n`;
}

function literalArticleUrlParts(value: string): LiteralArticleUrlParts {
  if (/[\u0000-\u001f\u007f\\]/.test(value)) {
    throw new Error("Article URL must not contain ASCII controls or backslashes");
  }
  const match = value.match(
    /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(?:#.*)?$/s,
  );
  if (!match) throw new Error("Invalid article URL");
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Article URL must use HTTP(S)");
  }
  if (parsed.username !== "" || parsed.password !== "" || match[2]!.includes("@")) {
    throw new Error("Article URL must not contain credentials");
  }

  const authority = match[2]!;
  let hostname: string;
  let port: string | undefined;
  if (authority.startsWith("[")) {
    const closingBracket = authority.indexOf("]");
    if (closingBracket === -1) throw new Error("Invalid article URL");
    hostname = authority.slice(0, closingBracket + 1);
    const suffix = authority.slice(closingBracket + 1);
    if (suffix !== "") {
      if (!/^:\d+$/.test(suffix)) throw new Error("Invalid article URL");
      port = suffix.slice(1);
    }
  } else {
    const separator = authority.lastIndexOf(":");
    if (separator === -1) {
      hostname = authority;
    } else {
      hostname = authority.slice(0, separator);
      port = authority.slice(separator + 1);
      if (!/^\d+$/.test(port)) throw new Error("Invalid article URL");
    }
  }
  if (hostname === "") throw new Error("Invalid article URL");
  return {
    protocol: parsed.protocol,
    hostname,
    port,
    path: match[3]!,
    query: match[4] ?? "",
  };
}

export function normalizeArticleUrl(value: string): string {
  const parts = literalArticleUrlParts(value);
  const defaultPort = (parts.protocol === "http:" && Number(parts.port) === 80)
    || (parts.protocol === "https:" && Number(parts.port) === 443);
  const port = parts.port === undefined || defaultPort ? "" : `:${parts.port}`;
  return `${parts.protocol}//${parts.hostname.toLowerCase()}${port}${parts.path}${parts.query}`;
}

export function articleSourceEventId(input: ArticleCaptureInput): string {
  const parsed = articleCaptureInputSchema.parse(input);
  return parsed.source_url === undefined
    ? `content:${sha256(canonicalRawMarkdown(parsed.raw_markdown))}`
    : `url:${sha256(normalizeArticleUrl(parsed.source_url))}`;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "article";
}

function articleSlug(input: ParsedArticleCaptureInput, normalizedUrl?: string): string {
  if (normalizedUrl !== undefined) {
    const url = literalArticleUrlParts(normalizedUrl);
    const segments = url.path.split("/").filter(Boolean);
    const candidate = segments.at(-1) ?? url.hostname;
    try {
      return slugify(decodeURIComponent(candidate));
    } catch {
      return slugify(candidate);
    }
  }
  const heading = input.raw_markdown.match(/^#\s+(.+)$/m)?.[1];
  return slugify(heading ?? "article");
}

function captureMetadata(path: string): CaptureMetadata {
  const status = lstatSync(path);
  if (status.isSymbolicLink()) throw new Error("Article raw capture must not be a symlink");
  let descriptor: number | undefined;
  let markdown: string;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) {
      throw new Error("Article raw capture must be a regular file");
    }
    markdown = readFileSync(descriptor, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      throw new Error("Article raw capture must not be a symlink");
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (frontmatter === undefined) throw new Error("Article raw capture is missing frontmatter");
  const sourceMatch = frontmatter.match(/^source_event_id:\s*(.+)$/m);
  if (!sourceMatch) throw new Error("Article raw capture is missing source_event_id");
  const capturedMatch = frontmatter.match(/^captured_at:\s*(.+)$/m);
  try {
    return {
      sourceEventId: JSON.parse(sourceMatch[1]!) as string,
      capturedAt: capturedMatch ? JSON.parse(capturedMatch[1]!) as string : undefined,
    };
  } catch {
    throw new Error("Article raw capture has invalid frontmatter");
  }
}

function requireMatchingCapture(path: string, sourceEventId: string): CaptureMetadata {
  const metadata = captureMetadata(path);
  if (metadata.sourceEventId !== sourceEventId) {
    throw new Error("Article raw short hash collision");
  }
  return metadata;
}

function renderRawCapture(
  input: ParsedArticleCaptureInput,
  normalizedUrl: string | undefined,
  sourceEventId: string,
  capturedAt: string,
): string {
  return [
    "---",
    `source_url: ${normalizedUrl === undefined ? "null" : JSON.stringify(normalizedUrl)}`,
    `captured_at: ${JSON.stringify(capturedAt)}`,
    'capture_adapter: "openclaw"',
    `source_event_id: ${JSON.stringify(sourceEventId)}`,
    `title: ${input.title === undefined ? "null" : JSON.stringify(input.title)}`,
    "---",
    "",
    canonicalRawMarkdown(input.raw_markdown),
  ].join("\n");
}

function syncDirectory(path: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isDirectory()) {
      throw new Error("Article capture directory must be a directory");
    }
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function writeCaptureOnce(
  path: string,
  content: string,
  sourceEventId: string,
  syncDirectoryMetadata: (path: string) => void,
): CaptureMetadata {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const parent = dirname(path);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    try {
      linkSync(temporaryPath, path);
      syncDirectoryMetadata(parent);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    return requireMatchingCapture(path, sourceEventId);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    let removed = false;
    try {
      unlinkSync(temporaryPath);
      removed = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (removed) syncDirectoryMetadata(parent);
  }
}

function fallbackTitle(input: ParsedArticleCaptureInput, normalizedUrl?: string): string {
  if (input.title !== undefined) return input.title;
  const heading = input.raw_markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;
  return normalizedUrl === undefined
    ? "Captured article"
    : literalArticleUrlParts(normalizedUrl).hostname;
}

function requireDirectoryWithoutSymlinks(path: string): void {
  const status = lstatSync(path);
  if (status.isSymbolicLink()) throw new Error("Article capture path must not contain a symlink");
  if (!status.isDirectory()) throw new Error("Article capture path must contain only directories");
}

function ensureRawDirectory(
  vaultRoot: string,
  syncDirectoryMetadata: (path: string) => void,
): string {
  requireDirectoryWithoutSymlinks(vaultRoot);
  let current = vaultRoot;
  for (const segment of ["Research", "karpathy-llm-wiki", "raw"]) {
    const parent = current;
    current = join(current, segment);
    let created = false;
    try {
      mkdirSync(current, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    requireDirectoryWithoutSymlinks(current);
    if (created) {
      syncDirectoryMetadata(current);
      syncDirectoryMetadata(parent);
    }
  }
  return current;
}

export function captureArticle(
  repository: AgentRepository,
  input: unknown,
  options: {
    vaultRoot: string;
    now?: Date;
    syncDirectory?: (path: string) => void;
  },
): WorkItem {
  const parsed = articleCaptureInputSchema.parse(input);
  const normalizedUrl = parsed.source_url === undefined
    ? undefined
    : normalizeArticleUrl(parsed.source_url);
  const sourceEventId = articleSourceEventId(parsed);
  const digest = sourceEventId.slice(sourceEventId.indexOf(":") + 1);
  const shortHash = digest.slice(0, 12);
  const syncDirectoryMetadata = options.syncDirectory ?? syncDirectory;
  const rawDirectory = ensureRawDirectory(options.vaultRoot, syncDirectoryMetadata);

  const existingNames = readdirSync(rawDirectory)
    .filter((name) => name.endsWith(`--${shortHash}.md`));
  if (existingNames.length > 1) throw new Error("Article raw short hash collision");

  const defaultName = `${articleSlug(parsed, normalizedUrl)}--${shortHash}.md`;
  const rawName = existingNames[0] ?? defaultName;
  const rawPath = join(rawDirectory, rawName);
  const requestedCapturedAt = parsed.captured_at ?? (options.now ?? new Date()).toISOString();
  const metadata = existingNames.length === 1
    ? requireMatchingCapture(rawPath, sourceEventId)
    : writeCaptureOnce(
      rawPath,
      renderRawCapture(parsed, normalizedUrl, sourceEventId, requestedCapturedAt),
      sourceEventId,
      syncDirectoryMetadata,
    );
  const capturedAt = metadata.capturedAt ?? requestedCapturedAt;
  const rawRelativePath = posix.join(
    "Research",
    "karpathy-llm-wiki",
    "raw",
    rawName,
  );
  const envelope = {
    source: "openclaw_article",
    source_event_id: sourceEventId,
    title: fallbackTitle(parsed, normalizedUrl),
    workflow: "article" as const,
    payload: {
      raw_relative_path: rawRelativePath,
      ...(normalizedUrl === undefined ? {} : { canonical_url: normalizedUrl }),
      captured_at: capturedAt,
      capture_channel: parsed.capture_channel,
    },
    ...(normalizedUrl === undefined ? {} : { source_url: normalizedUrl }),
    requested_engine: parsed.requested_engine,
    classification: "internal" as const,
    project: "personal-knowledge",
  };
  const item = repository.ingest(envelope);
  return item.state === "inbox" && shouldAutoReady(envelope)
    ? repository.transition(item.id, "ready")
    : item;
}
