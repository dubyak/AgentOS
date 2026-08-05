import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  articleSourceEventId,
  captureArticle,
  normalizeArticleUrl,
} from "../src/article/capture.js";
import { knowledgePaths } from "../src/config.js";
import { shouldAutoReady } from "../src/core/intake-policy.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function temporaryRepository() {
  const root = mkdtempSync(join(tmpdir(), "agentos-article-capture-"));
  const vaultRoot = join(root, "vault");
  mkdirSync(vaultRoot);
  const database = openDatabase(join(root, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { repository: new AgentRepository(database), vaultRoot };
}

describe("article capture identity", () => {
  it("normalizes HTTP article URLs without changing their path or query", () => {
    expect(normalizeArticleUrl("HTTPS://Example.COM:443/a?b=1#section")).toBe(
      "https://example.com/a?b=1",
    );
    expect(normalizeArticleUrl("http://EXAMPLE.com:8080/A?b=2&b=1")).toBe(
      "http://example.com:8080/A?b=2&b=1",
    );
    expect(normalizeArticleUrl("HTTPS://Example.COM:443/a/../b?next=/x/../y#section")).toBe(
      "https://example.com/a/../b?next=/x/../y",
    );
  });

  it("rejects non-HTTP URLs and credential-bearing URLs", () => {
    expect(() => normalizeArticleUrl("ftp://example.com/a")).toThrow("HTTP(S)");
    expect(() => normalizeArticleUrl("https://user:secret@example.com/a")).toThrow("credentials");
  });

  it("rejects ASCII controls and backslashes instead of preserving browser-normalized input", () => {
    for (const value of [
      "https://example.com/a\nb",
      "https://example.com/a\\b",
      "https://example.com/a?q=x\ty",
      "https://example.com/a\u007f",
    ]) {
      expect(() => normalizeArticleUrl(value)).toThrow("controls or backslashes");
    }
  });

  it("uses the normalized URL for the stable source event ID", () => {
    expect(articleSourceEventId({
      source_url: "HTTPS://Example.COM:443/a?b=1#section",
      raw_markdown: "first",
    })).toBe("url:6cb547ac73ee23b7a1582362e5f81431897f9046258084a8d4a071c5e54fb864");
  });

  it("canonicalizes line endings and one terminal newline for content IDs", () => {
    const expected = "content:c73b73af8851e9e91bc6b4dc12e7dace0a2bfb931c1d0b8b36ef367319f58cd1";
    expect(articleSourceEventId({ raw_markdown: "line" })).toBe(expected);
    expect(articleSourceEventId({ raw_markdown: "line\r\n\r\n" })).toBe(expected);
  });
});

describe("personal article intake policy", () => {
  it("auto-readies only the exact OpenClaw personal article envelope", () => {
    expect(shouldAutoReady({
      source: "openclaw_article",
      workflow: "article",
      project: "personal-knowledge",
    })).toBe(true);
    expect(shouldAutoReady({
      source: "openclaw_article",
      workflow: "article",
      project: "work-knowledge",
    })).toBe(false);
    expect(shouldAutoReady({
      source: "manual",
      workflow: "article",
      project: "personal-knowledge",
    })).toBe(false);
  });
});

describe("knowledge paths", () => {
  it("uses explicit options and derives the Karpathy wiki root", () => {
    expect(knowledgePaths({ vaultRoot: "/tmp/personal-vault", articleContextMaxBytes: 42 })).toEqual({
      vaultRoot: "/tmp/personal-vault",
      wikiRoot: "/tmp/personal-vault/Research/karpathy-llm-wiki",
      articleContextMaxBytes: 42,
    });
  });

  it("rejects invalid article context limits", () => {
    expect(() => knowledgePaths({ articleContextMaxBytes: 0 })).toThrow("positive safe integer");
    expect(() => knowledgePaths({ articleContextMaxBytes: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
      "positive safe integer",
    );
  });
});

describe("immutable raw article capture", () => {
  it("reuses one raw file and one ready work item for duplicate URL captures", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const sourceUrl = "HTTPS://Example.COM:443/a?b=1#first";
    const first = captureArticle(repository, {
      source_url: sourceUrl,
      title: "First title",
      raw_markdown: "# First capture\n\nDurable body.",
      captured_at: "2026-08-05T10:00:00.000Z",
      requested_engine: "fake",
    }, { vaultRoot });

    const rawRoot = join(vaultRoot, "Research", "karpathy-llm-wiki", "raw");
    const rawName = readdirSync(rawRoot)[0]!;
    const firstBytes = readFileSync(join(rawRoot, rawName), "utf8");
    const duplicate = captureArticle(repository, {
      source_url: sourceUrl,
      title: "Changed title",
      raw_markdown: "# Later extraction\n\nChanged body.",
      captured_at: "2026-08-05T11:00:00.000Z",
      requested_engine: "fake",
    }, { vaultRoot });

    expect(rawName).toBe("a--6cb547ac73ee.md");
    expect(readdirSync(rawRoot)).toEqual([rawName]);
    expect(readFileSync(join(rawRoot, rawName), "utf8")).toBe(firstBytes);
    expect(firstBytes).toContain('source_url: "https://example.com/a?b=1"');
    expect(firstBytes).toContain('source_event_id: "url:6cb547ac73ee23b7a1582362e5f81431897f9046258084a8d4a071c5e54fb864"');
    expect(firstBytes).toContain("# First capture\n\nDurable body.\n");
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.state).toBe("ready");
    expect(repository.listWorkItems()).toHaveLength(1);
    expect(repository.listWorkItems()[0]).toMatchObject({
      source: "openclaw_article",
      source_event_id: "url:6cb547ac73ee23b7a1582362e5f81431897f9046258084a8d4a071c5e54fb864",
      workflow: "article",
      project: "personal-knowledge",
      requested_engine: "fake",
      payload: {
        raw_relative_path: "Research/karpathy-llm-wiki/raw/a--6cb547ac73ee.md",
        canonical_url: "https://example.com/a?b=1",
        captured_at: "2026-08-05T10:00:00.000Z",
        capture_channel: "openclaw",
      },
    });
    expect(JSON.stringify(repository.listWorkItems())).not.toContain("Durable body");
  });

  it("does not move a duplicate item that is already running", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const input = {
      source_url: "https://example.com/running",
      raw_markdown: "# Running",
      captured_at: "2026-08-05T10:00:00.000Z",
      requested_engine: "fake" as const,
    };
    const first = captureArticle(repository, input, { vaultRoot });
    expect(repository.claimNext({ engine: "fake" })?.workItem.id).toBe(first.id);

    expect(captureArticle(repository, input, { vaultRoot }).state).toBe("running");
  });

  it("fsyncs newly created raw directory chains", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const synced: string[] = [];

    captureArticle(repository, {
      source_url: "https://example.com/durable-directory-chain",
      raw_markdown: "durable directory chain",
    }, {
      vaultRoot,
      syncDirectory: (path) => synced.push(path),
    });

    expect(new Set(synced)).toEqual(new Set([
      vaultRoot,
      join(vaultRoot, "Research"),
      join(vaultRoot, "Research", "karpathy-llm-wiki"),
      join(vaultRoot, "Research", "karpathy-llm-wiki", "raw"),
    ]));
  });

  it("fsyncs raw metadata after link and cleanup before repository ingestion", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const rawRoot = join(vaultRoot, "Research", "karpathy-llm-wiki", "raw");
    mkdirSync(rawRoot, { recursive: true });
    const order: string[] = [];
    const ingest = repository.ingest.bind(repository);
    repository.ingest = (input) => {
      order.push("ingest");
      return ingest(input);
    };

    captureArticle(repository, {
      source_url: "https://example.com/durable-raw-entry",
      raw_markdown: "durable raw entry",
    }, {
      vaultRoot,
      syncDirectory: (path) => order.push(path),
    });

    expect(order).toEqual([rawRoot, rawRoot, "ingest"]);
  });

  it("fails safely when a matching short hash belongs to another source ID", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const sourceId = articleSourceEventId({
      source_url: "https://example.com/collision",
      raw_markdown: "body",
    });
    const shortHash = sourceId.slice("url:".length, "url:".length + 12);
    const rawRoot = join(vaultRoot, "Research", "karpathy-llm-wiki", "raw");
    mkdirSync(rawRoot, { recursive: true });
    writeFileSync(join(rawRoot, `other--${shortHash}.md`), [
      "---",
      'source_event_id: "url:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"',
      "---",
      "",
      "other",
      "",
    ].join("\n"));

    expect(() => captureArticle(repository, {
      source_url: "https://example.com/collision",
      raw_markdown: "body",
    }, { vaultRoot })).toThrow("short hash collision");
    expect(repository.listWorkItems()).toHaveLength(0);
  });

  it("does not accept a matching source ID outside YAML frontmatter", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const input = {
      source_url: "https://example.com/body-spoof",
      raw_markdown: "body",
    };
    const sourceId = articleSourceEventId(input);
    const shortHash = sourceId.slice("url:".length, "url:".length + 12);
    const rawRoot = join(vaultRoot, "Research", "karpathy-llm-wiki", "raw");
    mkdirSync(rawRoot, { recursive: true });
    writeFileSync(join(rawRoot, `spoof--${shortHash}.md`), [
      "---",
      'title: "Missing identity"',
      "---",
      "",
      `source_event_id: ${JSON.stringify(sourceId)}`,
      "",
    ].join("\n"));

    expect(() => captureArticle(repository, input, { vaultRoot })).toThrow(
      "missing source_event_id",
    );
    expect(repository.listWorkItems()).toHaveLength(0);
  });

  it("rejects a symlinked directory in the configured raw path", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const outside = join(vaultRoot, "..", "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(vaultRoot, "Research"), "dir");

    expect(() => captureArticle(repository, {
      source_url: "https://example.com/symlinked-directory",
      raw_markdown: "must stay inside the vault",
    }, { vaultRoot })).toThrow("symlink");
    expect(readdirSync(outside)).toEqual([]);
    expect(repository.listWorkItems()).toHaveLength(0);
  });

  it("rejects an existing raw capture symlink without following it", () => {
    const { repository, vaultRoot } = temporaryRepository();
    const input = {
      source_url: "https://example.com/symlinked-capture",
      raw_markdown: "must not follow the raw file",
    };
    const sourceId = articleSourceEventId(input);
    const shortHash = sourceId.slice("url:".length, "url:".length + 12);
    const rawRoot = join(vaultRoot, "Research", "karpathy-llm-wiki", "raw");
    mkdirSync(rawRoot, { recursive: true });
    const outside = join(vaultRoot, "..", "outside-capture.md");
    writeFileSync(outside, [
      "---",
      `source_event_id: ${JSON.stringify(sourceId)}`,
      "---",
      "",
      "outside",
      "",
    ].join("\n"));
    symlinkSync(outside, join(rawRoot, `symlinked-capture--${shortHash}.md`), "file");

    expect(() => captureArticle(repository, input, { vaultRoot })).toThrow("symlink");
    expect(readFileSync(outside, "utf8")).toContain("outside");
    expect(repository.listWorkItems()).toHaveLength(0);
  });
});
