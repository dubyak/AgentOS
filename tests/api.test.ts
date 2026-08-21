import { createHash, createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/api/server.js";
import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import type { GitApplyAction } from "../src/git/git-apply.js";
import { startAgentOS } from "../src/main.js";
import type { AgentAdapter } from "../src/runner/adapter.js";
import { AGENT_PROFILES, canonicalProfileBytes, parseAgentProfile, profileHash } from "../src/runner/profile.js";
import { Worker } from "../src/runner/worker.js";

const envelope = {
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Draft the launch update",
  workflow: "slack_task" as const,
  payload: { channel: "C123", text: "Draft the launch update" },
};

const readyFakeAdapter = {
  id: "fake" as const,
  async availability() { return { status: "ready" as const }; },
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createApi(options: {
  now?: () => number;
  worker?: boolean;
  gitApplyAction?: (repository: AgentRepository) => Pick<GitApplyAction, "approve">;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-api-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  const repository = new AgentRepository(database);
  const worker = options.worker
    ? new Worker(repository, { runtimeDirectory: directory })
    : undefined;
  const server = buildServer({
    repository,
    runtimeDirectory: directory,
    secret: "install-secret",
    csrfToken: "csrf-token",
    now: options.now,
    worker,
    gitApplyAction: options.gitApplyAction?.(repository),
    allowedOrigins: ["http://127.0.0.1:4310"],
  });
  cleanups.push(async () => {
    await worker?.stop();
    await server.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { database, repository, server, directory, worker };
}

function createPendingPlanReview(
  repository: AgentRepository,
  runtimeDirectory: string,
  sourceEventId: string,
) {
  const item = repository.ingest({
    ...envelope,
    source_event_id: sourceEventId,
    workflow: "general",
    mode: "plan",
    yolo: false,
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "codex" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
  const content = "# Launch plan\n\n1. Add rollback steps.";
  const planDirectory = join(runtimeDirectory, "runs", claim.run.id, "plans", "round-1");
  mkdirSync(planDirectory, { recursive: true, mode: 0o700 });
  const path = join(planDirectory, "plan.md");
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o400);
  const artifactHash = createHash("sha256").update(content, "utf8").digest("hex");
  const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
    kind: "agent.plan",
    path,
    metadata: {
      label: "Launch plan",
      media_type: "text/markdown",
      sha256: artifactHash,
      bytes: Buffer.byteLength(content, "utf8"),
    },
  });
  const { review } = repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
    artifactId: artifact.id,
    artifactHash,
  });
  return { item, claim, artifact, review };
}

async function login(server: ReturnType<typeof buildServer>): Promise<string> {
  const response = await server.inject({
    method: "POST",
    url: "/api/session/login",
    headers: {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4310",
      authorization: "Bearer install-secret",
    },
  });
  expect(response.statusCode).toBe(204);
  return String(response.headers["set-cookie"]);
}

const mutationHeaders = {
  host: "127.0.0.1:4310",
  authorization: "Bearer install-secret",
  origin: "http://127.0.0.1:4310",
  "x-agentos-csrf": "csrf-token",
};

const readHeaders = {
  host: "127.0.0.1:4310",
  authorization: "Bearer install-secret",
};

describe("local API", () => {
  it("logs a same-origin browser in with an exact non-persistent host-only cookie", async () => {
    const { server } = createApi();
    const cookie = await login(server);
    expect(cookie).toMatch(/^agentos_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict$/);
    expect(cookie).not.toMatch(/Domain|Max-Age|Expires|Secure/i);
    expect((await server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: { host: "127.0.0.1:4310", cookie },
    })).statusCode).toBe(200);
  });

  it("sets no cookie for a wrong install secret or hostile Origin", async () => {
    const { server } = createApi();
    const wrongSecret = await server.inject({
      method: "POST",
      url: "/api/session/login",
      headers: {
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        authorization: "Bearer wrong-secret",
      },
    });
    const hostileOrigin = await server.inject({
      method: "POST",
      url: "/api/session/login",
      headers: {
        host: "127.0.0.1:4310",
        origin: "https://evil.example",
        authorization: "Bearer install-secret",
      },
    });
    expect(wrongSecret.statusCode).toBe(401);
    expect(wrongSecret.headers["set-cookie"]).toBeUndefined();
    expect(hostileOrigin.statusCode).toBe(403);
    expect(hostileOrigin.headers["set-cookie"]).toBeUndefined();
  });

  it.each([
    ["missing", undefined],
    ["incorrect", "Bearer wrong-secret"],
    ["non-exact", "Bearer install-secret "],
  ])("rejects %s bearer authentication for pairing issuance", async (_case, authorization) => {
    const { server } = createApi();
    const headers: Record<string, string> = { host: "127.0.0.1:4310" };
    if (authorization !== undefined) headers.authorization = authorization;

    const response = await server.inject({
      method: "POST",
      url: "/api/session/pairings",
      headers,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "Unauthorized" });
    expect(response.body).not.toContain("pairingToken");
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("issues and exchanges a single-use pairing token", async () => {
    const { server } = createApi();
    const pairing = await server.inject({
      method: "POST",
      url: "/api/session/pairings",
      headers: { host: "127.0.0.1:4310", authorization: "Bearer install-secret" },
    });
    expect(pairing.statusCode).toBe(201);
    expect(pairing.json()).toEqual({
      pairingToken: expect.stringMatching(/^[0-9a-f]{64}$/),
      expiresAt: expect.any(Number),
    });
    const exchangeHeaders = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
    };
    const exchange = await server.inject({
      method: "POST",
      url: "/api/session/exchange",
      headers: exchangeHeaders,
      payload: { pairingToken: pairing.json().pairingToken },
    });
    expect(exchange.statusCode).toBe(204);
    expect(exchange.headers["set-cookie"]).toMatch(
      /^agentos_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict$/,
    );
    const replay = await server.inject({
      method: "POST",
      url: "/api/session/exchange",
      headers: exchangeHeaders,
      payload: { pairingToken: pairing.json().pairingToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.headers["set-cookie"]).toBeUndefined();
    const missing = await server.inject({
      method: "POST",
      url: "/api/session/exchange",
      headers: exchangeHeaders,
      payload: {},
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects expired pairings and all credential issuance from a hostile browser Origin", async () => {
    let now = 1_000;
    const { server } = createApi({ now: () => now });
    const pairing = await server.inject({
      method: "POST",
      url: "/api/session/pairings",
      headers: { host: "127.0.0.1:4310", authorization: "Bearer install-secret" },
    });
    now = pairing.json().expiresAt;
    const expired = await server.inject({
      method: "POST",
      url: "/api/session/exchange",
      headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" },
      payload: { pairingToken: pairing.json().pairingToken },
    });
    const hostile = await server.inject({
      method: "POST",
      url: "/api/session/exchange",
      headers: { host: "127.0.0.1:4310", origin: "https://evil.example" },
      payload: { pairingToken: "a".repeat(64) },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers["set-cookie"]).toBeUndefined();
    expect(hostile.statusCode).toBe(403);
    expect(hostile.headers["set-cookie"]).toBeUndefined();

    const browserIssuance = await server.inject({
      method: "POST",
      url: "/api/session/pairings",
      headers: {
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        authorization: "Bearer install-secret",
      },
    });
    expect(browserIssuance.statusCode).toBe(403);
  });

  it("keeps exact bearer authentication working after session support is enabled", async () => {
    const { repository, server } = createApi();
    repository.ingest(envelope);
    const response = await server.inject({ method: "GET", url: "/api/work-items", headers: readHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveLength(1);
  });

  it("enforces Origin and CSRF for cookie-authenticated mutations", async () => {
    const { server } = createApi();
    const cookie = await login(server);
    const hostile = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        host: "127.0.0.1:4310",
        cookie,
        origin: "https://evil.example",
        "x-agentos-csrf": "csrf-token",
      },
      payload: envelope,
    });
    const missingCsrf = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: { host: "127.0.0.1:4310", cookie, origin: "http://127.0.0.1:4310" },
      payload: envelope,
    });
    const allowed = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        host: "127.0.0.1:4310",
        cookie,
        origin: "http://127.0.0.1:4310",
        "x-agentos-csrf": "csrf-token",
      },
      payload: envelope,
    });
    expect(hostile.statusCode).toBe(403);
    expect(missingCsrf.statusCode).toBe(403);
    expect(allowed.statusCode).toBe(201);
  });

  it("logs out only a CSRF-authorized browser session and rejects its cookie immediately", async () => {
    const { server } = createApi();
    const cookie = await login(server);
    const bootstrap = await server.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: {
        host: "127.0.0.1:4310",
        cookie,
        origin: "http://127.0.0.1:4310",
      },
    });
    const csrfToken = bootstrap.json().csrfToken as string;
    const logout = await server.inject({
      method: "POST",
      url: "/api/session/logout",
      headers: {
        host: "127.0.0.1:4310",
        cookie,
        origin: "http://127.0.0.1:4310",
        "x-agentos-csrf": csrfToken,
      },
    });
    expect(logout.statusCode).toBe(204);
    expect(logout.headers["set-cookie"]).toBe(
      "agentos_session=; Path=/; HttpOnly; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    expect((await server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: { host: "127.0.0.1:4310", cookie },
    })).statusCode).toBe(401);
  });

  it("does not accept a browser session in a separate server process registry", async () => {
    const first = createApi();
    const cookie = await login(first.server);
    const restarted = createApi();
    expect((await restarted.server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: { host: "127.0.0.1:4310", cookie },
    })).statusCode).toBe(401);
  });

  it("proves service identity with a nonce without requiring or returning the install secret", async () => {
    const { server } = createApi();
    const nonce = "a".repeat(64);

    const response = await server.inject({
      method: "GET",
      url: `/api/health?nonce=${nonce}`,
      headers: { host: "127.0.0.1:4310" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      service: "agentos",
      nonce,
      proof: createHmac("sha256", "install-secret").update(nonce).digest("hex"),
    });
    expect(response.body).not.toContain("install-secret");
    expect((await server.inject({
      method: "GET",
      url: "/api/health?nonce=invalid",
      headers: { host: "127.0.0.1:4310" },
    })).statusCode).toBe(400);
  });

  it("ingests idempotently and exposes list, detail, and event routes", async () => {
    const { server } = createApi();

    const first = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: mutationHeaders,
      payload: envelope,
    });
    const duplicate = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: mutationHeaders,
      payload: envelope,
    });

    expect(first.statusCode).toBe(201);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().id).toBe(first.json().id);
    expect((await server.inject({ method: "GET", url: "/api/work-items", headers: readHeaders })).json()).toEqual([
      expect.objectContaining({ id: first.json().id, state: "inbox" }),
    ]);
    expect(
      (await server.inject({ method: "GET", url: `/api/work-items/${first.json().id}`, headers: readHeaders })).json(),
    ).toMatchObject({ id: first.json().id, title: envelope.title });
    expect(
      (await server.inject({ method: "GET", url: `/api/work-items/${first.json().id}/events`, headers: readHeaders })).json(),
    ).toEqual([expect.objectContaining({ type: "work.ingested" })]);
  });

  it("applies valid work transitions and review decisions", async () => {
    const { repository, server } = createApi();
    const item = repository.ingest(envelope);

    const ready = await server.inject({
      method: "POST",
      url: `/api/work-items/${item.id}/transition`,
      headers: mutationHeaders,
      payload: { state: "ready" },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().state).toBe("ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      review: {
        action: "agent.output",
        payloadHash: "sha256:655c58e16658f5a151091c7d3edf642da5f1ea1f801042f7a327e2d2df6b08df",
        payload: { output: "draft" },
      },
    });
    const review = repository.listReviews(item.id)[0]!;
    const rejectedHash = await server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: `sha256:${"0".repeat(64)}`, decidedBy: "local-user" },
    });
    expect(rejectedHash.statusCode).toBe(409);
    expect(repository.getReview(review.id)?.status).toBe("pending");

    const approved = await server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: review.payloadHash, decidedBy: "local-user" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().status).toBe("approved");
    expect(approved.json()).not.toHaveProperty("binding");
    expect(approved.json()).not.toHaveProperty("bindingHash");
    expect(repository.getWorkItem(item.id)?.state).toBe("completed");
  });

  it("dispatches exact plan approvals and revisions through the specialized review API", async () => {
    const { repository, server, directory } = createApi();
    const created = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: mutationHeaders,
      payload: {
        ...envelope,
        source_event_id: "api-planning-intake",
        workflow: "general",
        mode: "plan",
        yolo: false,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ mode: "plan", yolo: false });

    const approvedPlan = createPendingPlanReview(repository, directory, "api-plan-approve");
    const approved = await server.inject({
      method: "POST",
      url: `/api/reviews/${approvedPlan.review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: approvedPlan.review.payloadHash, decidedBy: "local-user" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ id: approvedPlan.review.id, status: "approved" });
    expect(repository.getWorkItem(approvedPlan.item.id)?.state).toBe("ready");

    const changedPlan = createPendingPlanReview(repository, directory, "api-plan-revise");
    const malformed = await server.inject({
      method: "POST",
      url: `/api/reviews/${changedPlan.review.id}/request-changes`,
      headers: mutationHeaders,
      payload: {
        payloadHash: changedPlan.review.payloadHash,
        revisionNotes: "Add rollback steps.",
        decidedBy: "local-user",
        unexpected: true,
      },
    });
    expect(malformed.statusCode).toBe(400);
    const wrongHash = await server.inject({
      method: "POST",
      url: `/api/reviews/${changedPlan.review.id}/request-changes`,
      headers: mutationHeaders,
      payload: {
        payloadHash: `sha256:${"0".repeat(64)}`,
        revisionNotes: "Add rollback steps.",
        decidedBy: "local-user",
      },
    });
    expect(wrongHash.statusCode).toBe(409);
    const missingNotes = await server.inject({
      method: "POST",
      url: `/api/reviews/${changedPlan.review.id}/request-changes`,
      headers: mutationHeaders,
      payload: { payloadHash: changedPlan.review.payloadHash, decidedBy: "local-user" },
    });
    expect(missingNotes.statusCode).toBe(400);
    const requested = await server.inject({
      method: "POST",
      url: `/api/reviews/${changedPlan.review.id}/request-changes`,
      headers: mutationHeaders,
      payload: {
        payloadHash: changedPlan.review.payloadHash,
        revisionNotes: "Add rollback steps.",
        decidedBy: "local-user",
      },
    });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ status: "rejected", decisionNote: "Add rollback steps." });
    expect(repository.getWorkItem(changedPlan.item.id)?.state).toBe("ready");
    const duplicate = await server.inject({
      method: "POST",
      url: `/api/reviews/${changedPlan.review.id}/request-changes`,
      headers: mutationHeaders,
      payload: {
        payloadHash: changedPlan.review.payloadHash,
        revisionNotes: "Add more rollback steps.",
        decidedBy: "local-user",
      },
    });
    expect(duplicate.statusCode).toBe(409);

    const detail = await server.inject({
      method: "GET",
      url: `/api/work-items/${approvedPlan.item.id}`,
      headers: readHeaders,
    });
    expect(detail.json()).toMatchObject({
      planning: {
        selectedMode: "plan",
        resolvedMode: "plan",
        yolo: false,
        policy: { workflow: "general@2.0.0", planGate: "required" },
        planArtifacts: [{ id: approvedPlan.artifact.id, kind: "agent.plan" }],
      },
    });
  });

  it("dispatches git.apply approvals through the protected Git action", async () => {
    const calls: unknown[][] = [];
    const { repository, server } = createApi({
      gitApplyAction: (stored) => ({
        async approve(...args) {
          calls.push(args);
          return { ...stored.getReview(String(args[0]))!, status: "approved" as const };
        },
      }),
    });
    const item = repository.ingest({ ...envelope, source_event_id: "api-git-apply-dispatch" });
    const payload = { invalid_until_protected_dispatcher_validates_it: true };
    const review = repository.createReview(item.id, {
      action: "git.apply",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });

    const response = await server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: review.payloadHash, decidedBy: "local-user" },
    });

    expect(response.statusCode).toBe(200);
    expect(calls).toEqual([[review.id, review.payloadHash, "local-user"]]);
  });

  it("reports protected Git precondition rejection as a conflict", async () => {
    const { repository, server } = createApi({
      gitApplyAction: () => ({
        async approve() { throw new Error("Git apply primary checkout is dirty"); },
      }),
    });
    const item = repository.ingest({ ...envelope, source_event_id: "api-git-apply-conflict" });
    const payload = { invalid_until_protected_dispatcher_validates_it: true };
    const review = repository.createReview(item.id, {
      action: "git.apply",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });

    const response = await server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: review.payloadHash, decidedBy: "local-user" },
    });

    expect(response.statusCode).toBe(409);
  });

  it.each(["pending", "approved"] as const)(
    "cancels a %s plan gate through the workflow-aware API path",
    async (phase) => {
      const { repository, server, directory } = createApi({ worker: true });
      const plan = createPendingPlanReview(repository, directory, `api-cancel-plan-${phase}`);
      if (phase === "approved") {
        repository.approvePlanReview(plan.review.id, plan.review.payloadHash);
      }

      const response = await server.inject({
        method: "POST",
        url: `/api/work-items/${plan.item.id}/cancel`,
        headers: mutationHeaders,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().state).toBe("cancelled");
      expect(repository.getWorkItem(plan.item.id)?.state).toBe("cancelled");
      expect(repository.listRuns(plan.item.id)[0]).toMatchObject({
        id: plan.claim.run.id,
        status: "cancelled",
        leaseExpiresAt: undefined,
      });
      expect(repository.getReview(plan.review.id)?.status)
        .toBe(phase === "pending" ? "rejected" : "approved");
    },
  );

  it("refuses to serve plan bytes that no longer match reviewed metadata", async () => {
    const { repository, server, directory } = createApi();
    const plan = createPendingPlanReview(repository, directory, "api-tampered-plan");
    chmodSync(plan.artifact.path, 0o600);
    writeFileSync(plan.artifact.path, "# Replaced plan\n\nUnsafe bytes.", "utf8");
    chmodSync(plan.artifact.path, 0o400);

    const response = await server.inject({
      method: "GET",
      url: `/api/artifacts/${plan.artifact.id}`,
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Artifact not found" });
  });

  it("returns a conflict instead of completing an undispatched external action", async () => {
    const { repository, server } = createApi();
    const item = repository.ingest({ ...envelope, source_event_id: "api-missing-dispatcher" });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.finishRun(claim.run.id, claim.run.attemptToken, { state: "needs_review" });
    const payload = { project: "SHARED", summary: "Do not dispatch" };
    const review = repository.createReview(item.id, {
      runId: claim.run.id,
      action: "jira.create_issue",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });

    const response = await server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/approve`,
      headers: mutationHeaders,
      payload: { payloadHash: review.payloadHash, decidedBy: "local-user" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toContain("No trusted dispatcher");
    expect(repository.getReview(review.id)?.status).toBe("pending");
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
  });

  it("returns persisted runs, reviews, and artifacts in work-item detail", async () => {
    const { database, repository, server } = createApi();
    const item = repository.ingest({
      ...envelope,
      workflow: "general",
      mode: "direct",
      yolo: false,
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const reviewPayload = { project: "PERSONAL", summary: "Publish launch draft" };
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "Persisted launch draft",
      exitCode: 0,
      review: {
        action: "jira.create_issue",
        payloadHash: "sha256:757532d3f41a7d5117407f6b09026ce2232b2b93e1f6c789ca06c9e69803b894",
        payload: reviewPayload,
      },
    });
    const review = repository.listReviews(item.id)[0]!;
    const approvalNotification = repository.claimNotificationDelivery(new Date())!;
    repository.settleNotificationDelivery(
      approvalNotification.id,
      approvalNotification.claimToken!,
      { delivered: true },
      new Date(),
    );
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "artifact-detail",
      item.id,
      claim.run.id,
      "markdown",
      "/tmp/launch-draft.md",
      JSON.stringify({ label: "Launch draft" }),
      "2026-08-04T12:00:00.000Z",
    );

    const response = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: item.id,
      runs: [{
        id: claim.run.id,
        status: "completed",
        engine: "codex",
        attemptNumber: 1,
        workflowId: "general",
        workflowVersion: "2.0.0",
        output: "Persisted launch draft",
        stages: [
          { stageKey: "prepare", kind: "deterministic", position: 0, status: "passed" },
          { stageKey: "plan", kind: "agent", position: 1, status: "skipped" },
          { stageKey: "plan_review", kind: "human_gate", position: 2, status: "skipped" },
          { stageKey: "execute", kind: "agent", position: 3, status: "passed" },
          { stageKey: "review", kind: "human_gate", position: 4, status: "waiting_for_human" },
        ],
      }],
      reviews: [{
        id: review.id,
        status: "pending",
        action: "jira.create_issue",
        payload: { project: "PERSONAL", summary: "Publish launch draft" },
      }],
      artifacts: [{
        id: "artifact-detail",
        runId: claim.run.id,
        kind: "markdown",
        path: "/tmp/launch-draft.md",
        metadata: { label: "Launch draft" },
      }],
      remoteJobs: [],
      notifications: [{ kind: "approval_requested", status: "pending" }],
    });
    expect(response.body).not.toContain(claim.run.attemptToken);
    expect(response.json().reviews[0]).not.toHaveProperty("binding");
    expect(response.json().reviews[0]).not.toHaveProperty("bindingHash");
  });

  it("preserves local invocation results while redacting remote results and an empty legacy history", async () => {
    const { database, repository, server } = createApi();
    const codexProfile = parseAgentProfile({
      ...AGENT_PROFILES.find(({ id }) => id === "codex_local")!,
      modelId: "gpt-5.6",
    });
    const remoteProfile = AGENT_PROFILES.find(({ id }) => id === "cursor_cloud_fixture")!;
    const item = repository.ingest({
      ...envelope,
      source_event_id: "api-agent-invocations",
      workflow: "general",
      mode: "direct",
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    const insertInvocation = database.prepare(`
      INSERT INTO agent_invocations (
        id, work_item_id, run_id, stage_key, role, sequence,
        profile_id, profile_version, profile_hash, adapter, provider_family,
        model_id, execution_location, profile_json, status, started_at, ended_at,
        result_status, error_summary, result_json
      ) VALUES (?, ?, ?, 'execute', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'finished', ?, ?, 'completed', ?, ?)
    `);
    insertInvocation.run(
      "invocation-executor",
      item.id,
      claim.run.id,
      "executor",
      2,
      "codex_local",
      "1.0.0",
      profileHash(codexProfile),
      "codex_cli",
      "openai",
      "gpt-5.6",
      "local",
      canonicalProfileBytes(codexProfile),
      "2026-08-11T12:00:02.000Z",
      "2026-08-11T12:00:03.000Z",
      null,
      JSON.stringify({ status: "completed", output: "Executed", artifacts: [] }),
    );
    insertInvocation.run(
      "invocation-planner",
      item.id,
      claim.run.id,
      "planner",
      1,
      "claude_local",
      "1.0.0",
      "a".repeat(64),
      "claude_code_cli",
      "anthropic",
      null,
      "local",
      null,
      "2026-08-11T12:00:00.000Z",
      "2026-08-11T12:00:01.000Z",
      "Local planner diagnostic",
      JSON.stringify({ status: "completed", output: "Planned", artifacts: [] }),
    );
    insertInvocation.run(
      "invocation-remote",
      item.id,
      claim.run.id,
      "executor",
      3,
      remoteProfile.id,
      remoteProfile.version,
      profileHash(remoteProfile),
      remoteProfile.adapter,
      remoteProfile.providerFamily,
      null,
      "remote",
      canonicalProfileBytes(remoteProfile),
      "2026-08-11T12:00:04.000Z",
      "2026-08-11T12:00:05.000Z",
      "Provider-only diagnostic",
      JSON.stringify({ status: "completed", output: "Provider-only result", artifacts: [] }),
    );
    const legacy = repository.ingest({
      ...envelope,
      source_event_id: "api-legacy-without-agent-invocations",
      title: "Legacy item",
    });

    const response = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });
    const legacyResponse = await server.inject({
      method: "GET",
      url: `/api/work-items/${legacy.id}`,
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().agentInvocations).toEqual([
      expect.objectContaining({
        id: "invocation-planner",
        role: "planner",
        sequence: 1,
        profileId: "claude_local",
        profileVersion: "1.0.0",
        profileHash: "a".repeat(64),
        adapter: "claude_code_cli",
        providerFamily: "anthropic",
        executionLocation: "local",
        status: "finished",
        resultStatus: "completed",
        startedAt: "2026-08-11T12:00:00.000Z",
        endedAt: "2026-08-11T12:00:01.000Z",
        errorSummary: "Local planner diagnostic",
        result: { status: "completed", output: "Planned", artifacts: [] },
      }),
      expect.objectContaining({
        id: "invocation-executor",
        role: "executor",
        sequence: 2,
        profileId: "codex_local",
        profileVersion: "1.0.0",
        modelId: "gpt-5.6",
        providerFamily: "openai",
        startedAt: "2026-08-11T12:00:02.000Z",
        result: { status: "completed", output: "Executed", artifacts: [] },
      }),
      expect.objectContaining({
        id: "invocation-remote",
        executionLocation: "remote",
        status: "finished",
        resultStatus: "completed",
      }),
    ]);
    expect(response.json().agentInvocations[1]).not.toHaveProperty("profileSnapshot");
    expect(response.json().agentInvocations[2]).not.toHaveProperty("result");
    expect(response.json().agentInvocations[2]).not.toHaveProperty("errorSummary");
    expect(response.body).toContain("Planned");
    expect(response.body).toContain("Executed");
    expect(response.body).not.toContain("Provider-only result");
    expect(response.body).not.toContain("Provider-only diagnostic");
    expect(legacyResponse.statusCode).toBe(200);
    expect(legacyResponse.json().agentInvocations).toEqual([]);
  });

  it("projects ordered input gates and fences response and cancellation mutations", async () => {
    const { repository, server } = createApi();
    const item = repository.ingest({
      ...envelope,
      workflow: "general",
      mode: "direct",
      yolo: false,
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const firstPause = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      reason: "Choose the product name.",
      questions: [{ id: "product", prompt: "Which product name should I use?" }],
      suggestedAssumptions: ["Use the current repository name."],
    });
    if (firstPause.kind !== "waiting") throw new Error("Expected a waiting gate");
    repository.respondToInputGate(firstPause.gate.id, firstPause.gate.requestHash, "AgentOS v1");
    const continuation = repository.claimInputContinuation()!;
    repository.continueRunStageAfterInput(
      continuation.run.id,
      continuation.run.attemptToken,
      "execute",
      firstPause.gate.id,
    );
    const secondPause = repository.pauseRunForInput(
      continuation.run.id,
      continuation.run.attemptToken,
      {
        reason: "Confirm the final product name.",
        questions: [{ id: "confirmation", prompt: "What final name should I publish?" }],
        suggestedAssumptions: ["Use AgentOS."],
      },
    );
    if (secondPause.kind !== "waiting") throw new Error("Expected a waiting gate");
    const other = repository.ingest({
      ...envelope,
      source_event_id: "api-other-item",
      title: "Other item",
    });

    const detailResponse = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });
    const otherDetailResponse = await server.inject({
      method: "GET",
      url: `/api/work-items/${other.id}`,
      headers: readHeaders,
    });

    expect(detailResponse.statusCode).toBe(200);
    expect(detailResponse.json().humanGates).toEqual([
      expect.objectContaining({
        id: firstPause.gate.id,
        status: "responded",
        requestHash: firstPause.gate.requestHash,
      }),
      expect.objectContaining({
        id: secondPause.gate.id,
        status: "pending",
        requestHash: secondPause.gate.requestHash,
      }),
    ]);
    expect(otherDetailResponse.json().humanGates).toEqual([]);

    for (const payload of [
      { requestHash: `sha256:${"0".repeat(64)}`, response: "AgentOS", decidedBy: "local-user" },
      { requestHash: secondPause.gate.requestHash, response: "   ", decidedBy: "local-user" },
    ]) {
      const rejected = await server.inject({
        method: "POST",
        url: `/api/human-gates/${secondPause.gate.id}/respond`,
        headers: mutationHeaders,
        payload,
      });
      expect([400, 409]).toContain(rejected.statusCode);
      expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
      expect(repository.listHumanGates(item.id).at(-1)).toMatchObject({ status: "pending" });
    }

    const crossItem = await server.inject({
      method: "POST",
      url: `/api/human-gates/${secondPause.gate.id}/respond`,
      headers: mutationHeaders,
      payload: {
        workItemId: other.id,
        requestHash: secondPause.gate.requestHash,
        response: "AgentOS",
        decidedBy: "local-user",
      },
    });
    expect(crossItem.statusCode).toBe(400);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_input");
    expect(repository.getWorkItem(other.id)?.state).toBe("inbox");
    expect(repository.listHumanGates(item.id).at(-1)).toMatchObject({ status: "pending" });

    const responded = await server.inject({
      method: "POST",
      url: `/api/human-gates/${secondPause.gate.id}/respond`,
      headers: mutationHeaders,
      payload: {
        requestHash: secondPause.gate.requestHash,
        response: "AgentOS",
        decidedBy: "local-user",
      },
    });
    expect(responded.statusCode).toBe(200);
    expect(responded.json()).toEqual({
      gate: expect.objectContaining({
        id: secondPause.gate.id,
        status: "responded",
        requestHash: secondPause.gate.requestHash,
        response: { response: "AgentOS" },
      }),
      workItem: expect.objectContaining({ id: item.id, state: "ready" }),
    });

    const beforeDuplicate = repository.listHumanGates(item.id);
    const duplicate = await server.inject({
      method: "POST",
      url: `/api/human-gates/${secondPause.gate.id}/respond`,
      headers: mutationHeaders,
      payload: {
        requestHash: secondPause.gate.requestHash,
        response: "Duplicate",
        decidedBy: "local-user",
      },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(repository.listHumanGates(item.id)).toEqual(beforeDuplicate);
    expect(repository.getWorkItem(item.id)?.state).toBe("ready");
  });

  it("cancels a pending input gate with its expected request hash", async () => {
    const { repository, server } = createApi();
    const item = repository.ingest({
      ...envelope,
      workflow: "general",
      mode: "direct",
      yolo: false,
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      reason: "Choose a name.",
      questions: [{ id: "name", prompt: "What name should I use?" }],
      suggestedAssumptions: [],
    });
    if (paused.kind !== "waiting") throw new Error("Expected a waiting gate");

    const response = await server.inject({
      method: "POST",
      url: `/api/human-gates/${paused.gate.id}/cancel`,
      headers: mutationHeaders,
      payload: { requestHash: paused.gate.requestHash, decidedBy: "local-user" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      gate: expect.objectContaining({ id: paused.gate.id, status: "cancelled" }),
      workItem: expect.objectContaining({ id: item.id, state: "cancelled" }),
    });
    const detail = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });
    expect(detail.json().notifications).toEqual([]);
  });

  it("serves only persisted artifacts contained by their private run directory", async () => {
    const { database, repository, server, directory } = createApi();
    const item = repository.ingest(envelope);
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    const runDirectory = join(directory, "runs", claim.run.id);
    mkdirSync(runDirectory, { recursive: true });
    const artifactPath = join(runDirectory, "final.txt");
    writeFileSync(artifactPath, "contained artifact");
    const outsidePath = join(directory, "outside.txt");
    writeFileSync(outsidePath, "must not escape");
    const insert = database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      "artifact-contained",
      item.id,
      claim.run.id,
      "agent.final_text",
      artifactPath,
      JSON.stringify({ media_type: "text/plain" }),
      new Date().toISOString(),
    );
    insert.run(
      "artifact-outside",
      item.id,
      claim.run.id,
      "agent.final_text",
      outsidePath,
      JSON.stringify({ media_type: "text/plain" }),
      new Date().toISOString(),
    );

    const response = await server.inject({
      method: "GET",
      url: "/api/artifacts/artifact-contained",
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("contained artifact");
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.headers["content-disposition"]).toBe('inline; filename="final.txt"');
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toBe(
      "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect((await server.inject({
      method: "GET",
      url: "/api/artifacts/artifact-contained",
      headers: { host: "127.0.0.1:4310" },
    })).statusCode).toBe(401);
    expect((await server.inject({
      method: "GET",
      url: "/api/artifacts/artifact-outside",
      headers: readHeaders,
    })).statusCode).toBe(404);
  });

  it("exposes safe Research artifact metadata and verifies stored bytes before download", async () => {
    const { database, repository, server, directory } = createApi();
    const item = repository.ingest({
      ...envelope,
      source_event_id: "api-research-artifact",
      workflow: "research",
      mode: "direct",
      payload: { instructions: "Research safely." },
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "fake" })!;
    const runDirectory = join(directory, "runs", claim.run.id);
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    const artifactPath = join(runDirectory, "research-report.md");
    const content = "# Safe report\n\nCited. [source:s1]\n";
    writeFileSync(artifactPath, content, { mode: 0o600 });
    chmodSync(artifactPath, 0o400);
    const hash = createHash("sha256").update(content).digest("hex");
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "research-report-api",
      item.id,
      claim.run.id,
      "research.report",
      artifactPath,
      JSON.stringify({
        label: "Research report",
        media_type: "text/markdown",
        bytes: Buffer.byteLength(content),
        sha256: hash,
        execution_invocation_id: "execution-safe-id",
      }),
      new Date().toISOString(),
    );

    const detail = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: readHeaders,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().artifacts).toEqual([
      expect.objectContaining({
        id: "research-report-api",
        kind: "research.report",
        metadata: expect.objectContaining({ sha256: hash, bytes: Buffer.byteLength(content) }),
      }),
    ]);
    expect(detail.body).not.toContain("install-secret");

    const download = await server.inject({
      method: "GET",
      url: "/api/artifacts/research-report-api",
      headers: readHeaders,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe(content);
    expect(download.headers["content-security-policy"]).toContain("sandbox");

    chmodSync(artifactPath, 0o600);
    writeFileSync(artifactPath, "# Tampered\n", "utf8");
    chmodSync(artifactPath, 0o400);
    expect((await server.inject({
      method: "GET",
      url: "/api/artifacts/research-report-api",
      headers: readHeaders,
    })).statusCode).toBe(404);
  });

  it.each([
    ["HTML", "hostile.html", "text/html", "<script>document.body.textContent = 'executed'</script>"],
    ["SVG", "hostile.svg", "image/svg+xml", "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"document.body.textContent='executed'\"/>"],
  ])("forces hostile %s artifacts to download under a restrictive sandbox", async (_label, filename, mediaType, body) => {
    const { database, repository, server, directory } = createApi();
    const item = repository.ingest(envelope);
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    const runDirectory = join(directory, "runs", claim.run.id);
    mkdirSync(runDirectory, { recursive: true });
    const artifactPath = join(runDirectory, filename);
    writeFileSync(artifactPath, body);
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      `artifact-${filename}`,
      item.id,
      claim.run.id,
      "hostile",
      artifactPath,
      JSON.stringify({ media_type: mediaType }),
      new Date().toISOString(),
    );

    const response = await server.inject({
      method: "GET",
      url: `/api/artifacts/artifact-${filename}`,
      headers: readHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(body);
    expect(response.headers["content-type"]).toContain(mediaType);
    expect(response.headers["content-disposition"]).toBe(`attachment; filename="${filename}"`);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toBe(
      "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
    );
  });

  it("serves an authenticated artifact through the session cookie", async () => {
    const { database, repository, server, directory } = createApi();
    const item = repository.ingest(envelope);
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "codex" })!;
    const runDirectory = join(directory, "runs", claim.run.id);
    mkdirSync(runDirectory, { recursive: true });
    const artifactPath = join(runDirectory, "session.txt");
    writeFileSync(artifactPath, "cookie artifact");
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "artifact-session",
      item.id,
      claim.run.id,
      "agent.final_text",
      artifactPath,
      JSON.stringify({ media_type: "text/plain" }),
      new Date().toISOString(),
    );
    const cookie = await login(server);
    const response = await server.inject({
      method: "GET",
      url: "/api/artifacts/artifact-session",
      headers: { host: "127.0.0.1:4310", cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("cookie artifact");
  });

  it("rejects mutations without the exact credentials or from a foreign origin", async () => {
    const { server } = createApi();
    const missingBearer = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        "x-agentos-csrf": "csrf-token",
      },
      payload: envelope,
    });
    const foreignOrigin = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: { ...mutationHeaders, origin: "https://evil.example" },
      payload: envelope,
    });
    const missingCsrf = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        host: "127.0.0.1:4310",
        authorization: "Bearer install-secret",
        origin: "http://127.0.0.1:4310",
      },
      payload: envelope,
    });
    const missingOrigin = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        authorization: "Bearer install-secret",
        host: "127.0.0.1:4310",
        "x-agentos-csrf": "csrf-token",
      },
      payload: envelope,
    });

    expect(missingBearer.statusCode).toBe(401);
    expect(foreignOrigin.statusCode).toBe(403);
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingOrigin.statusCode).toBe(403);
  });

  it("enforces the canonical Host on every request and bearer auth on confidential reads", async () => {
    const { repository, server } = createApi();
    repository.ingest(envelope);

    const evilStatic = await server.inject({
      method: "GET",
      url: "/",
      headers: { host: "evil.example" },
    });
    const evilRead = await server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: { host: "evil.example", authorization: "Bearer install-secret" },
    });
    const unauthenticatedRead = await server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: { host: "127.0.0.1:4310" },
    });
    const authenticatedRead = await server.inject({
      method: "GET",
      url: "/api/work-items",
      headers: readHeaders,
    });

    expect(evilStatic.statusCode).toBe(403);
    expect(evilRead.statusCode).toBe(403);
    expect(unauthenticatedRead.statusCode).toBe(401);
    expect(authenticatedRead.statusCode).toBe(200);
  });

  it("aborts an active adapter through the cancel route", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-api-cancel-"));
    const database = openDatabase(join(directory, "agentos.sqlite"));
    const repository = new AgentRepository(database);
    const item = repository.ingest({ ...envelope, requested_engine: "fake" });
    repository.transition(item.id, "ready");
    let adapterSawAbort = false;
    const adapter: AgentAdapter = {
      ...readyFakeAdapter,
      name: "fake",
      start: (_request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              adapterSawAbort = true;
              resolve({ status: "cancelled", output: "" });
            },
            { once: true },
          );
        }),
    };
    const worker = new Worker(repository, { adapters: [adapter] });
    const server = buildServer({
      repository,
      runtimeDirectory: directory,
      worker,
      secret: "install-secret",
      csrfToken: "csrf-token",
      allowedOrigins: ["http://127.0.0.1:4310"],
    });
    cleanups.push(async () => {
      await worker.stop();
      await server.close();
      database.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const tick = worker.tick();
    while (repository.getWorkItem(item.id)?.state !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const response = await server.inject({
      method: "POST",
      url: `/api/work-items/${item.id}/cancel`,
      headers: mutationHeaders,
    });
    await tick;

    expect(response.statusCode).toBe(200);
    expect(response.json().state).toBe("cancelled");
    expect(adapterSawAbort).toBe(true);
    expect(repository.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("rejects read requests from non-loopback clients", async () => {
    const { server } = createApi();
    const response = await server.inject({
      method: "GET",
      url: "/api/work-items",
      remoteAddress: "192.0.2.10",
      headers: readHeaders,
    });
    expect(response.statusCode).toBe(403);
  });
});

describe("runtime installation", () => {
  it("rejects noncanonical production listen addresses", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-address-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));

    await expect(
      startAgentOS({ runtimeDirectory: join(parent, "host"), host: "0.0.0.0" }),
    ).rejects.toThrow("127.0.0.1:4310");
    await expect(
      startAgentOS({ runtimeDirectory: join(parent, "port"), port: 4311 }),
    ).rejects.toThrow("127.0.0.1:4310");
  });

  it("creates a private runtime directory and install secret", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-config-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const runtimeDirectory = join(parent, "runtime");

    const config = ensureRuntime({ runtimeDirectory });

    expect(statSync(runtimeDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(config.secretPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(config.secretPath, "utf8")).toBe(config.secret);
    expect(Buffer.from(config.secret, "hex")).toHaveLength(32);
  });
});
