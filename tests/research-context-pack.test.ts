import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const filesystemRace = vi.hoisted(() => ({
  beforeSeal: undefined as (() => void) | undefined,
  beforeLink: undefined as ((existingPath: import("node:fs").PathLike, newPath: import("node:fs").PathLike) => void) | undefined,
  beforeUnlink: undefined as ((path: import("node:fs").PathLike) => void) | undefined,
  afterMkdir: undefined as ((path: string) => void) | undefined,
  afterLink: undefined as ((path: string) => void) | undefined,
  afterFsync: undefined as ((path: string | undefined) => void) | undefined,
  descriptorPaths: new Map<number, string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync(path: import("node:fs").PathLike, flags: import("node:fs").OpenMode, mode?: import("node:fs").Mode) {
      const descriptor = actual.openSync(path, flags, mode);
      filesystemRace.descriptorPaths.set(descriptor, String(path));
      return descriptor;
    },
    closeSync(descriptor: number) {
      try {
        actual.closeSync(descriptor);
      } finally {
        filesystemRace.descriptorPaths.delete(descriptor);
      }
    },
    mkdirSync(path: import("node:fs").PathLike, options?: import("node:fs").MakeDirectoryOptions) {
      const result = actual.mkdirSync(path, options);
      filesystemRace.afterMkdir?.(String(path));
      return result;
    },
    chmodSync(path: import("node:fs").PathLike, mode: import("node:fs").Mode) {
      filesystemRace.beforeSeal?.();
      actual.chmodSync(path, mode);
    },
    fchmodSync(descriptor: number, mode: import("node:fs").Mode) {
      filesystemRace.beforeSeal?.();
      actual.fchmodSync(descriptor, mode);
    },
    linkSync(existingPath: import("node:fs").PathLike, newPath: import("node:fs").PathLike) {
      filesystemRace.beforeLink?.(existingPath, newPath);
      actual.linkSync(existingPath, newPath);
      filesystemRace.afterLink?.(String(newPath));
    },
    fsyncSync(descriptor: number) {
      actual.fsyncSync(descriptor);
      filesystemRace.afterFsync?.(filesystemRace.descriptorPaths.get(descriptor));
    },
    unlinkSync(path: import("node:fs").PathLike) {
      filesystemRace.beforeUnlink?.(path);
      actual.unlinkSync(path);
    },
  };
});

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import {
  loadResearchContext,
  prepareResearchContext,
} from "../src/research/context-pack.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  filesystemRace.beforeSeal = undefined;
  filesystemRace.beforeLink = undefined;
  filesystemRace.beforeUnlink = undefined;
  filesystemRace.afterMkdir = undefined;
  filesystemRace.afterLink = undefined;
  filesystemRace.afterFsync = undefined;
  filesystemRace.descriptorPaths.clear();
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture(payload: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-research-context-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database, { sensitiveValues: ["context-secret"] });
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Research durable agents",
    workflow: "research",
    payload: { prompt: "Compare the supplied evidence.", ...payload },
    classification: "internal",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext();
  if (!claim) throw new Error("Expected a Research claim");
  const runDirectory = join(directory, "runs", claim.run.id);
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(join(runDirectory, "home"), { mode: 0o700 });
  return {
    repository,
    database,
    item: claim.workItem,
    runDirectory,
    attemptToken: claim.run.attemptToken,
  };
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function rewriteJson(path: string, change: (value: Record<string, unknown>) => void): void {
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(value);
  chmodSync(path, 0o600);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  chmodSync(path, 0o400);
}

