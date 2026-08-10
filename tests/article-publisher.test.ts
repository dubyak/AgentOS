import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ArticlePublicationManifest } from "../src/article/manifest.js";
import {
  ArticlePublicationBlockedError,
  publishArticleManifest,
  type PublishedArticleFile,
} from "../src/article/publisher.js";

const SOURCE_EVENT_ID = `url:${"a".repeat(64)}`;
const SOURCE_PATH = "wiki/sources/article--aaaaaaaaaaaa.md";
const SOURCE_CONTENT = "# Article\n\nA durable source page.\n";
const INDEX_CONTENT = "# Index\n\n- [Article](wiki/sources/article--aaaaaaaaaaaa.md)\n";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function articleManifest(
  writes: ArticlePublicationManifest["writes"] = [
    {
      path: SOURCE_PATH,
      mode: "create_or_replace",
      expected_sha256: null,
      content: SOURCE_CONTENT,
    },
    {
      path: "index.md",
      mode: "create_or_replace",
      expected_sha256: null,
      content: INDEX_CONTENT,
    },
  ],
): ArticlePublicationManifest {
  return {
    source_event_id: SOURCE_EVENT_ID,
    summary: "Added source",
    writes,
    log_entry: "Captured a durable article source.",
  };
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "agentos-article-publisher-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const vaultRoot = join(root, "vault");
  const wikiRoot = join(vaultRoot, "Research", "karpathy-llm-wiki");
  const runDirectory = join(root, "run");
  mkdirSync(join(wikiRoot, "wiki"), { recursive: true });
  mkdirSync(runDirectory, { recursive: true });
  return { root, vaultRoot, wikiRoot, runDirectory };
}

function invokePublisher(
  fixture: ReturnType<typeof createFixture>,
  manifest = articleManifest(),
  overrides: {
    hashes?: Readonly<Record<string, string>>;
    runDirectory?: string;
    signal?: AbortSignal;
    onEvent?: (type: string, data: unknown) => void;
    onPublished?: (file: PublishedArticleFile) => void;
  } = {},
) {
  return publishArticleManifest(
    manifest,
    { hashes: overrides.hashes ?? {} },
    {
      vaultRoot: fixture.vaultRoot,
      wikiRoot: fixture.wikiRoot,
      runDirectory: overrides.runDirectory ?? fixture.runDirectory,
      signal: overrides.signal ?? new AbortController().signal,
      assertActive: () => undefined,
      onEvent: overrides.onEvent ?? (() => undefined),
      onPublished: overrides.onPublished ?? (() => undefined),
    },
  );
}

