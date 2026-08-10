import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ArticleWorkflowBlockedError,
  buildArticleContextPack,
  loadArticleContextPack,
} from "../src/article/context-pack.js";
import type { WorkItem } from "../src/core/schema.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function writeMarkdown(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function articleItem(rawRelativePath: string): WorkItem {
  return {
    id: "article-item",
    source: "openclaw_article",
    source_event_id: `url:${"a".repeat(64)}`,
    title: "Agent harnesses at Anthropic",
    workflow: "article",
    payload: {
      raw_relative_path: rawRelativePath,
      canonical_url: "https://example.com/agent-harnesses",
      captured_at: "2026-08-05T14:30:00.000Z",
      capture_channel: "openclaw",
    },
    source_url: "https://example.com/agent-harnesses",
    requested_engine: "fake",
    classification: "internal",
    project: "personal-knowledge",
    state: "ready",
    created_at: "2026-08-05T14:30:00.000Z",
    updated_at: "2026-08-05T14:30:00.000Z",
  };
}

function createWiki(options: { relevantPages?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agentos-article-context-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const vaultRoot = root;
  const wikiRoot = join(vaultRoot, "Research", "karpathy-llm-wiki");
  const runDirectory = join(root, "run");
  const rawRelativePath = "Research/karpathy-llm-wiki/raw/article--aaaaaaaaaaaa.md";
  mkdirSync(runDirectory, { recursive: true });
  writeMarkdown(join(wikiRoot, "AGENTS.md"), "# Wiki instructions\n\nCross-link durable claims.\n");
  writeMarkdown(join(wikiRoot, "index.md"), "# Index\n\nCatalog of maintained pages.\n");
  writeMarkdown(join(wikiRoot, "wiki", "overview.md"), "# Overview\n\nPersistent knowledge.\n");
  writeMarkdown(
    join(wikiRoot, "raw", "article--aaaaaaaaaaaa.md"),
    "# Agent Harnesses at Anthropic\n\nAnthropic uses agent harnesses for durable research.\n",
  );
  if (options.relevantPages) {
    writeMarkdown(
      join(wikiRoot, "wiki", "concepts", "agent-harnesses.md"),
      "# Agent Harnesses\n\nA maintained concept page.\n",
    );
    writeMarkdown(
      join(wikiRoot, "wiki", "entities", "anthropic.md"),
      "# Anthropic\n\nA maintained entity page.\n",
    );
    for (let index = 0; index < 7; index += 1) {
      writeMarkdown(
        join(wikiRoot, "wiki", "concepts", `unrelated-${index}.md`),
        `# Unrelated Topic ${index}\n\nAgent harnesses at Anthropic appears only in body text.\n`,
      );
    }
  }
  return { root, vaultRoot, wikiRoot, runDirectory, rawRelativePath };
}

function build(
  fixture: ReturnType<typeof createWiki>,
  overrides: Partial<Parameters<typeof buildArticleContextPack>[1]> = {},
) {
  return buildArticleContextPack(articleItem(fixture.rawRelativePath), {
    vaultRoot: fixture.vaultRoot,
    wikiRoot: fixture.wikiRoot,
    runDirectory: fixture.runDirectory,
    maxBytes: 160_000,
    workflowInstructions: "Return the article workflow result and publication manifest.",
    ...overrides,
  });
}

describe("article context pack", () => {
  it("selects relevant wiki pages deterministically and writes only run-local labels", () => {
    const fixture = createWiki({ relevantPages: true });

    const pack = build(fixture);

    expect(pack.selectedPaths).toEqual([
      "AGENTS.md",
      "index.md",
      "wiki/overview.md",
      "wiki/concepts/agent-harnesses.md",
      "wiki/entities/anthropic.md",
    ]);
    expect(pack.totalBytes).toBeLessThanOrEqual(160_000);
    expect(pack.prompt).toContain("article-context/raw.md");
    expect(pack.prompt).toContain("Return the article workflow result and publication manifest.");
    expect(pack.prompt).not.toContain(fixture.wikiRoot);
    expect(readFileSync(join(fixture.runDirectory, "article-context", "raw.md"), "utf8")).toContain(
      "Anthropic uses agent harnesses",
    );
    const manifest = JSON.parse(readFileSync(pack.manifestPath, "utf8"));
    expect(manifest).toMatchObject({
      source_event_id: `url:${"a".repeat(64)}`,
      selected_paths: pack.selectedPaths,
      total_bytes: pack.totalBytes,
    });
    expect(manifest.files).toHaveLength(6);
    expect(JSON.stringify(manifest)).not.toContain(fixture.wikiRoot);
    expect(pack.hashes).toEqual(expect.objectContaining({
      "AGENTS.md": expect.stringMatching(/^[0-9a-f]{64}$/),
      "wiki/concepts/agent-harnesses.md": expect.stringMatching(/^[0-9a-f]{64}$/),
    }));
  });

  it("loads the immutable run snapshot without reading changed live-vault files", () => {
    const fixture = createWiki({ relevantPages: true });
    const item = articleItem(fixture.rawRelativePath);
    const original = build(fixture);
    chmodSync(original.manifestPath, 0o400);
    const manifestBefore = readFileSync(original.manifestPath, "utf8");

    writeFileSync(join(fixture.wikiRoot, "AGENTS.md"), "# Changed live instructions\n");
    writeFileSync(
      join(fixture.wikiRoot, "raw", "article--aaaaaaaaaaaa.md"),
      "# Changed live article\n",
    );

    const loaded = loadArticleContextPack(item, {
      runDirectory: fixture.runDirectory,
      workflowInstructions: "Return the article workflow result and publication manifest.",
    });

    expect(loaded).toEqual(original);
    expect(loaded.prompt).toContain("Anthropic uses agent harnesses");
    expect(loaded.prompt).not.toContain("Changed live");
    expect(readFileSync(original.manifestPath, "utf8")).toBe(manifestBefore);
  });

  it.each([
    {
      failure: "missing",
      alter(path: string) {
        rmSync(path);
      },
    },
    {
      failure: "symlinked",
      alter(path: string, fixture: ReturnType<typeof createWiki>) {
        rmSync(path);
        const outside = join(fixture.root, "outside-snapshot.md");
        writeFileSync(outside, "# Outside snapshot\n");
        symlinkSync(outside, path, "file");
      },
    },
    {
      failure: "mode-changed",
      alter(path: string) {
        chmodSync(path, 0o600);
      },
    },
    {
      failure: "hash-mismatched",
      alter(path: string) {
        const content = readFileSync(path, "utf8");
        chmodSync(path, 0o600);
        writeFileSync(path, `X${content.slice(1)}`);
        chmodSync(path, 0o400);
      },
    },
  ])("rejects a $failure declared snapshot file", ({ alter }) => {
    const fixture = createWiki();
    const item = articleItem(fixture.rawRelativePath);
    const original = build(fixture);
    chmodSync(original.manifestPath, 0o400);
    const manifest = JSON.parse(readFileSync(original.manifestPath, "utf8"));
    const declared = manifest.files.find((file: { path: string }) => file.path === "AGENTS.md");
    const snapshotPath = join(fixture.runDirectory, ...declared.run_path.split("/"));
    alter(snapshotPath, fixture);

    expect(() => loadArticleContextPack(item, {
      runDirectory: fixture.runDirectory,
      workflowInstructions: "Return the article workflow result and publication manifest.",
    })).toThrow(ArticleWorkflowBlockedError);
  });

  it("rejects traversal and absolute raw source pointers", () => {
    const fixture = createWiki();
    for (const rawRelativePath of [
      "/tmp/article.md",
      "../raw/article.md",
      "Research/karpathy-llm-wiki/raw/../wiki/overview.md",
      "C:\\temp\\article.md",
    ]) {
      expect(() => buildArticleContextPack(articleItem(rawRelativePath), {
        vaultRoot: fixture.vaultRoot,
        wikiRoot: fixture.wikiRoot,
        runDirectory: fixture.runDirectory,
        maxBytes: 160_000,
        workflowInstructions: "instructions",
      })).toThrow(ArticleWorkflowBlockedError);
    }
  });

  it("rejects a symlinked raw source", () => {
    const fixture = createWiki();
    const outside = join(fixture.root, "outside.md");
    writeFileSync(outside, "# Outside\n");
    const linkedName = "linked--bbbbbbbbbbbb.md";
    symlinkSync(outside, join(fixture.wikiRoot, "raw", linkedName), "file");

    expect(() => buildArticleContextPack(
      articleItem(`Research/karpathy-llm-wiki/raw/${linkedName}`),
      {
        vaultRoot: fixture.vaultRoot,
        wikiRoot: fixture.wikiRoot,
        runDirectory: fixture.runDirectory,
        maxBytes: 160_000,
        workflowInstructions: "instructions",
      },
    )).toThrow(ArticleWorkflowBlockedError);
  });

  it("rejects non-regular, non-Markdown, and missing raw sources", () => {
    const fixture = createWiki();
    mkdirSync(join(fixture.wikiRoot, "raw", "directory.md"));
    writeFileSync(join(fixture.wikiRoot, "raw", "article.txt"), "plain text");
    for (const name of ["directory.md", "article.txt", "missing.md"]) {
      expect(() => buildArticleContextPack(
        articleItem(`Research/karpathy-llm-wiki/raw/${name}`),
        {
          vaultRoot: fixture.vaultRoot,
          wikiRoot: fixture.wikiRoot,
          runDirectory: fixture.runDirectory,
          maxBytes: 160_000,
          workflowInstructions: "instructions",
        },
      )).toThrow(ArticleWorkflowBlockedError);
    }
  });

  it("breaks equal relevance scores by ascending relative path", () => {
    const fixture = createWiki();
    writeMarkdown(join(fixture.wikiRoot, "wiki", "concepts", "zeta.md"), "# Agent Anthropic\n");
    writeMarkdown(join(fixture.wikiRoot, "wiki", "concepts", "alpha.md"), "# Agent Anthropic\n");

    expect(build(fixture).selectedPaths).toEqual([
      "AGENTS.md",
      "index.md",
      "wiki/overview.md",
      "wiki/concepts/alpha.md",
      "wiki/concepts/zeta.md",
    ]);
  });

  it("rejects a wiki reached through a symlinked Research ancestor", () => {
    const fixture = createWiki();
    const outsideResearch = join(fixture.root, "outside-research");
    renameSync(join(fixture.vaultRoot, "Research"), outsideResearch);
    symlinkSync(outsideResearch, join(fixture.vaultRoot, "Research"), "dir");

    expect(() => build(fixture)).toThrow(ArticleWorkflowBlockedError);
    expect(() => readFileSync(join(fixture.runDirectory, "article-context.json"))).toThrow();
  });

  it("selects no more than six related candidate pages", () => {
    const fixture = createWiki();
    for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
      writeMarkdown(
        join(fixture.wikiRoot, "wiki", "concepts", `${name}.md`),
        "# Agent Anthropic\n",
      );
    }

    expect(build(fixture).selectedPaths).toEqual([
      "AGENTS.md",
      "index.md",
      "wiki/overview.md",
      "wiki/concepts/a.md",
      "wiki/concepts/b.md",
      "wiki/concepts/c.md",
      "wiki/concepts/d.md",
      "wiki/concepts/e.md",
      "wiki/concepts/f.md",
    ]);
  });

  it("blocks instead of truncating when required context exceeds the byte maximum", () => {
    const fixture = createWiki();
    const requiredBytes = [
      join(fixture.wikiRoot, "raw", "article--aaaaaaaaaaaa.md"),
      join(fixture.wikiRoot, "AGENTS.md"),
      join(fixture.wikiRoot, "index.md"),
      join(fixture.wikiRoot, "wiki", "overview.md"),
    ].reduce((total, path) => total + Buffer.byteLength(readFileSync(path)), 0);

    expect(() => build(fixture, { maxBytes: requiredBytes - 1 })).toThrow(
      ArticleWorkflowBlockedError,
    );
    expect(() => build(fixture, { maxBytes: requiredBytes - 1 })).toThrow(
      "Required article context exceeds",
    );
  });

  it("counts prompt scaffolding in the byte maximum", () => {
    const fixture = createWiki();
    const requiredContentBytes = [
      join(fixture.wikiRoot, "raw", "article--aaaaaaaaaaaa.md"),
      join(fixture.wikiRoot, "AGENTS.md"),
      join(fixture.wikiRoot, "index.md"),
      join(fixture.wikiRoot, "wiki", "overview.md"),
    ].reduce((total, path) => total + Buffer.byteLength(readFileSync(path)), 0);

    expect(() => build(fixture, {
      maxBytes: requiredContentBytes,
      workflowInstructions: "",
    })).toThrow("Required article context exceeds");
  });

  it("counts UTF-8 workflow instructions in the byte maximum", () => {
    const fixture = createWiki();
    const requiredContentBytes = [
      join(fixture.wikiRoot, "raw", "article--aaaaaaaaaaaa.md"),
      join(fixture.wikiRoot, "AGENTS.md"),
      join(fixture.wikiRoot, "index.md"),
      join(fixture.wikiRoot, "wiki", "overview.md"),
    ].reduce((total, path) => total + Buffer.byteLength(readFileSync(path)), 0);

    expect(() => build(fixture, {
      maxBytes: requiredContentBytes + 1,
      workflowInstructions: "é".repeat(400),
    })).toThrow("Required article context exceeds");
  });

  it("drops optional pages before blocking on the final prompt byte maximum", () => {
    const unlimitedFixture = createWiki({ relevantPages: true });
    const unlimited = build(unlimitedFixture);
    const maxBytes = Buffer.byteLength(unlimited.prompt, "utf8") - 1;
    const cappedFixture = createWiki({ relevantPages: true });

    const capped = build(cappedFixture, { maxBytes });

    expect(capped.selectedPaths).toEqual([
      "AGENTS.md",
      "index.md",
      "wiki/overview.md",
      "wiki/concepts/agent-harnesses.md",
    ]);
    expect(capped.totalBytes).toBe(Buffer.byteLength(capped.prompt, "utf8"));
    expect(capped.totalBytes).toBeLessThanOrEqual(maxBytes);
  });
});
