import { execFile } from "node:child_process";

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export interface GitCommandBufferResult {
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitCommandOptions {
  timeoutMs?: number;
}

export class GitCommandRunner {
  constructor(private readonly defaultTimeoutMs = 10_000) {}

  run(cwd: string, args: readonly string[], options: GitCommandOptions = {}): Promise<GitCommandResult> {
    return new Promise((resolve, reject) => {
      execFile("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 1_048_576,
        timeout: options.timeoutMs ?? this.defaultTimeoutMs,
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    });
  }

  runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}): Promise<GitCommandBufferResult> {
    return new Promise((resolve, reject) => {
      execFile("git", args, {
        cwd,
        encoding: "buffer",
        maxBuffer: 1_048_576,
        timeout: options.timeoutMs ?? this.defaultTimeoutMs,
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });
      });
    });
  }
}
