import { describe, expect, it } from "vitest";

import {
  ARTICLE_MANIFEST_END,
  ARTICLE_MANIFEST_START,
  articleManifestInstructions,
  parseArticleAgentOutput,
} from "../src/article/manifest.js";

const SOURCE_EVENT_ID = `url:${"a".repeat(64)}`;
const SOURCE_PATH = "wiki/sources/article--aaaaaaaaaaaa.md";

function publicationManifest(overrides: Record<string, unknown> = {}) {
  return {
    source_event_id: SOURCE_EVENT_ID,
    summary: "Added source",
    writes: [
      {
        path: SOURCE_PATH,
        mode: "create_or_replace",
        expected_sha256: null,
        content: "# Article\n\nRaw: `../../raw/article--aaaaaaaaaaaa.md`\n",
      },
      {
        path: "index.md",
        mode: "create_or_replace",
        expected_sha256: "b".repeat(64),
        content: "# Index\n\n- [Article](wiki/sources/article--aaaaaaaaaaaa.md)\n",
      },
    ],
    log_entry: "2026-08-05 — Added source.",
    ...overrides,
  };
}

function agentOutput(manifest: unknown, prose = "Summary for review"): string {
  return `${prose}\n${ARTICLE_MANIFEST_START}\n${JSON.stringify(manifest)}\n${ARTICLE_MANIFEST_END}`;
}

function parse(manifest: unknown) {
  return parseArticleAgentOutput(agentOutput(manifest), SOURCE_EVENT_ID, SOURCE_PATH);
}

describe("article publication manifest", () => {
  it("parses one delimited manifest and returns the human-readable prose", () => {
    expect(parseArticleAgentOutput(
      agentOutput(publicationManifest()),
      SOURCE_EVENT_ID,
      SOURCE_PATH,
    )).toMatchObject({
      prose: "Summary for review",
      manifest: {
        source_event_id: SOURCE_EVENT_ID,
        summary: "Added source",
        writes: expect.any(Array),
      },
    });
  });

  it("rejects missing, duplicated, and out-of-order delimiters", () => {
    const json = JSON.stringify(publicationManifest());
    for (const output of [
      json,
      `${json}\n${ARTICLE_MANIFEST_END}`,
      `${ARTICLE_MANIFEST_START}\n${json}`,
      `${ARTICLE_MANIFEST_START}\n${ARTICLE_MANIFEST_START}\n${json}\n${ARTICLE_MANIFEST_END}`,
      `${ARTICLE_MANIFEST_START}\n${json}\n${ARTICLE_MANIFEST_END}\n${ARTICLE_MANIFEST_END}`,
      `${ARTICLE_MANIFEST_END}\n${json}\n${ARTICLE_MANIFEST_START}`,
    ]) {
      expect(() => parseArticleAgentOutput(output, SOURCE_EVENT_ID, SOURCE_PATH)).toThrow();
    }
  });

  it("rejects invalid JSON and extra manifest or write keys", () => {
    expect(() => parseArticleAgentOutput(
      `${ARTICLE_MANIFEST_START}\n{\n${ARTICLE_MANIFEST_END}`,
      SOURCE_EVENT_ID,
      SOURCE_PATH,
    )).toThrow();
    expect(() => parse(publicationManifest({ unexpected: true }))).toThrow();

    const manifest = publicationManifest();
    manifest.writes[0] = {
      ...manifest.writes[0],
      unexpected: true,
    } as unknown as typeof manifest.writes[0];
    expect(() => parse(manifest)).toThrow();
  });

  it("rejects absolute, traversal, non-Markdown, forbidden, and controlled paths", () => {
    for (const path of [
      "/wiki/concepts/topic.md",
      "C:\\wiki\\concepts\\topic.md",
      "../index.md",
      "wiki/concepts/../../index.md",
      "wiki/concepts/topic.txt",
      "raw/article.md",
      "log.md",
      "Research/articles/article.md",
      "wiki/concepts/topic\u0000.md",
      "wiki/concepts/topic\u0085.md",
    ]) {
      const manifest = publicationManifest();
      manifest.writes.push({
        path,
        mode: "create_or_replace",
        expected_sha256: null,
        content: "# Topic\n",
      });
      expect(() => parse(manifest), path).toThrow();
    }
  });

  it("rejects duplicate normalized write paths", () => {
    const manifest = publicationManifest();
    manifest.writes.push(
      {
        path: "wiki/concepts/topic.md",
        mode: "create_or_replace",
        expected_sha256: null,
        content: "# Topic\n",
      },
      {
        path: "wiki/concepts/./topic.md",
        mode: "create_or_replace",
        expected_sha256: null,
        content: "# Duplicate\n",
      },
    );

    expect(() => parse(manifest)).toThrow(/duplicate/i);
  });

  it("rejects malformed expected hashes", () => {
    for (const expected_sha256 of ["b".repeat(63), "B".repeat(64), "not-a-hash"]) {
      const manifest = publicationManifest();
      manifest.writes[1] = { ...manifest.writes[1], expected_sha256 };
      expect(() => parse(manifest)).toThrow();
    }
  });

  it("binds the manifest to the expected captured source", () => {
    expect(() => parse(publicationManifest({
      source_event_id: `content:${"c".repeat(64)}`,
    }))).toThrow(/source event/i);
  });

  it("requires exactly one source-page write and one index write", () => {
    const missingSource = publicationManifest();
    missingSource.writes = missingSource.writes.filter((write) => write.path !== SOURCE_PATH);
    expect(() => parse(missingSource)).toThrow(/source/i);

    const missingIndex = publicationManifest();
    missingIndex.writes = missingIndex.writes.filter((write) => write.path !== "index.md");
    expect(() => parse(missingIndex)).toThrow(/index/i);

    const duplicateSource = publicationManifest();
    duplicateSource.writes.push({ ...duplicateSource.writes[0] });
    expect(() => parse(duplicateSource)).toThrow();
  });

  it("rejects empty log entries and oversized write content", () => {
    expect(() => parse(publicationManifest({ log_entry: "   " }))).toThrow();

    const manifest = publicationManifest();
    manifest.writes[0] = { ...manifest.writes[0], content: "x".repeat(1_000_001) };
    expect(() => parse(manifest)).toThrow();
  });

  it("generates source-bound instructions for safe, cited knowledge updates", () => {
    const instructions = articleManifestInstructions(SOURCE_EVENT_ID, SOURCE_PATH);

    expect(instructions).toContain("Return exactly one JSON object and no surrounding prose.");
    expect(instructions).toContain('{"status":"completed","output":"<article result>","artifacts":[]}');
    expect(instructions).toContain('{"status":"needs_input"');
    expect(instructions).toContain('{"status":"failed"');
    expect(instructions).toContain(ARTICLE_MANIFEST_START);
    expect(instructions).toContain(ARTICLE_MANIFEST_END);
    expect(instructions).toContain(SOURCE_EVENT_ID);
    expect(instructions).toContain(SOURCE_PATH);
    expect(instructions).toMatch(/raw-relative citation/i);
    expect(instructions).toMatch(/nearby citations/i);
    expect(instructions).toMatch(/preserve uncertainty/i);
    expect(instructions).toMatch(/materially supported/i);
    expect(instructions).toMatch(/overview.*top-level synthesis/i);
    expect(instructions).toMatch(/log_entry.*outside.*writes/is);
  });
});
