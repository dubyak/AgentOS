import { z } from "zod";

import { redactForPersistence } from "../core/redaction.js";

const MAX_TITLE_BYTES = 1_000;
const MAX_MARKDOWN_BYTES = 512_000;
const MAX_SOURCE_ID_BYTES = 128;
const MAX_SOURCE_TITLE_BYTES = 2_000;
const MAX_SOURCE_URL_BYTES = 8_000;
const MAX_SOURCES = 100;
const MAX_SOURCES_JSON_BYTES = 256_000;
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CITATION = /\[source:([A-Za-z0-9][A-Za-z0-9._-]{0,127})\]/g;

const sourceSchema = z.strictObject({
  id: z.string().trim().min(1),
  url: z.string().trim().min(1),
  title: z.string().trim().min(1),
});

const reportSchema = z.strictObject({
  title: z.string().trim().min(1),
  markdown: z.string().trim().min(1),
  sources: z.array(sourceSchema).min(1).max(MAX_SOURCES),
});

export interface ResearchSource {
  readonly id: string;
  readonly url: string;
  readonly title: string;
}

export interface ResearchReport {
  readonly title: string;
  readonly markdown: string;
  readonly sources: readonly ResearchSource[];
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function canonicalUrl(value: string): string {
  if (value.includes("\\") || /[\0-\x1f\x7f]/.test(value)) {
    throw new Error("source URL must use HTTP(S)");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("source URL must use HTTP(S)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("source URL must use HTTP(S)");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("source URL must not contain credentials");
  }
  return parsed.href;
}

function containsSensitiveData(value: unknown, sensitiveValues: readonly string[]): boolean {
  if (JSON.stringify(redactForPersistence(value, sensitiveValues)) !== JSON.stringify(value)) return true;
  return JSON.stringify(value).includes("[REDACTED]");
}

export function researchReportMarkdown(report: ResearchReport): string {
  return `# ${report.title}\n\n${report.markdown}\n`;
}

export function researchSourcesJson(report: ResearchReport): string {
  return `${JSON.stringify({ sources: report.sources }, null, 2)}\n`;
}

export function parseResearchResult(
  output: string,
  sensitiveValues: readonly string[] = [],
): ResearchReport {
  try {
    const parsed = reportSchema.parse(JSON.parse(output));
    if (containsSensitiveData(parsed, sensitiveValues)) {
      throw new Error("output contains sensitive data");
    }
    if (bytes(parsed.title) > MAX_TITLE_BYTES || bytes(parsed.markdown) > MAX_MARKDOWN_BYTES) {
      throw new Error("report data exceeds the stored limit");
    }
    const sources = parsed.sources.map((source): ResearchSource => {
      if (!SOURCE_ID.test(source.id) || bytes(source.id) > MAX_SOURCE_ID_BYTES) {
        throw new Error("source ID is invalid");
      }
      const url = canonicalUrl(source.url);
      if (bytes(source.title) > MAX_SOURCE_TITLE_BYTES || bytes(url) > MAX_SOURCE_URL_BYTES) {
        throw new Error("source data exceeds the stored limit");
      }
      return Object.freeze({
        id: source.id,
        url,
        title: source.title,
      });
    });
    if (new Set(sources.map(({ id }) => id)).size !== sources.length) {
      throw new Error("source IDs must be unique");
    }
    const citedIds = [...parsed.markdown.matchAll(CITATION)].map((match) => match[1]!);
    if (citedIds.length === 0) throw new Error("report must contain citations");
    const declaredIds = new Set(sources.map(({ id }) => id));
    if (citedIds.some((id) => !declaredIds.has(id))) {
      throw new Error("citation references an unknown source ID");
    }
    const citedSet = new Set(citedIds);
    if (sources.some(({ id }) => !citedSet.has(id))) {
      throw new Error("every source must be cited");
    }
    const report = Object.freeze({
      title: parsed.title,
      markdown: parsed.markdown,
      sources: Object.freeze(sources),
    });
    if (bytes(researchSourcesJson(report)) > MAX_SOURCES_JSON_BYTES) {
      throw new Error("source data exceeds the stored limit");
    }
    return report;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Research result protocol error: ${message}`);
  }
}
