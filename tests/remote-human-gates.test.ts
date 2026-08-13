import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/api/server.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-remote-gates-api-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  const repository = new AgentRepository(database);
  const server = buildServer({
    repository,
    runtimeDirectory: directory,
    secret: "install-secret",
    csrfToken: "csrf-token",
    allowedOrigins: ["http://127.0.0.1:4310"],
  });
  cleanups.push(async () => {
    await server.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const pauseRemoteInput = (sourceEventId: string) => {
    const item = repository.ingest({
      source: "test",
      source_event_id: sourceEventId,
      title: "Remote input",
      workflow: "general",
      mode: "direct",
      payload: { instructions: "Run remotely" },
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "cursor_cloud_fixture" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const resolvedProfile = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution", "background"],
      classification: "internal",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } });
    repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile,
    });
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      questions: [{ id: "scope", prompt: `Which scope for ${sourceEventId}?` }],
      reason: "Scope is ambiguous",
      suggestedAssumptions: [],
    });
    if (paused.kind !== "waiting") throw new Error("Expected input pause");
    return { item, claim, gate: paused.gate };
  };

  const pauseRemoteOutputReview = (sourceEventId: string) => {
    const item = repository.ingest({
      source: "test",
      source_event_id: sourceEventId,
      title: "Remote review",
      workflow: "general",
      mode: "direct",
      payload: { instructions: "Run remotely" },
    });
    repository.transition(item.id, "ready");
    const claim = repository.claimNext({ engine: "cursor_cloud_fixture" })!;
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "execute", "running");
    const resolvedProfile = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution", "background"],
      classification: "internal",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } });
    const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile,
    });
    repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: "Remote draft", artifacts: [] },
    });
    const payload = { output: "Remote draft" };
    repository.finishRun(claim.run.id, claim.run.attemptToken, {
      state: "needs_review",
      output: "Remote draft",
      review: {
        action: "agent.output",
        payload,
        payloadHash: repository.reviewPayloadHash(payload),
      },
    });
    return { item, review: repository.listReviews(item.id)[0]! };
  };

  return { database, repository, server, pauseRemoteInput, pauseRemoteOutputReview };
}

const mutationHeaders = {
  host: "127.0.0.1:4310",
  authorization: "Bearer install-secret",
  origin: "http://127.0.0.1:4310",
  "x-agentos-csrf": "csrf-token",
};

describe("remote human gate API", () => {
  it("fails closed for stale, replayed, mismatched, and already-consumed remote decisions", async () => {
    const { database, repository, server, pauseRemoteInput } = fixture();
    const wrongHash = pauseRemoteInput("wrong-hash");
    const stale = pauseRemoteInput("stale");
    const mismatched = pauseRemoteInput("mismatched");
    const accepted = pauseRemoteInput("accepted");

    database.prepare("UPDATE work_items SET state = 'ready' WHERE id = ?").run(stale.item.id);

    const post = (id: string, requestHash: string) => server.inject({
      method: "POST",
      url: `/api/human-gates/${id}/respond`,
      headers: mutationHeaders,
      payload: { requestHash, response: "Use fixture scope", decidedBy: "local-user" },
    });

    expect((await post(wrongHash.gate.id, `sha256:${"0".repeat(64)}`)).statusCode).toBe(409);
    expect((await post(stale.gate.id, stale.gate.requestHash)).statusCode).toBe(409);
    expect((await post(mismatched.gate.id, wrongHash.gate.requestHash)).statusCode).toBe(409);

    const acceptedResponse = await post(accepted.gate.id, accepted.gate.requestHash);
    expect(acceptedResponse.statusCode).toBe(200);
    expect(acceptedResponse.json().gate).not.toHaveProperty("binding");
    expect(acceptedResponse.json().gate).not.toHaveProperty("bindingHash");
    expect((await post(accepted.gate.id, accepted.gate.requestHash)).statusCode).toBe(409);
    expect(repository.events(accepted.item.id).filter(({ type }) => type === "gate.responded")).toHaveLength(1);
  });

  it("does not expose internal gate or review bindings in work-item detail", async () => {
    const { server, pauseRemoteInput } = fixture();
    const { item } = pauseRemoteInput("projection");

    const response = await server.inject({
      method: "GET",
      url: `/api/work-items/${item.id}`,
      headers: { host: "127.0.0.1:4310", authorization: "Bearer install-secret" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().humanGates[0]).toMatchObject({ status: "pending" });
    expect(response.json().humanGates[0]).not.toHaveProperty("binding");
    expect(response.json().humanGates[0]).not.toHaveProperty("bindingHash");
  });

  it("binds remote review rejection on the server and rejects a replay", async () => {
    const { repository, server, pauseRemoteOutputReview } = fixture();
    const { item, review } = pauseRemoteOutputReview("remote-review");

    const reject = () => server.inject({
      method: "POST",
      url: `/api/reviews/${review.id}/reject`,
      headers: mutationHeaders,
      payload: { payloadHash: review.payloadHash, decidedBy: "local-user" },
    });
    const accepted = await reject();

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).not.toHaveProperty("binding");
    expect(repository.getWorkItem(item.id)?.state).toBe("blocked");
    expect((await reject()).statusCode).toBe(409);
  });
});
