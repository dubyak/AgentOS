import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";

import type { AgentRepository } from "../db/repository.js";
import type { GitApplyAction } from "../git/git-apply.js";
import { CANONICAL_ORIGIN } from "../config.js";
import type { Worker } from "../runner/worker.js";
import { registerApiRoutes } from "./routes.js";
import { BrowserSessionRegistry } from "./session-auth.js";

export interface ServerOptions {
  repository: AgentRepository;
  runtimeDirectory: string;
  worker?: Pick<Worker, "cancel">;
  gitApplyAction?: Pick<GitApplyAction, "approve">;
  secret: string;
  csrfToken: string;
  csrfTtlMs?: number;
  now?: () => number;
  allowedOrigins?: readonly string[];
  logger?: boolean;
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const now = options.now ?? Date.now;
  const sessions = new BrowserSessionRegistry(now);
  const csrfTtlMs = options.csrfTtlMs ?? 5 * 60_000;
  if (!Number.isInteger(csrfTtlMs) || csrfTtlMs < 1 || csrfTtlMs > 15 * 60_000) {
    throw new Error("CSRF TTL must be between 1 and 900000 milliseconds");
  }
  const server = Fastify({ logger: options.logger ?? false });
  const allowedOrigins = options.allowedOrigins ?? [CANONICAL_ORIGIN];
  const canonicalHosts = new Set(allowedOrigins.map((origin) => new URL(origin).host));
  const bundledUiRoot = new URL("../ui", import.meta.url);

  server.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host;
    if (host === undefined || !canonicalHosts.has(host)) {
      await reply.code(403).send({ error: "Canonical Host required" });
    }
  });

  server.setErrorHandler<Error>((error, _request, reply) => {
    if (error instanceof ZodError) {
      void reply.code(400).send({ error: "Invalid request", issues: error.issues });
      return;
    }
    if (/not found/i.test(error.message)) {
      void reply.code(404).send({ error: error.message });
      return;
    }
    if (/Invalid transition|no longer pending|Run attempt is no longer active|Run-owned transition|not owned by this worker|payload hash mismatch|request hash mismatch|review decision|trusted dispatcher|binding|Git apply/i.test(error.message)) {
      void reply.code(409).send({ error: error.message });
      return;
    }
    void reply.send(error);
  });

  void server.register(fastifyStatic, {
    root: existsSync(fileURLToPath(bundledUiRoot))
      ? bundledUiRoot
      : new URL("../../../src/ui", import.meta.url),
  });
  void server.register(registerApiRoutes, {
    repository: options.repository,
    worker: options.worker,
    gitApplyAction: options.gitApplyAction,
    secret: options.secret,
    csrfToken: options.csrfToken,
    csrfTtlMs,
    now,
    allowedOrigins,
    runtimeDirectory: options.runtimeDirectory,
    sessions,
  });
  return server;
}
