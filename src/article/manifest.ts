import { createHash } from "node:crypto";
import { isAbsolute, posix, win32 } from "node:path";

import { z } from "zod";

export const ARTICLE_MANIFEST_START = "<agentos-publication-manifest>";
export const ARTICLE_MANIFEST_END = "</agentos-publication-manifest>";
export const ARTICLE_RESULT_CONTRACT_VERSION = "article-publication-manifest@1";

export const articlePublicationManifestSchema = z.strictObject({
  source_event_id: z.string().regex(/^(url|content):[0-9a-f]{64}$/),
  summary: z.string().trim().min(1).max(2_000),
  writes: z.array(z.strictObject({
    path: z.string().min(1),
    mode: z.literal("create_or_replace"),
    expected_sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    content: z.string().max(1_000_000),
  })).max(32),
  log_entry: z.string().trim().min(1).max(4_000),
});

export type ArticlePublicationManifest = z.infer<typeof articlePublicationManifestSchema>;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export const ARTICLE_RESULT_CONTRACT_DESCRIPTOR = deepFreeze({
  version: ARTICLE_RESULT_CONTRACT_VERSION,
  runtimeSchema: z.toJSONSchema(articlePublicationManifestSchema),
  grammar: {
    startDelimiter: ARTICLE_MANIFEST_START,
    endDelimiter: ARTICLE_MANIFEST_END,
    orderedExactlyOnce: true,
    surroundingReviewProse: true,
  },
  bindings: {
    sourceEventId: "exact",
    paths: "relative POSIX index.md|wiki/overview.md|wiki/**/*.md without controls or traversal",
    requiredWrites: ["exactly one required source page", "exactly one index.md"],
    uniqueWritePaths: true,
  },
});
export const ARTICLE_RESULT_CONTRACT_FINGERPRINT = createHash("sha256")
  .update(JSON.stringify(ARTICLE_RESULT_CONTRACT_DESCRIPTOR))
  .digest("hex");

export interface ParsedArticleAgentOutput {
  prose: string;
  manifest: ArticlePublicationManifest;
}

const CONTROL_CHARACTER = /\p{Cc}/u;

function delimiterIndexes(output: string, delimiter: string): number[] {
  const indexes: number[] = [];
  let offset = 0;
  while (offset <= output.length - delimiter.length) {
    const index = output.indexOf(delimiter, offset);
    if (index === -1) break;
    indexes.push(index);
    offset = index + delimiter.length;
  }
  return indexes;
}

function validateWritePath(path: string): string {
  if (CONTROL_CHARACTER.test(path)) {
    throw new Error("Article publication path contains a control character");
  }
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\\")) {
    throw new Error("Article publication paths must be relative POSIX paths");
  }
  const segments = path.split("/");
  if (segments.includes("..")) {
    throw new Error("Article publication paths must not contain traversal");
  }

  const normalized = posix.normalize(path);
  const allowed = normalized === "index.md"
    || normalized === "wiki/overview.md"
    || (normalized.startsWith("wiki/") && normalized.endsWith(".md"));
  if (!allowed) {
    throw new Error(`Article publication path is not allowed: ${path}`);
  }
  return normalized;
}

function validateManifestBindings(
  manifest: ArticlePublicationManifest,
  expectedSourceEventId: string,
  requiredSourcePath: string,
): ArticlePublicationManifest {
  if (manifest.source_event_id !== expectedSourceEventId) {
    throw new Error("Article publication source event does not match the captured source");
  }

  const normalizedRequiredSourcePath = validateWritePath(requiredSourcePath);
  const seenPaths = new Set<string>();
  const writes = manifest.writes.map((write) => {
    const path = validateWritePath(write.path);
    if (seenPaths.has(path)) {
      throw new Error(`Article publication manifest contains duplicate path: ${path}`);
    }
    seenPaths.add(path);
    return { ...write, path };
  });

  const sourceWrites = writes.filter((write) => write.path === normalizedRequiredSourcePath);
  if (sourceWrites.length !== 1) {
    throw new Error("Article publication manifest must contain exactly one required source-page write");
  }
  const indexWrites = writes.filter((write) => write.path === "index.md");
  if (indexWrites.length !== 1) {
    throw new Error("Article publication manifest must contain exactly one index write");
  }

  return { ...manifest, writes };
}

