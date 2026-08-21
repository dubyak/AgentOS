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
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  timeoutMs?: number;
}

export class GitCommandRunner {
  constructor(private readonly defaultTimeoutMs = 10_000) {}

  run(cwd: string, args: readonly string[], options: GitCommandOptions = {}): Promise<GitCommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile("git", args, {
        cwd,
        encoding: "utf8",
        env: options.env,
        maxBuffer: 1_048_576,
        timeout: options.timeoutMs ?? this.defaultTimeoutMs,
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }

  runBuffer(cwd: string, args: readonly string[], options: GitCommandOptions = {}): Promise<GitCommandBufferResult> {
    return new Promise((resolve, reject) => {
      const child = execFile("git", args, {
        cwd,
        encoding: "buffer",
        env: options.env,
        maxBuffer: 1_048_576,
        timeout: options.timeoutMs ?? this.defaultTimeoutMs,
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });
      });
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }
}
