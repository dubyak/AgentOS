import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, createReadStream, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import { workStateSchema } from "../core/schema.js";
import type {
  AgentRepository,
  AgentInvocationRecord,
  ArtifactRecord,
  HumanGateRecord,
  NotificationRecord,
  RemoteJobRecord,
  ReviewRecord,
  RunRecord,
} from "../db/repository.js";
import type { WorkItem } from "../core/schema.js";
import type { GitApplyAction } from "../git/git-apply.js";
import {
  BrowserSessionRegistry,
  expireSessionCookie,
  issueSessionCookie,
  readSessionId,
} from "./session-auth.js";

export interface ApiRouteOptions {
  repository: AgentRepository;
  worker?: { cancel(workItemId: string): Promise<boolean> };
  gitApplyAction?: Pick<GitApplyAction, "approve">;
  secret: string;
  csrfToken: string;
  csrfTtlMs: number;
  now: () => number;
  allowedOrigins: readonly string[];
  runtimeDirectory: string;
  sessions: BrowserSessionRegistry;
}

type RequestAuthentication =
  | { kind: "bearer" }
  | { kind: "session"; sessionId: string };

const mutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const safeInlineArtifactMediaTypes = new Set([
  "application/json",
  "text/markdown",
  "text/plain",
]);
const artifactSandboxPolicy = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'";
const decisionSchema = z.object({
  payloadHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  decidedBy: z.string().trim().min(1).optional(),
  decisionNote: z.string().trim().min(1).optional(),
}).strict();
const planRevisionSchema = z.object({
  payloadHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  revisionNotes: z.string().trim().min(1),
  decidedBy: z.string().trim().min(1),
}).strict();
const inputResponseSchema = z.object({
  requestHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  response: z.string().trim().min(1),
  decidedBy: z.string().trim().min(1),
}).strict();
const inputCancellationSchema = z.object({
  requestHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  decidedBy: z.string().trim().min(1),
}).strict();

