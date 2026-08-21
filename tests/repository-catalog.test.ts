import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { GitCommandRunner } from "../src/git/command.js";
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

  it.each([
    { label: "query access token", remote: "https://github.com/example/agentos.git?access_token=query-secret" },
    { label: "query API key", remote: "https://github.com/example/agentos.git?api_key=query-secret" },
    { label: "query authorization", remote: "https://github.com/example/agentos.git?authorization=query-secret" },
    { label: "query client secret", remote: "https://github.com/example/agentos.git?client_secret=client-query-secret" },
    { label: "query refresh token", remote: "https://github.com/example/agentos.git?refresh_token=refresh-query-secret" },
    { label: "query compound password", remote: "https://github.com/example/agentos.git?database-password=password-query-secret" },
    { label: "query camel-case passwd", remote: "https://github.com/example/agentos.git?servicePasswd=passwd-query-secret" },
    { label: "query percent-decoded secret", remote: "https://github.com/example/agentos.git?client%5Fsecret=decoded-query-secret" },
    { label: "scp password", remote: "user:scp-secret@github.com:example/agentos.git" },
    { label: "scp token", remote: "ghp_non_uri_secret@github.com:example/agentos.git" },
    { label: "URI token username", remote: "ssh://ghp_hidden@github.com/example/agentos.git" },
    { label: "URI credential-like username", remote: "ssh://client_secret@github.com/example/agentos.git" },
  ])("rejects credential-bearing $label remote without disclosure", async ({ remote }) => {
    const { repositoryPath, inspector, input } = fixture();
    git(repositoryPath, ["remote", "add", "origin", remote]);

    let message = "";
    try {
      await inspector.inspectRegistration(input);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Repository remote contains embedded credentials");
    expect(message).not.toContain("query-secret");
    expect(message).not.toContain("scp-secret");
    expect(message).not.toContain("ghp_non_uri_secret");
    expect(message).not.toContain("github.com");
  });

  it("preserves a legitimate scp-like SSH identity", async () => {
    const { repositoryPath, inspector, input } = fixture();
    git(repositoryPath, ["remote", "add", "origin", "git@github.com:example/agentos.git"]);

    await expect(inspector.inspectRegistration(input)).resolves.toMatchObject({ id: "agentos" });
  });

  it("preserves a legitimate URI SSH identity", async () => {
    const { repositoryPath, inspector, input } = fixture();
    git(repositoryPath, ["remote", "add", "origin", "ssh://git@github.com/example/agentos.git"]);

    await expect(inspector.inspectRegistration(input)).resolves.toMatchObject({ id: "agentos" });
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

  it("rejects configured sensitive values before catalog persistence", async () => {
    const { database, inspector, input } = fixture();
    const secret = "catalog-test-secret-value";
    const repository = new AgentRepository(database, { sensitiveValues: [secret] });
    const entry = await inspector.inspectRegistration({
      ...input,
      testCommands: [["npm", "run", "test", secret]],
    });

    let message = "";
    try {
      repository.registerRepository(entry);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Repository test command contains sensitive data");
    expect(message).not.toContain(secret);
    expect(repository.listRegisteredRepositories()).toEqual([]);
  });

  it("applies a finite default timeout to Git commands", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-git-timeout-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const command = join(root, "git");
    writeFileSync(command, "#!/bin/sh\n/bin/sleep 0.2\n");
    chmodSync(command, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = root;
    try {
      await expect(new GitCommandRunner(20).run(process.cwd(), ["status"])).rejects.toThrow();
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});