describe("Research context snapshot", () => {
  it("writes deterministic redacted immutable bytes and hashed descriptors", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [
        { path: "src/zeta.ts", content: "export const token = 'context-secret';\n" },
        { path: "README.md", content: "# Durable agents\n" },
      ],
      sources: [
        { url: "https://example.com/paper", title: "Example paper", excerpt: "Bearer context-secret" },
      ],
    });
    item.payload = {
      prompt: "Compare the supplied evidence.",
      project_files: [
        { path: "src/zeta.ts", content: "export const token = 'context-secret';\n" },
        { path: "README.md", content: "# Durable agents\n" },
      ],
      sources: [
        { url: "https://example.com/paper", title: "Example paper", excerpt: "Bearer context-secret" },
      ],
    };

    const pack = prepareResearchContext(item, runDirectory, repository, attemptToken);

    expect(pack.prompt).toBe(`# Research workflow context
Use the verified snapshot below as supplied project and seed-source context.
Public web access is read-only: retrieve only HTTP(S) resources; do not publish, authenticate to third-party accounts, or mutate external state.

## Project file: README.md
# Durable agents


## Project file: src/zeta.ts
export const token = '[REDACTED]';


## Seed source: Example paper
URL: https://example.com/paper
Excerpt:
Bearer [REDACTED]`);
    expect(pack.totalBytes).toBe(Buffer.byteLength(pack.prompt, "utf8"));
    expect(pack.projectFiles.map(({ path }) => path)).toEqual(["README.md", "src/zeta.ts"]);
    expect(pack.seedSources.map(({ url }) => url)).toEqual(["https://example.com/paper"]);
    expect(Object.isFrozen(pack)).toBe(true);
    expect(Object.isFrozen(pack.projectFiles)).toBe(true);
    expect(Object.isFrozen(pack.projectFiles[0])).toBe(true);

    for (const descriptor of pack.projectFiles) {
      const path = join(runDirectory, ...descriptor.runPath.split("/"));
      const bytes = readFileSync(path);
      expect(statSync(path).mode & 0o777).toBe(0o400);
      expect(descriptor.bytes).toBe(bytes.byteLength);
      expect(descriptor.sha256).toBe(sha256(bytes));
    }
    const source = pack.seedSources[0]!;
    const excerptPath = join(runDirectory, ...source.excerptRunPath!.split("/"));
    expect(statSync(excerptPath).mode & 0o777).toBe(0o400);
    expect(source.excerptSha256).toBe(sha256(readFileSync(excerptPath)));
    expect(statSync(pack.manifestPath).mode & 0o777).toBe(0o400);
    expect(pack.manifestSha256).toBe(sha256(readFileSync(pack.manifestPath)));
    expect(readFileSync(join(runDirectory, "research-context", "project-files", "src", "zeta.ts"), "utf8"))
      .not.toContain("context-secret");
    expect(readFileSync(excerptPath, "utf8")).toBe("Bearer [REDACTED]");
  });

  it.each([
    ["rejects absolute project paths", { project_files: [{ path: "/etc/passwd", content: "x" }] }, "relative POSIX"],
    ["rejects traversing project paths", { project_files: [{ path: "src/../secret", content: "x" }] }, "traversal"],
    ["rejects Windows project paths", { project_files: [{ path: "C:\\secret", content: "x" }] }, "relative POSIX"],
    ["rejects duplicate project paths", { project_files: [{ path: "a", content: "x" }, { path: "a", content: "y" }] }, "duplicate project path"],
    ["rejects file-directory path collisions before writing", { project_files: [{ path: "a", content: "x" }, { path: "a-b", content: "y" }, { path: "a/b", content: "z" }] }, "colliding project paths"],
    ["rejects duplicate canonical URLs", { sources: [{ url: "https://EXAMPLE.com", title: "A" }, { url: "https://example.com/", title: "B" }] }, "duplicate source URL"],
    ["rejects non-HTTP URLs", { sources: [{ url: "file:///etc/passwd", title: "A" }] }, "HTTP(S)"],
    ["rejects credentials in URLs", { sources: [{ url: "https://user:password@example.com", title: "A" }] }, "credentials"],
    ["rejects oversized project files", { project_files: [{ path: "large.txt", content: "x".repeat(20_001) }] }, "20000 bytes"],
    ["rejects oversized excerpts", { sources: [{ url: "https://example.com", title: "A", excerpt: "x".repeat(20_001) }] }, "20000 bytes"],
    ["rejects too many project files", { project_files: Array.from({ length: 51 }, (_, index) => ({ path: `f-${index}`, content: "x" })) }, "at most 50"],
    ["rejects too many sources", { sources: Array.from({ length: 51 }, (_, index) => ({ url: `https://example.com/${index}`, title: `S${index}` })) }, "at most 50"],
    ["rejects total context over 120000 bytes", { project_files: Array.from({ length: 6 }, (_, index) => ({ path: `f-${index}`, content: "x".repeat(20_000) })) }, "120000 bytes"],
  ])("%s", (_name, payload, message) => {
    const { repository, item, runDirectory, attemptToken } = fixture(payload);
    expect(() => prepareResearchContext(item, runDirectory, repository, attemptToken)).toThrow(message);
  });

  it("reloads immutable snapshot bytes after the intake object mutates", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "notes.md", content: "original" }],
      sources: [{ url: "https://example.com/one", title: "One", excerpt: "first" }],
    });
    const prepared = prepareResearchContext(item, runDirectory, repository, attemptToken);
    item.payload = {
      project_files: [{ path: "notes.md", content: "mutated" }],
      sources: [{ url: "https://example.com/two", title: "Two", excerpt: "second" }],
    };

    const loaded = loadResearchContext(item, runDirectory);

    expect(loaded.prompt).toBe(prepared.prompt);
    expect(loaded.manifestSha256).toBe(prepared.manifestSha256);
    expect(loaded.projectFiles[0]?.sha256).toBe(prepared.projectFiles[0]?.sha256);
  });

  it.each(["missing", "corrupt", "extra", "permissions", "symlink", "escape"] as const)(
    "rejects %s snapshot state",
    (alteration) => {
      const { repository, item, runDirectory, attemptToken } = fixture({
        project_files: [{ path: "notes.md", content: "original" }],
      });
      const pack = prepareResearchContext(item, runDirectory, repository, attemptToken);
      const filePath = join(runDirectory, ...pack.projectFiles[0]!.runPath.split("/"));
      if (alteration === "missing") unlinkSync(filePath);
      if (alteration === "corrupt") {
        chmodSync(filePath, 0o600);
        writeFileSync(filePath, "changed");
        chmodSync(filePath, 0o400);
      }
      if (alteration === "extra") {
        writeFileSync(join(runDirectory, "research-context", "extra.txt"), "extra", { mode: 0o400 });
      }
      if (alteration === "permissions") chmodSync(filePath, 0o600);
      if (alteration === "symlink") {
        unlinkSync(filePath);
        const outside = join(runDirectory, "outside.txt");
        writeFileSync(outside, "original", { mode: 0o400 });
        symlinkSync(outside, filePath);
      }
      if (alteration === "escape") {
        rewriteJson(pack.manifestPath, (manifest) => {
          const files = manifest.project_files as Array<Record<string, unknown>>;
          files[0]!.run_path = "../outside.txt";
        });
      }

      expect(() => loadResearchContext(item, runDirectory)).toThrow();
    },
  );

  it("rejects a symlinked manifest", () => {
    const { repository, item, runDirectory, attemptToken } = fixture();
    const pack = prepareResearchContext(item, runDirectory, repository, attemptToken);
    const outside = join(runDirectory, "outside-manifest.json");
    writeFileSync(outside, readFileSync(pack.manifestPath), { mode: 0o400 });
    unlinkSync(pack.manifestPath);
    symlinkSync(outside, pack.manifestPath);

    expect(() => loadResearchContext(item, runDirectory)).toThrow("symlink");
  });

  it("asserts the active lease immediately before every file write and writes the manifest last", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "a", content: "a" }, { path: "b", content: "b" }],
      sources: [{ url: "https://example.com", title: "Source", excerpt: "excerpt" }],
    });
    const original = repository.assertRunAttemptActive.bind(repository);
    const assertion = vi.spyOn(repository, "assertRunAttemptActive");
    let assertions = 0;
    assertion.mockImplementation((...arguments_) => {
      assertions += 1;
      if (assertions === 5) throw new Error("Run attempt is no longer active");
      return original(...arguments_);
    });

    expect(() => prepareResearchContext(item, runDirectory, repository, attemptToken)).toThrow(
      "Run attempt is no longer active",
    );
    expect(assertion).toHaveBeenCalledTimes(5);
    expect(readFileSync(join(runDirectory, "research-context", "project-files", "a"), "utf8")).toBe("a");
    expect(() => statSync(join(runDirectory, "research-context", "project-files", "b"))).toThrow();
    expect(() => statSync(join(runDirectory, "research-context-manifest.json"))).toThrow();
  });

  it("rejects oversized manifest and snapshot files from metadata before reading bytes", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "notes.md", content: "original" }],
    });
    const pack = prepareResearchContext(item, runDirectory, repository, attemptToken);
    const filePath = join(runDirectory, ...pack.projectFiles[0]!.runPath.split("/"));

    chmodSync(filePath, 0o600);
    truncateSync(filePath, 20_001);
    chmodSync(filePath, 0o400);
    expect(() => loadResearchContext(item, runDirectory)).toThrow("exceeds 20000 bytes");

    chmodSync(pack.manifestPath, 0o600);
    truncateSync(pack.manifestPath, 300_000);
    chmodSync(pack.manifestPath, 0o400);
    expect(() => loadResearchContext(item, runDirectory)).toThrow("manifest exceeds");
  });

  it("never removes a successor canonical path swapped in after failure identity checks", () => {
    const { repository, database, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "notes.md", content: "created snapshot bytes" }],
    });
    const snapshotPath = join(runDirectory, "research-context", "project-files", "notes.md");
    const displacedPath = join(runDirectory, "displaced-created-file");
    const outsidePath = join(runDirectory, "outside-target");
    writeFileSync(outsidePath, "outside remains unchanged", { mode: 0o600 });
    let injected = false;
    let cleanupPath = "";
    filesystemRace.beforeSeal = () => {
      filesystemRace.beforeSeal = undefined;
      database.prepare("UPDATE runs SET attempt_token = ? WHERE id = ?")
        .run("successor-attempt-token", basename(runDirectory));
    };
    filesystemRace.beforeUnlink = (path) => {
      filesystemRace.beforeUnlink = undefined;
      injected = true;
      cleanupPath = String(path);
      if (existsSync(snapshotPath)) renameSync(snapshotPath, displacedPath);
      symlinkSync(outsidePath, snapshotPath);
    };

    expect(() => prepareResearchContext(item, runDirectory, repository, attemptToken)).toThrow(
      "Run attempt is no longer active",
    );

    expect(injected).toBe(true);
    expect(cleanupPath).not.toBe(snapshotPath);
    expect(lstatSync(snapshotPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(snapshotPath)).toBe(outsidePath);
    expect(readFileSync(outsidePath, "utf8")).toBe("outside remains unchanged");
    expect(statSync(outsidePath).mode & 0o777).toBe(0o600);
    expect(existsSync(displacedPath)).toBe(false);
  });

  it("publishes with no-clobber semantics when a successor canonical file wins the link race", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "notes.md", content: "staged snapshot bytes" }],
    });
    const snapshotPath = join(runDirectory, "research-context", "project-files", "notes.md");
    filesystemRace.beforeLink = (_stagingPath, canonicalPath) => {
      filesystemRace.beforeLink = undefined;
      expect(String(canonicalPath)).toBe(snapshotPath);
      writeFileSync(snapshotPath, "successor canonical bytes", { mode: 0o400 });
    };

    expect(() => prepareResearchContext(item, runDirectory, repository, attemptToken)).toThrow(
      "snapshot path already exists",
    );

    expect(readFileSync(snapshotPath, "utf8")).toBe("successor canonical bytes");
    expect(statSync(snapshotPath).mode & 0o777).toBe(0o400);
    expect(readdirSync(runDirectory).some((name) => name.startsWith(
      `.research-context-stage-${attemptToken}-`,
    ))).toBe(false);
  });

  it("fsyncs every new snapshot directory entry and canonical publication before returning", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "docs/nested/notes.md", content: "durable snapshot" }],
      sources: [{ url: "https://example.com/source", title: "Source", excerpt: "evidence" }],
    });
    const operations: Array<{ kind: "mkdir" | "link" | "fsync"; path: string }> = [];
    filesystemRace.afterMkdir = (path) => operations.push({ kind: "mkdir", path });
    filesystemRace.afterLink = (path) => operations.push({ kind: "link", path });
    filesystemRace.afterFsync = (path) => {
      if (path !== undefined && statSync(path).isDirectory()) {
        operations.push({ kind: "fsync", path });
      }
    };

    const pack = prepareResearchContext(item, runDirectory, repository, attemptToken);

    const createdDirectories = operations.filter(({ kind }) => kind === "mkdir");
    expect(createdDirectories.map(({ path }) => path)).toEqual([
      join(runDirectory, "research-context"),
      join(runDirectory, "research-context", "project-files"),
      join(runDirectory, "research-context", "project-files", "docs"),
      join(runDirectory, "research-context", "project-files", "docs", "nested"),
      join(runDirectory, "research-context", "sources"),
    ]);
    for (const operation of createdDirectories) {
      const createdAt = operations.indexOf(operation);
      expect(operations.findIndex((candidate, index) => (
        index > createdAt && candidate.kind === "fsync" && candidate.path === dirname(operation.path)
      ))).toBeGreaterThan(createdAt);
    }

    const publications = operations.filter(({ kind }) => kind === "link");
    expect(publications.map(({ path }) => path)).toEqual([
      join(runDirectory, "research-context", "project-files", "docs", "nested", "notes.md"),
      join(runDirectory, "research-context", "sources", "001.txt"),
      pack.manifestPath,
    ]);
    for (const operation of publications) {
      const publishedAt = operations.indexOf(operation);
      expect(operations.findIndex((candidate, index) => (
        index > publishedAt && candidate.kind === "fsync" && candidate.path === dirname(operation.path)
      ))).toBeGreaterThan(publishedAt);
    }
  });

  it("does not pass prepare when a canonical snapshot directory fsync fails", () => {
    const { repository, item, runDirectory, attemptToken } = fixture({
      project_files: [{ path: "notes.md", content: "durable snapshot" }],
    });
    const snapshotPath = join(runDirectory, "research-context", "project-files", "notes.md");
    filesystemRace.afterFsync = (path) => {
      if (path === dirname(snapshotPath) && existsSync(snapshotPath)) {
        throw new Error("simulated snapshot directory fsync failure");
      }
    };

    expect(() => prepareResearchContext(item, runDirectory, repository, attemptToken)).toThrow(
      "Research context directory durability sync failed",
    );
    expect(existsSync(join(runDirectory, "research-context-manifest.json"))).toBe(false);
    expect(readFileSync(snapshotPath, "utf8")).toBe("durable snapshot");
    expect(readdirSync(runDirectory).some((name) => name.startsWith(
      `.research-context-stage-${attemptToken}-`,
    ))).toBe(false);
  });
});