function exactMatch(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function isLoopback(address: string): boolean {
  return (
    address === "::1" ||
    address.startsWith("127.") ||
    address.startsWith("::ffff:127.")
  );
}

function originAllowed(request: FastifyRequest, allowedOrigins: readonly string[]): boolean {
  const origin = request.headers.origin;
  return origin !== undefined && allowedOrigins.includes(origin);
}

function browserBootstrapAllowed(
  request: FastifyRequest,
  allowedOrigins: readonly string[],
): boolean {
  if (request.headers["sec-fetch-site"] !== "same-origin") return false;
  const referer = request.headers.referer;
  if (referer === undefined) return false;
  try {
    return allowedOrigins.includes(new URL(referer).origin);
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function publicReview({ binding: _binding, bindingHash: _bindingHash, ...review }: ReviewRecord) {
  return review;
}

function publicHumanGate({ binding: _binding, bindingHash: _bindingHash, ...gate }: HumanGateRecord) {
  return gate;
}

function publicAgentInvocation(invocation: AgentInvocationRecord) {
  if (invocation.executionLocation !== "remote") {
    const { profileSnapshot: _profileSnapshot, ...localInvocation } = invocation;
    return localInvocation;
  }
  return {
    id: invocation.id,
    workItemId: invocation.workItemId,
    runId: invocation.runId,
    stageKey: invocation.stageKey,
    role: invocation.role,
    sequence: invocation.sequence,
    profileId: invocation.profileId,
    profileVersion: invocation.profileVersion,
    profileHash: invocation.profileHash,
    adapter: invocation.adapter,
    providerFamily: invocation.providerFamily,
    modelId: invocation.modelId,
    executionLocation: invocation.executionLocation,
    status: invocation.status,
    startedAt: invocation.startedAt,
    endedAt: invocation.endedAt,
    resultStatus: invocation.resultStatus,
  };
}

function remoteJobHealth(job: RemoteJobRecord, now: number) {
  const heartbeatAt = job.heartbeatAt === undefined ? undefined : Date.parse(job.heartbeatAt);
  const stale = ["queued", "running"].includes(job.status)
    && heartbeatAt !== undefined
    && Number.isFinite(heartbeatAt)
    && now - heartbeatAt > 60_000;
  return {
    id: job.id,
    runId: job.runId,
    invocationId: job.invocationId,
    status: job.status,
    stale,
    retryCount: job.retryCount,
    nextAttemptAt: job.nextAttemptAt,
    dispatchedAt: job.dispatchedAt,
    heartbeatAt: job.heartbeatAt,
    cancellationRequestedAt: job.cancellationRequestedAt,
    terminalAt: job.terminalAt,
    failureReason: job.failureReason,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function notificationSummary(notification: NotificationRecord) {
  return {
    id: notification.id,
    runId: notification.runId,
    remoteJobId: notification.remoteJobId,
    kind: notification.kind,
    status: notification.status,
    attemptCount: notification.attemptCount,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  };
}

function pendingGateAttention(gate: HumanGateRecord) {
  return {
    id: gate.id,
    runId: gate.runId,
    kind: "input_requested",
    status: "pending",
    attemptCount: 0,
    createdAt: gate.requestedAt,
    updatedAt: gate.requestedAt,
  };
}

function pendingReviewAttention(review: ReviewRecord) {
  return {
    id: review.id,
    runId: review.runId,
    kind: "approval_requested",
    status: "pending",
    attemptCount: 0,
    createdAt: review.requestedAt,
    updatedAt: review.requestedAt,
  };
}

function planningDetail(
  item: Pick<WorkItem, "mode" | "yolo">,
  runs: Array<Pick<RunRecord, "selectedMode" | "resolvedMode" | "yolo" | "policySnapshot">>,
  reviews: ReviewRecord[],
  artifacts: ArtifactRecord[],
) {
  const run = [...runs].reverse().find((entry) => typeof entry.selectedMode === "string");
  let snapshot: Record<string, unknown> | undefined;
  if (typeof run?.policySnapshot === "string") {
    try {
      const parsed = JSON.parse(run.policySnapshot);
      snapshot = record(parsed);
    } catch {
      snapshot = undefined;
    }
  }
  const definition = record(snapshot?.definition);
  const policy = record(snapshot?.policy);
  const gates = record(policy?.gates);
  const limits = record(policy?.limits);
  const summary = definition && policy
    ? {
      workflow: typeof definition.id === "string" && typeof definition.version === "string"
        ? `${definition.id}@${definition.version}`
        : undefined,
      planGate: typeof gates?.plan === "string"
        ? gates.plan
        : undefined,
      outputGate: typeof gates?.output === "string"
        ? gates.output
        : undefined,
      planRevisions: typeof limits?.planRevisions === "number"
        ? limits.planRevisions
        : undefined,
    }
    : undefined;
  const pending = reviews.find((review) => review.status === "pending" && review.action === "agent.plan");
  return {
    selectedMode: typeof run?.selectedMode === "string" ? run.selectedMode : item.mode ?? "workflow_default",
    resolvedMode: typeof run?.resolvedMode === "string" ? run.resolvedMode : undefined,
    yolo: typeof run?.yolo === "boolean" ? run.yolo : item.yolo === true,
    policy: summary,
    planArtifacts: artifacts.filter((artifact) => artifact.kind === "agent.plan"),
    pendingPlanAction: pending ? {
      reviewId: pending.id,
      payloadHash: pending.payloadHash,
    } : undefined,
  };
}

export async function registerApiRoutes(
  server: FastifyInstance,
  options: ApiRouteOptions,
): Promise<void> {
  const allowedOrigins = [...options.allowedOrigins];
  const csrfTokens = new Map<string, number>([
    [options.csrfToken, options.now() + options.csrfTtlMs],
  ]);

  const issueCsrfToken = (): { csrfToken: string; expiresAt: number } => {
    const currentTime = options.now();
    for (const [token, expiresAt] of csrfTokens) {
      if (expiresAt <= currentTime) csrfTokens.delete(token);
    }
    const csrfToken = randomBytes(32).toString("hex");
    const expiresAt = currentTime + options.csrfTtlMs;
    csrfTokens.set(csrfToken, expiresAt);
    return { csrfToken, expiresAt };
  };

  const csrfAllowed = (actual: string | undefined): boolean => {
    if (actual === undefined) return false;
    const currentTime = options.now();
    for (const [token, expiresAt] of csrfTokens) {
      if (expiresAt <= currentTime) {
        csrfTokens.delete(token);
        continue;
      }
      if (exactMatch(actual, token)) return true;
    }
    return false;
  };

  const authenticationByRequest = new WeakMap<FastifyRequest, RequestAuthentication>();

  const authenticate = (request: FastifyRequest): RequestAuthentication | undefined => {
    if (exactMatch(request.headers.authorization, `Bearer ${options.secret}`)) {
      return { kind: "bearer" };
    }
    const sessionId = readSessionId(request.headers.cookie);
    return options.sessions.hasSession(sessionId) && sessionId !== undefined
      ? { kind: "session", sessionId }
      : undefined;
  };

  server.addHook("onRequest", async (request, reply) => {
    if (!isLoopback(request.ip)) {
      await reply.code(403).send({ error: "Loopback access only" });
      return;
    }

    const path = request.url.split("?", 1)[0];
    if (request.method === "GET" && path === "/api/health") return;

    if (request.method === "POST" && path === "/api/session/login") {
      if (!originAllowed(request, allowedOrigins)) {
        await reply.code(403).send({ error: "Origin not allowed" });
        return;
      }
      if (!exactMatch(request.headers.authorization, `Bearer ${options.secret}`)) {
        await reply.code(401).send({ error: "Unauthorized" });
      }
      return;
    }

    if (request.method === "POST" && path === "/api/session/pairings") {
      if (request.headers.origin !== undefined) {
        await reply.code(403).send({ error: "Origin not allowed" });
        return;
      }
      if (!exactMatch(request.headers.authorization, `Bearer ${options.secret}`)) {
        await reply.code(401).send({ error: "Unauthorized" });
      }
      return;
    }

    if (request.method === "POST" && path === "/api/session/exchange") {
      if (!originAllowed(request, allowedOrigins)) {
        await reply.code(403).send({ error: "Origin not allowed" });
      }
      return;
    }

    const authentication = authenticate(request);
    if (authentication === undefined) {
      await reply.code(401).send({ error: "Unauthorized" });
      return;
    }
    authenticationByRequest.set(request, authentication);

    if (!mutationMethods.has(request.method)) return;
    if (!originAllowed(request, allowedOrigins)) {
      await reply.code(403).send({ error: "Origin not allowed" });
      return;
    }
    const csrf = request.headers["x-agentos-csrf"];
    if (typeof csrf !== "string" || !csrfAllowed(csrf)) {
      await reply.code(403).send({ error: "Invalid or expired CSRF token" });
    }
  });

  server.post("/api/session/login", async (_request, reply) => {
    const sessionId = options.sessions.issueSession();
    return reply.header("Set-Cookie", issueSessionCookie(sessionId)).code(204).send();
  });

  server.post("/api/session/pairings", async (_request, reply) => {
    return reply.code(201).send(options.sessions.issuePairing());
  });

  server.post("/api/session/exchange", async (request, reply) => {
    const parsed = z.object({
      pairingToken: z.string().regex(/^[0-9a-f]{64}$/),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(401).send({ error: "Invalid or expired pairing token" });
    const sessionId = options.sessions.exchangePairing(parsed.data.pairingToken);
    if (sessionId === undefined) return reply.code(401).send({ error: "Invalid or expired pairing token" });
    return reply.header("Set-Cookie", issueSessionCookie(sessionId)).code(204).send();
  });

  server.get<{ Querystring: { nonce?: string } }>("/api/health", async (request) => {
    const { nonce } = z.object({ nonce: z.string().regex(/^[0-9a-f]{64}$/) }).parse(request.query);
    return {
      service: "agentos",
      nonce,
      proof: createHmac("sha256", options.secret).update(nonce).digest("hex"),
    };
  });

  server.get("/api/bootstrap", async (request, reply) => {
    if (
      !originAllowed(request, allowedOrigins)
      && !browserBootstrapAllowed(request, allowedOrigins)
    ) {
      return reply.code(403).send({ error: "Origin not allowed" });
    }
    return issueCsrfToken();
  });

  server.post("/api/session/logout", async (request, reply) => {
    const authentication = authenticationByRequest.get(request);
    if (authentication?.kind !== "session") {
      return reply.code(401).send({ error: "Browser session required" });
    }
    options.sessions.revokeSession(authentication.sessionId);
    return reply.header("Set-Cookie", expireSessionCookie()).code(204).send();
  });

  server.post("/api/work-items", async (request, reply) => {
    const body = z.record(z.string(), z.unknown()).parse(request.body);
    const existing = options.repository
      .listWorkItems()
      .find(
        (item) =>
          item.source === body.source && item.source_event_id === body.source_event_id,
      );
    const item = options.repository.ingest(body);
    return reply.code(existing ? 200 : 201).send(item);
  });

  server.get("/api/work-items", async () => options.repository.listWorkItems());

  server.get<{ Params: { id: string } }>("/api/work-items/:id", async (request, reply) => {
    const item = options.repository.getWorkItem(request.params.id);
    if (!item) return reply.code(404).send({ error: "Work item not found" });
    const runs = options.repository.listRuns(item.id).map(({ attemptToken: _attemptToken, ...run }) => ({
      ...run,
      stages: options.repository.listRunStages(run.id),
    }));
    const persistedReviews = options.repository.listReviews(item.id);
    const reviews = persistedReviews.map(publicReview);
    const artifacts = options.repository.listArtifacts(item.id);
    const persistedHumanGates = options.repository.listHumanGates(item.id);
    const humanGates = persistedHumanGates.map(publicHumanGate);
    const notifications = [
      ...persistedHumanGates.filter(({ status }) => status === "pending").map(pendingGateAttention),
      ...persistedReviews.filter(({ status }) => status === "pending").map(pendingReviewAttention),
      ...options.repository.listActiveNotifications()
        .filter(({ workItemId, kind }) => workItemId === item.id && kind.startsWith("job_"))
        .map(notificationSummary),
    ].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    return {
      ...item,
      runs,
      reviews,
      artifacts,
      agentInvocations: options.repository.listAgentInvocations(item.id).map(publicAgentInvocation),
      humanGates,
      remoteJobs: options.repository.listRemoteJobs(item.id).map((job) => remoteJobHealth(job, options.now())),
      notifications,
      planning: planningDetail(item, runs, persistedReviews, artifacts),
    };
  });

  server.get<{ Params: { id: string } }>("/api/artifacts/:id", async (request, reply) => {
    const artifact = options.repository.getArtifact(request.params.id);
    if (!artifact?.runId) return reply.code(404).send({ error: "Artifact not found" });
    try {
      if (artifact.kind === "agent.plan") options.repository.verifyPlanArtifact(artifact.id);
      const runsRoot = resolve(options.runtimeDirectory, "runs");
      const runDirectory = resolve(runsRoot, artifact.runId);
      if (dirname(runDirectory) !== runsRoot) throw new Error("Invalid run directory");
      const actualRunDirectory = realpathSync(runDirectory);
      const artifactPath = realpathSync(artifact.path);
      const containedPath = relative(actualRunDirectory, artifactPath);
      if (
        containedPath === ""
        || containedPath === ".."
        || containedPath.startsWith(`..${sep}`)
        || isAbsolute(containedPath)
        || !statSync(artifactPath).isFile()
      ) {
        throw new Error("Artifact escaped run directory");
      }
      const metadata = artifact.metadata;
      const mediaType = metadata !== null
        && typeof metadata === "object"
        && !Array.isArray(metadata)
        && typeof metadata.media_type === "string"
        && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(metadata.media_type)
        ? metadata.media_type
        : "application/octet-stream";
      const filename = basename(artifactPath).replace(/["\\\r\n]/g, "_");
      const disposition = safeInlineArtifactMediaTypes.has(mediaType.toLowerCase())
        ? "inline"
        : "attachment";
      const researchContent = artifact.kind === "research.report" || artifact.kind === "research.sources"
        ? options.repository.readVerifiedResearchArtifact(artifact.id)
        : undefined;
      const descriptor = researchContent === undefined
        ? openSync(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW)
        : undefined;
      return reply
        .type(mediaType)
        .header("Content-Disposition", `${disposition}; filename="${filename}"`)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", artifactSandboxPolicy)
        .send(researchContent ?? createReadStream(artifactPath, { fd: descriptor! }));
    } catch {
      return reply.code(404).send({ error: "Artifact not found" });
    }
  });

  server.get<{ Params: { id: string } }>(
    "/api/work-items/:id/events",
    async (request, reply) => {
      if (!options.repository.getWorkItem(request.params.id)) {
        return reply.code(404).send({ error: "Work item not found" });
      }
      return options.repository.events(request.params.id);
    },
  );

  server.post<{ Params: { id: string } }>(
    "/api/work-items/:id/transition",
    async (request) => {
      const body = z.object({ state: workStateSchema }).parse(request.body);
      return options.repository.transition(request.params.id, body.state);
    },
  );

  server.post<{ Params: { id: string } }>(
    "/api/work-items/:id/cancel",
    async (request) => {
      const item = options.repository.getWorkItem(request.params.id);
      if (!item) throw new Error(`Work item not found: ${request.params.id}`);
      if (await options.worker?.cancel(item.id)) {
        return options.repository.getWorkItem(item.id);
      }
      if (item.state === "running") {
        throw new Error("Running work item is not owned by this worker");
      }
      return options.repository.transition(item.id, "cancelled");
    },
  );

  server.post<{ Params: { id: string } }>("/api/reviews/:id/approve", async (request) => {
    const body = decisionSchema.parse(request.body ?? {});
    const review = options.repository.getReview(request.params.id);
    let decided: ReviewRecord;
    if (review?.action === "agent.plan") {
      decided = options.repository.approvePlanReview(
        request.params.id,
        body.payloadHash,
        body.decidedBy,
        review.binding,
      );
    } else if (review?.action === "git.apply") {
      if (options.gitApplyAction === undefined) {
        throw new Error("No trusted dispatcher for review action: git.apply");
      }
      decided = await options.gitApplyAction.approve(
        request.params.id,
        body.payloadHash,
        body.decidedBy ?? "local-user",
      );
    } else {
      decided = options.repository.approveReview(
        request.params.id,
        body.payloadHash,
        body.decidedBy,
        body.decisionNote,
        review?.binding,
      );
    }
    return publicReview(decided);
  });

  server.post<{ Params: { id: string } }>("/api/reviews/:id/reject", async (request) => {
    const body = decisionSchema.parse(request.body ?? {});
    const review = options.repository.getReview(request.params.id);
    return publicReview(options.repository.rejectReview(
      request.params.id,
      body.payloadHash,
      body.decidedBy,
      body.decisionNote,
      review?.binding,
    ));
  });

  server.post<{ Params: { id: string } }>("/api/reviews/:id/request-changes", async (request) => {
    const body = planRevisionSchema.parse(request.body ?? {});
    const review = options.repository.getReview(request.params.id);
    return publicReview(options.repository.requestPlanRevision(
      request.params.id,
      body.payloadHash,
      body.revisionNotes,
      body.decidedBy,
      review?.binding,
    ));
  });

  server.post<{ Params: { id: string } }>("/api/human-gates/:id/respond", async (request) => {
    const body = inputResponseSchema.parse(request.body ?? {});
    const storedGate = options.repository.listHumanGates()
      .find(({ id }) => id === request.params.id);
    const gate = options.repository.respondToInputGate(
      request.params.id,
      body.requestHash,
      body.response,
      body.decidedBy,
      storedGate?.binding,
    );
    return { gate: publicHumanGate(gate), workItem: options.repository.getWorkItem(gate.workItemId) };
  });

  server.post<{ Params: { id: string } }>("/api/human-gates/:id/cancel", async (request) => {
    const body = inputCancellationSchema.parse(request.body ?? {});
    const storedGate = options.repository.listHumanGates()
      .find(({ id }) => id === request.params.id);
    const gate = options.repository.cancelInputGate(
      request.params.id,
      body.requestHash,
      body.decidedBy,
      storedGate?.binding,
    );
    return { gate: publicHumanGate(gate), workItem: options.repository.getWorkItem(gate.workItemId) };
  });
}
