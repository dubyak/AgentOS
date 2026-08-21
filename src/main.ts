import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

import type { DatabaseSync } from "node:sqlite";

import { buildServer } from "./api/server.js";
import { CANONICAL_ORIGIN, DEFAULT_HOST, DEFAULT_PORT, ensureRuntime } from "./config.js";
import { openDatabase } from "./db/database.js";
import { AgentRepository } from "./db/repository.js";
import { CodingWorktree } from "./git/coding-worktree.js";
import { GitApplyAction } from "./git/git-apply.js";
import { defaultProfileRegistry, ProfileRegistry } from "./runner/profile-registry.js";
import { Worker, type WorkerOptions } from "./runner/worker.js";

export interface StartOptions {
  runtimeDirectory?: string;
  secret?: string;
  host?: string;
  port?: number;
  worker?: WorkerOptions;
  logger?: boolean;
}

export interface RunningAgentOS {
  host: string;
  port: number;
  close(): Promise<void>;
}

export async function startAgentOS(options: StartOptions = {}): Promise<RunningAgentOS> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  if (host !== DEFAULT_HOST || port !== DEFAULT_PORT) {
    throw new Error(`AgentOS must listen on ${DEFAULT_HOST}:${DEFAULT_PORT}`);
  }
  const config = ensureRuntime({
    runtimeDirectory: options.runtimeDirectory,
    secret: options.secret,
  });
  const profileRegistry = options.worker?.profileRegistry
    ?? (options.worker?.profiles === undefined
      ? defaultProfileRegistry
      : new ProfileRegistry(options.worker.profiles));
  const database: DatabaseSync = openDatabase(config.databasePath);
  const repository = new AgentRepository(database, {
    sensitiveValues: [config.secret],
    profileRegistry,
  });
  const codingWorktree = options.worker?.codingWorktree ?? new CodingWorktree(repository);
  const worker = new Worker(repository, {
    ...options.worker,
    profileRegistry,
    profiles: profileRegistry.profiles,
    runtimeDirectory: options.worker?.runtimeDirectory ?? config.runtimeDirectory,
    article: options.worker?.article,
    codingWorktree,
    onError: options.worker?.onError ?? (options.logger
      ? (message) => process.stderr.write(`AgentOS worker: ${message}\n`)
      : undefined),
  });
  const server = buildServer({
    repository,
    runtimeDirectory: config.runtimeDirectory,
    worker,
    gitApplyAction: new GitApplyAction(repository, codingWorktree),
    secret: config.secret,
    csrfToken: randomBytes(32).toString("hex"),
    allowedOrigins: [CANONICAL_ORIGIN],
    logger: options.logger,
  });

  try {
    await server.listen({ host, port });
    worker.start();
  } catch (error) {
    await server.close();
    database.close();
    throw error;
  }

  let closed = false;
  return {
    host,
    port,
    async close() {
      if (closed) return;
      closed = true;
      await worker.stop();
      await server.close();
      database.close();
    },
  };
}

export async function runUntilSignalled(options: StartOptions = {}): Promise<void> {
  const running = await startAgentOS(options);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await running.close();
}

function isEntrypoint(): boolean {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isEntrypoint()) {
  runUntilSignalled({ logger: true }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