describe("trusted article publisher", () => {
  it("creates proposed files and immutable snapshots while emitting callbacks", () => {
    const fixture = createFixture();
    const events: string[] = [];
    const callbacks: PublishedArticleFile[] = [];

    const published = invokePublisher(fixture, articleManifest(), {
      onEvent: (type) => events.push(type),
      onPublished: (file) => callbacks.push(file),
    });

    expect(published.map((file) => [file.vaultRelativePath, file.outcome])).toEqual([
      [SOURCE_PATH, "written"],
      ["index.md", "written"],
      ["log.md", "written"],
    ]);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(INDEX_CONTENT);
    expect(events).toEqual([
      "obsidian.publish_started",
      "obsidian.file_published",
      "obsidian.file_published",
      "obsidian.file_published",
    ]);
    expect(callbacks).toEqual(published);
    for (const file of published) {
      expect(file.sha256).toBe(sha256(readFileSync(join(fixture.wikiRoot, file.vaultRelativePath), "utf8")));
      expect(file.bytes).toBe(Buffer.byteLength(readFileSync(file.snapshotPath)));
      expect(file.snapshotPath).toBe(join(fixture.runDirectory, "published", file.vaultRelativePath));
      expect(statSync(file.snapshotPath).mode & 0o777).toBe(0o400);
    }
  });

  it("replaces existing files only when staged, proposed, and live hashes agree", () => {
    const fixture = createFixture();
    const oldSource = "# Old source\n";
    const oldIndex = "# Old index\n";
    writeFile(join(fixture.wikiRoot, SOURCE_PATH), oldSource);
    writeFile(join(fixture.wikiRoot, "index.md"), oldIndex);
    const hashes = {
      [SOURCE_PATH]: sha256(oldSource),
      "index.md": sha256(oldIndex),
    };
    const manifest = articleManifest([
      {
        path: SOURCE_PATH,
        mode: "create_or_replace",
        expected_sha256: hashes[SOURCE_PATH],
        content: SOURCE_CONTENT,
      },
      {
        path: "index.md",
        mode: "create_or_replace",
        expected_sha256: hashes["index.md"],
        content: INDEX_CONTENT,
      },
    ]);

    const published = invokePublisher(fixture, manifest, { hashes });

    expect(published.slice(0, 2).map((file) => file.outcome)).toEqual(["written", "written"]);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(readFileSync(join(fixture.wikiRoot, "index.md"), "utf8")).toBe(INDEX_CONTENT);
  });

  it("blocks new-target collisions and changed existing files", () => {
    const collision = createFixture();
    writeFile(join(collision.wikiRoot, SOURCE_PATH), "# Unexpected occupant\n");
    expect(() => invokePublisher(collision)).toThrow(ArticlePublicationBlockedError);

    const drift = createFixture();
    const staged = "# Staged source\n";
    writeFile(join(drift.wikiRoot, SOURCE_PATH), "# Changed after staging\n");
    const manifest = articleManifest([{
      path: SOURCE_PATH,
      mode: "create_or_replace",
      expected_sha256: sha256(staged),
      content: SOURCE_CONTENT,
    }]);
    expect(() => invokePublisher(drift, manifest, {
      hashes: { [SOURCE_PATH]: sha256(staged) },
    })).toThrow(ArticlePublicationBlockedError);

    const unstaged = createFixture();
    writeFile(join(unstaged.wikiRoot, SOURCE_PATH), staged);
    expect(() => invokePublisher(unstaged, manifest, {
      hashes: { [SOURCE_PATH]: sha256("# Different staged content\n") },
    })).toThrow(ArticlePublicationBlockedError);
  });

  it("rejects traversal, absolute, raw, log, and non-Markdown direct writes", () => {
    for (const path of [
      "../outside.md",
      "/tmp/outside.md",
      "C:\\outside.md",
      "raw/article.md",
      "log.md",
      "Research/articles/article.md",
      "wiki/concepts/topic.txt",
    ]) {
      const fixture = createFixture();
      expect(() => invokePublisher(fixture, articleManifest([{
        path,
        mode: "create_or_replace",
        expected_sha256: null,
        content: "# Invalid\n",
      }]))).toThrow(ArticlePublicationBlockedError);
      expect(() => statSync(join(fixture.wikiRoot, "log.md"))).toThrow();
    }
  });

  it("rejects symlinked destination components and files", () => {
    const parentLink = createFixture();
    const outside = join(parentLink.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(parentLink.wikiRoot, "wiki", "sources"), "dir");
    expect(() => invokePublisher(parentLink)).toThrow(ArticlePublicationBlockedError);
    expect(readdirSync(outside)).toEqual([]);

    const fileLink = createFixture();
    const outsideFile = join(fileLink.root, "outside.md");
    writeFileSync(outsideFile, "# Outside\n");
    mkdirSync(join(fileLink.wikiRoot, "wiki", "sources"), { recursive: true });
    symlinkSync(outsideFile, join(fileLink.wikiRoot, SOURCE_PATH), "file");
    expect(() => invokePublisher(fileLink)).toThrow(ArticlePublicationBlockedError);
    expect(readFileSync(outsideFile, "utf8")).toBe("# Outside\n");
  });

  it("rejects a wiki reached through a symlinked Research ancestor", () => {
    const fixture = createFixture();
    const outsideResearch = join(fixture.root, "outside-research");
    renameSync(join(fixture.vaultRoot, "Research"), outsideResearch);
    symlinkSync(outsideResearch, join(fixture.vaultRoot, "Research"), "dir");

    expect(() => invokePublisher(fixture)).toThrow(ArticlePublicationBlockedError);
    expect(() => statSync(join(outsideResearch, "karpathy-llm-wiki", SOURCE_PATH))).toThrow();
    expect(() => statSync(join(outsideResearch, "karpathy-llm-wiki", "log.md"))).toThrow();
  });

  it("appends the log exactly once while preserving its existing bytes", () => {
    const fixture = createFixture();
    writeFile(join(fixture.wikiRoot, SOURCE_PATH), SOURCE_CONTENT);
    writeFile(join(fixture.wikiRoot, "index.md"), INDEX_CONTENT);
    const prefix = "legacy log without a trailing newline";
    writeFile(join(fixture.wikiRoot, "log.md"), prefix);

    const first = invokePublisher(fixture);
    const firstLog = readFileSync(join(fixture.wikiRoot, "log.md"), "utf8");
    expect(firstLog.startsWith(prefix)).toBe(true);
    expect(firstLog).toMatch(/## \[\d{4}-\d{2}-\d{2}\] ingest \| Added source/);
    expect(firstLog).toContain(`<!-- agentos-source:${SOURCE_EVENT_ID} -->`);

    const secondRun = join(fixture.root, "run-two");
    mkdirSync(secondRun);
    const second = invokePublisher(fixture, articleManifest(), { runDirectory: secondRun });
    expect(readFileSync(join(fixture.wikiRoot, "log.md"), "utf8")).toBe(firstLog);
    expect(firstLog.match(/agentos-source:/g)).toHaveLength(1);
    expect(first.at(-1)?.outcome).toBe("written");
    expect(second.at(-1)?.outcome).toBe("already_current");
    expect(second.slice(0, 2).map((file) => file.outcome)).toEqual([
      "already_current",
      "already_current",
    ]);
  });

  it("checks cancellation between files and reports the committed prefix", () => {
    const fixture = createFixture();
    const controller = new AbortController();
    let blocked: ArticlePublicationBlockedError | undefined;

    try {
      invokePublisher(fixture, articleManifest(), {
        signal: controller.signal,
        onPublished: () => controller.abort(),
      });
    } catch (error) {
      blocked = error as ArticlePublicationBlockedError;
    }

    expect(blocked).toBeInstanceOf(ArticlePublicationBlockedError);
    expect(blocked?.published.map((file) => file.vaultRelativePath)).toEqual([SOURCE_PATH]);
    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(() => statSync(join(fixture.wikiRoot, "index.md"))).toThrow();
    expect(() => statSync(join(fixture.wikiRoot, "log.md"))).toThrow();
  });

  it("rechecks live replacements and removes atomic sibling temporaries on drift", () => {
    const fixture = createFixture();
    const staged = "# Staged source\n";
    const stagedHash = sha256(staged);
    const sourcePath = join(fixture.wikiRoot, SOURCE_PATH);
    writeFile(sourcePath, staged);
    const hashes = new Proxy({ [SOURCE_PATH]: stagedHash }, {
      get(target, property, receiver) {
        if (property === SOURCE_PATH) writeFileSync(sourcePath, "# Raced source\n");
        return Reflect.get(target, property, receiver);
      },
    });
    const manifest = articleManifest([{
      path: SOURCE_PATH,
      mode: "create_or_replace",
      expected_sha256: stagedHash,
      content: SOURCE_CONTENT,
    }]);

    expect(() => invokePublisher(fixture, manifest, { hashes })).toThrow(ArticlePublicationBlockedError);
    expect(readFileSync(sourcePath, "utf8")).toBe("# Raced source\n");
    expect(readdirSync(dirname(sourcePath)).filter((name) => name.includes(".agentos-"))).toEqual([]);
  });

  it("reports successful files when a later publication collides", () => {
    const fixture = createFixture();
    writeFile(join(fixture.wikiRoot, "index.md"), "# Unexpected index\n");
    let blocked: ArticlePublicationBlockedError | undefined;

    try {
      invokePublisher(fixture);
    } catch (error) {
      blocked = error as ArticlePublicationBlockedError;
    }

    expect(blocked).toBeInstanceOf(ArticlePublicationBlockedError);
    expect(blocked?.published).toHaveLength(1);
    expect(blocked?.published[0]?.vaultRelativePath).toBe(SOURCE_PATH);
    expect(readFileSync(blocked!.published[0]!.snapshotPath, "utf8")).toBe(SOURCE_CONTENT);
    expect(() => statSync(join(fixture.wikiRoot, "log.md"))).toThrow();
  });

  it("reports a committed vault file when its snapshot step fails", () => {
    const fixture = createFixture();
    mkdirSync(join(fixture.runDirectory, "published", SOURCE_PATH), { recursive: true });
    const callbacks: PublishedArticleFile[] = [];
    const events: string[] = [];
    let blocked: ArticlePublicationBlockedError | undefined;

    try {
      invokePublisher(fixture, articleManifest([{
        path: SOURCE_PATH,
        mode: "create_or_replace",
        expected_sha256: null,
        content: SOURCE_CONTENT,
      }]), {
        onPublished: (file) => callbacks.push(file),
        onEvent: (type) => events.push(type),
      });
    } catch (error) {
      blocked = error as ArticlePublicationBlockedError;
    }

    expect(readFileSync(join(fixture.wikiRoot, SOURCE_PATH), "utf8")).toBe(SOURCE_CONTENT);
    expect(blocked).toBeInstanceOf(ArticlePublicationBlockedError);
    expect(blocked?.published.map((file) => file.vaultRelativePath)).toEqual([SOURCE_PATH]);
    expect(callbacks.map((file) => file.vaultRelativePath)).toEqual([SOURCE_PATH]);
    expect(events).toEqual(["obsidian.publish_started", "obsidian.file_published"]);
  });

  it("emits the file event and reports the commit when onPublished fails", () => {
    const fixture = createFixture();
    const events: string[] = [];
    let blocked: ArticlePublicationBlockedError | undefined;

    try {
      invokePublisher(fixture, articleManifest([{
        path: SOURCE_PATH,
        mode: "create_or_replace",
        expected_sha256: null,
        content: SOURCE_CONTENT,
      }]), {
        onPublished: () => {
          throw new Error("callback unavailable");
        },
        onEvent: (type) => events.push(type),
      });
    } catch (error) {
      blocked = error as ArticlePublicationBlockedError;
    }

    expect(blocked?.published.map((file) => file.vaultRelativePath)).toEqual([SOURCE_PATH]);
    expect(events).toEqual(["obsidian.publish_started", "obsidian.file_published"]);
  });

  it("rejects root and nested snapshot symlinks before publishing", () => {
    for (const nested of [false, true]) {
      const fixture = createFixture();
      const outside = join(fixture.root, nested ? "nested-outside" : "root-outside");
      mkdirSync(outside);
      if (nested) {
        mkdirSync(join(fixture.runDirectory, "published"));
        symlinkSync(outside, join(fixture.runDirectory, "published", "wiki"), "dir");
      } else {
        symlinkSync(outside, join(fixture.runDirectory, "published"), "dir");
      }

      expect(() => invokePublisher(fixture)).toThrow(ArticlePublicationBlockedError);
      expect(readdirSync(outside)).toEqual([]);
      expect(() => statSync(join(fixture.wikiRoot, SOURCE_PATH))).toThrow();
    }
  });

  it("rejects reserved source-marker syntax before publication begins", () => {
    const fixture = createFixture();
    const manifest = articleManifest();
    manifest.log_entry = [
      "Captured a durable article source.",
      `<!-- agentos-source:content:${"c".repeat(64)} -->`,
    ].join("\n");
    const events: string[] = [];

    expect(() => invokePublisher(fixture, manifest, {
      onEvent: (type) => events.push(type),
    })).toThrow(ArticlePublicationBlockedError);
    expect(events).toEqual([]);
    expect(() => statSync(join(fixture.wikiRoot, SOURCE_PATH))).toThrow();
    expect(() => statSync(join(fixture.wikiRoot, "log.md"))).toThrow();
  });
});