export function parseArticleAgentOutput(
  output: string,
  expectedSourceEventId: string,
  requiredSourcePath: string,
): ParsedArticleAgentOutput {
  const starts = delimiterIndexes(output, ARTICLE_MANIFEST_START);
  const ends = delimiterIndexes(output, ARTICLE_MANIFEST_END);
  if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) {
    throw new Error("Article agent output must contain exactly one ordered publication manifest block");
  }

  const manifestText = output
    .slice(starts[0] + ARTICLE_MANIFEST_START.length, ends[0])
    .trim();
  let value: unknown;
  try {
    value = JSON.parse(manifestText);
  } catch {
    throw new Error("Article publication manifest is not valid JSON");
  }

  const manifest = validateManifestBindings(
    articlePublicationManifestSchema.parse(value),
    expectedSourceEventId,
    requiredSourcePath,
  );
  const prose = [
    output.slice(0, starts[0]).trim(),
    output.slice(ends[0] + ARTICLE_MANIFEST_END.length).trim(),
  ].filter((section) => section.length > 0).join("\n\n");
  return { prose, manifest };
}

export function parseArticleAgentOutputForContract(
  resultContractVersion: string,
  resultContractFingerprint: string,
  output: string,
  expectedSourceEventId: string,
  requiredSourcePath: string,
): ParsedArticleAgentOutput {
  if (
    resultContractVersion !== ARTICLE_RESULT_CONTRACT_VERSION
    || resultContractFingerprint !== ARTICLE_RESULT_CONTRACT_FINGERPRINT
  ) {
    throw new Error(`Unknown Article semantic result contract: ${resultContractVersion}`);
  }
  return parseArticleAgentOutput(output, expectedSourceEventId, requiredSourcePath);
}

export function articleManifestInstructions(
  expectedSourceEventId: string,
  requiredSourcePath: string,
): string {
  return [
    "Return exactly one JSON object and no surrounding prose.",
    'For completion, use {"status":"completed","output":"<article result>","artifacts":[]}.',
    'For blocking input, use {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}.',
    'For failure, use {"status":"failed","error":"<error>","retryable":false}.',
    "Inside the completed output string, include human-readable review prose followed by exactly one JSON publication manifest block.",
    `Open the block with ${ARTICLE_MANIFEST_START} and close it with ${ARTICLE_MANIFEST_END}.`,
    "Do not wrap the JSON in a Markdown code fence and do not emit another manifest block.",
    `Set source_event_id exactly to ${JSON.stringify(expectedSourceEventId)}.`,
    "The manifest must contain only source_event_id, summary, writes, and log_entry.",
    "Each write must contain only path, mode, expected_sha256, and content; mode must be create_or_replace.",
    `Include exactly one write to the required source page ${JSON.stringify(requiredSourcePath)} and exactly one write to index.md.`,
    "Use only index.md, wiki/overview.md, or Markdown paths beneath wiki/; never write raw/, log.md, or Research/articles/.",
    "The required source page must include a raw-relative citation to the immutable captured article.",
    "Place nearby citations beside durable claims so their provenance remains clear.",
    "Preserve uncertainty from the source instead of strengthening tentative claims.",
    "Update existing concept, entity, or question pages only when materially supported by the captured source.",
    "Update wiki/overview.md only when the top-level synthesis changes.",
    "Put the non-empty journal text in log_entry outside writes; do not propose a log.md write.",
    "Use null expected_sha256 for a new file and the supplied lowercase SHA-256 when replacing an existing file.",
  ].join("\n");
}
