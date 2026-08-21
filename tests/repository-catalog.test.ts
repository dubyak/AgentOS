import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { RepositoryInspector } from "../src/git/repository-inspector.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agentos-repository-catalog-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repositoryPath = join(root, "repository");
  mkdirSync(repositoryPath);
  git(repositoryPath, ["init", "-b", "main"]);
  git(repositoryPath, ["-c", "user.name=AgentOS Test", "-c", "user.email=agentos@example.test", "commit", "--allow-empty", "-m", "initial"]);
  const database = openDatabase(join(root, "agentos.sqlite"));
  cleanups.push(() => database.close());
  return {
    root,
    repositoryPath,
    database,
    repository: new AgentRepository(database),
    inspector: new RepositoryInspector(),
    input: {
      id: "agentos",
      canonicalPath: repositoryPath,
      allowedBaseBranches: ["main"],
      targetBranch: "main",
      testCommands: [["npm", "run", "build"], ["npx", "vitest", "run", "tests/cursor-acceptance.test.ts"]],
    },
  };
}

describe("repository catalog", () => {
  it("registers a canonical local repository without persisting remotes", async () => {
    const { repositoryPath, repository, inspector, input } = fixture();
    git(repositoryPath, ["remote", "add", "origin", "https://github.com/example/agentos.git"]);

    const entry = await inspector.inspectRegistration(input);
    repository.registerRepository(entry);

    expect(repository.getRegisteredRepository("agentos")).toEqual(entry);
    expect(repository.listRegisteredRepositories()).toEqual([entry]);
    expect(JSON.stringify(repository.getRegisteredRepository("agentos"))).not.toContain("github.com");
  });

  it("rejects missing, non-Git, nested, and symlink-root paths", async () => {
    const { root, repositoryPath, inspector, input } = fixture();
    const plain = join(root, "plain");
    mkdirSync(plain);
    const nested = join(repositoryPath, "nested");
    mkdirSync(nested);
    const linked = join(root, "linked");
    symlinkSync(repositoryPath, linked);

    await expect(inspector.inspectRegistration({ ...input, canonicalPath: join(root, "missing") })).rejects.toThrow();
    await expect(inspector.inspectRegistration({ ...input, canonicalPath: plain })).rejects.toThrow("Git repository");
    await expect(inspector.inspectRegistration({ ...input, canonicalPath: nested })).rejects.toThrow("top level");
    await expect(inspector.inspectRegistration({ ...input, canonicalPath: linked })).rejects.toThrow("symbolic link");
    await expect(inspector.inspectRegistration({ ...input, canonicalPath: `${linked}/` })).rejects.toThrow("symbolic link");
  });

  it("rejects unsafe identifiers, branch names, and missing local branches", async () => {
    const { repositoryPath, inspector, input } = fixture();
    git(repositoryPath, ["branch", "main;touch"]);

    await expect(inspector.inspectRegistration({ ...input, id: "AgentOS" })).rejects.toThrow();
    await expect(inspector.inspectRegistration({ ...input, targetBranch: "main;touch" })).rejects.toThrow("branch");
    await expect(inspector.inspectRegistration({ ...input, allowedBaseBranches: ["missing"] })).rejects.toThrow("branch");
    await expect(inspector.inspectRegistration({ ...input, targetBranch: "missing" })).rejects.toThrow("branch");
  });

  it("rejects credential-bearing remotes without exposing the remote", async () => {
    const { repositoryPath, inspector, input } = fixture();
    const credential = "super-secret-token";
    git(repositoryPath, ["remote", "add", "origin", `https://${credential}@github.com/example/agentos.git`]);

    let message = "";
    try {
      await inspector.inspectRegistration(input);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("credentials");
    expect(message).not.toContain(credential);
    expect(message).not.toContain("github.com");
  });

  it("rejects empty, oversized, and unsafe test command argument arrays", async () => {
    const { inspector, input } = fixture();
    const oversizedArgv = Array.from({ length: 101 }, () => "arg");

    await expect(inspector.inspectRegistration({ ...input, testCommands: [[]] })).rejects.toThrow();
    await expect(inspector.inspectRegistration({ ...input, testCommands: [oversizedArgv] })).rejects.toThrow();
    await expect(inspector.inspectRegistration({ ...input, testCommands: [["x".repeat(1_001)]] })).rejects.toThrow();
    await expect(inspector.inspectRegistration({ ...input, testCommands: [["npm;touch", "owned"]] })).rejects.toThrow("executable");
  });

  it("rejects duplicate identifiers and canonical paths", async () => {
    const { repository, inspector, input } = fixture();
    const entry = await inspector.inspectRegistration(input);
    repository.registerRepository(entry);

    expect(() => repository.registerRepository({ ...entry, canonicalPath: `${entry.canonicalPath}-other` })).toThrow();
    expect(() => repository.registerRepository({ ...entry, id: "other" })).toThrow();
  });

  it("rejects attempts to change persisted repository identity", async () => {
    const { database, repository, inspector, input } = fixture();
    const entry = await inspector.inspectRegistration(input);
    repository.registerRepository(entry);

    expect(() => repository.registerRepository({
      ...entry,
      repositoryIdentity: `sha256:${"0".repeat(64)}`,
      updatedAt: new Date(Date.parse(entry.updatedAt) + 1_000).toISOString(),
    })).toThrow();
    expect(() => database.prepare(
      "UPDATE repository_catalog SET repository_identity = ? WHERE id = ?",
    ).run(`sha256:${"0".repeat(64)}`, entry.id)).toThrow("repository catalog identity is immutable");
  });
});
