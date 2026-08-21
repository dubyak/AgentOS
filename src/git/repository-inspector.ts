import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  registerRepositoryInputSchema,
  repositoryCatalogEntrySchema,
  type RepositoryCatalogEntry,
} from "./contracts.js";
import { GitCommandRunner } from "./command.js";

function hasEmbeddedCredentials(remoteOutput: string): boolean {
  return remoteOutput.split("\n").some((line) => {
    const url = line.trim().split(/\s+/)[1];
    if (!url) return false;
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1).split("#", 1)[0]! : "";
    if ([...new URLSearchParams(query).keys()].some((key) => (
      /^(?:(?:access|oauth|private)[_-]?token|token|api[_-]?key|password|passwd|secret|authorization|auth)$/i.test(key)
    ))) return true;

    const scp = /^([^/?#]+)@[^/?#]+:/.exec(url);
    if (scp) {
      const identity = scp[1]!;
      return identity.includes(":")
        || /^(?:token|api[_-]?key|password|passwd|secret|authorization|auth)$/i.test(identity)
        || /^(?:xox[baprs]-|ghp_|github_pat_|sk-|AKIA|ya29\.)/i.test(identity);
    }

    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
    if (!match) return false;
    const authority = match[1]!;
    const at = authority.lastIndexOf("@");
    if (at < 0) return false;
    const userInfo = authority.slice(0, at);
    return /^https?:/i.test(url) || userInfo.includes(":");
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
}
