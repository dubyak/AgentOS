import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  registerRepositoryInputSchema,
  repositoryCatalogEntrySchema,
  type RepositoryCatalogEntry,
} from "./contracts.js";
import { GitCommandRunner } from "./command.js";

function credentialLikeName(value: string): boolean {
  return value.length > 256
    || /token|secret|password|passwd|api[-_]?key|authorization/i.test(value)
    || /^auth$/i.test(value);
}

function decodedComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function clearlyNonSecretSshIdentity(value: string): boolean {
  const identity = decodedComponent(value);
  return identity !== undefined
    && /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/.test(identity)
    && !credentialLikeName(identity)
    && !/^(?:xox[baprs]-|ghp_|github_pat_|sk-|AKIA|ya29\.)/i.test(identity);
}

function hasEmbeddedCredentials(remoteOutput: string): boolean {
  return remoteOutput.split("\n").some((line) => {
    const url = line.trim().split(/\s+/)[1];
    if (!url) return false;
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1).split("#", 1)[0]! : "";
    if ([...new URLSearchParams(query).keys()].some(credentialLikeName)) return true;

    const scp = /^([^/?#]+)@[^/?#]+:/.exec(url);
    if (scp) return !clearlyNonSecretSshIdentity(scp[1]!);

    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
    if (!match) return false;
    const scheme = match[1]!.toLowerCase();
    const authority = match[2]!;
    const at = authority.lastIndexOf("@");
    if (at < 0) return false;
    const userInfo = authority.slice(0, at);
    if (scheme === "ssh" || scheme === "git+ssh") {
      return userInfo.includes(":") || !clearlyNonSecretSshIdentity(userInfo);
    }
    return true;
  });
}

export class RepositoryInspector {
  constructor(private readonly git = new GitCommandRunner()) {}

  async inspectRegistration(value: unknown): Promise<RepositoryCatalogEntry> {
    const input = registerRepositoryInputSchema.parse(value);
    const requestedPath = resolve(input.canonicalPath);
    let status;
    try {
      status = await lstat(requestedPath);
    } catch {
      throw new Error("Repository path does not exist");
    }
    if (status.isSymbolicLink()) throw new Error("Repository path must not be a symbolic link");
    if (!status.isDirectory()) throw new Error("Repository path must be a directory");
    const canonicalPath = await realpath(requestedPath);

    let topLevel: string;
    let gitDirectory: string;
    try {
      topLevel = (await this.git.run(canonicalPath, ["rev-parse", "--show-toplevel"])).stdout.trim();
      gitDirectory = (await this.git.run(canonicalPath, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    } catch {
      throw new Error("Repository path must be a Git repository");
    }
    if (await realpath(topLevel) !== canonicalPath) {
      throw new Error("Repository path must be the Git top level");
    }

    const branches = [...new Set([...input.allowedBaseBranches, input.targetBranch])];
    for (const branch of branches) {
      try {
        await this.git.run(canonicalPath, ["check-ref-format", `refs/heads/${branch}`]);
        await this.git.run(canonicalPath, ["show-ref", "--verify", `refs/heads/${branch}`]);
      } catch {
        throw new Error(`Repository branch is invalid or absent: ${branch}`);
      }
    }

    const remotes = await this.git.run(canonicalPath, ["remote", "-v"]);
    if (hasEmbeddedCredentials(remotes.stdout)) {
      throw new Error("Repository remote contains embedded credentials");
    }

    const now = new Date().toISOString();
    return repositoryCatalogEntrySchema.parse({
      ...input,
      canonicalPath,
      repositoryIdentity: `sha256:${createHash("sha256").update(`${canonicalPath}\0${gitDirectory}`).digest("hex")}`,
      createdAt: now,
      updatedAt: now,
    });
  }

  async assertCurrent(entry: RepositoryCatalogEntry): Promise<void> {
    const current = await this.inspectRegistration({
      id: entry.id,
      canonicalPath: entry.canonicalPath,
      allowedBaseBranches: entry.allowedBaseBranches,
      targetBranch: entry.targetBranch,
      testCommands: entry.testCommands,
    });
    if (
      current.canonicalPath !== entry.canonicalPath
      || current.repositoryIdentity !== entry.repositoryIdentity
    ) {
      throw new Error("Registered repository identity changed");
    }
  }
}
