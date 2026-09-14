import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildServer } from "../src/api/server.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";
import { classifyWorkflowPackPayload } from "../src/workflows/pack-context.js";

async function reservePort(): Promise<number> {
  const reservation = createNetServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  if (address === null || typeof address === "string") throw new Error("Unable to reserve browser-test port");
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

describe("operational Kanban browser", () => {
  let browser: Browser;
  let directory: string;
  let origin: string;
  let reviewItemId: string;
  let completedItemId: string;
  let articleItemId: string;
  let inputItemId: string;
  let planItemId: string;
  let server: ReturnType<typeof buildServer>;
  let database: ReturnType<typeof openDatabase>;
  let repository: AgentRepository;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "agentos-ui-browser-test-"));
    database = openDatabase(join(directory, "agentos.sqlite"));
    repository = new AgentRepository(database);

    const reviewItem = repository.ingest({
      source: "slack",
      source_event_id: "browser-review",
      title: "Review persisted browser output",
      workflow: "general",
      mode: "direct",
      yolo: false,
      payload: { instructions: "Inspect the persisted artifact" },
    });
    reviewItemId = reviewItem.id;
    repository.transition(reviewItem.id, "ready");
    const reviewRun = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(reviewRun.run.id, reviewRun.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(reviewRun.run.id, reviewRun.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(reviewRun.run.id, reviewRun.run.attemptToken, "execute", "running");
    const reviewPayload = { project: "PERSONAL", summary: "Publish browser output" };
    repository.finishRun(reviewRun.run.id, reviewRun.run.attemptToken, {
      state: "needs_review",
      output: "Actual persisted browser output",
      exitCode: 0,
      review: {
        action: "agent.output",
        payloadHash: repository.reviewPayloadHash(reviewPayload),
        payload: reviewPayload,
      },
    });
    const artifactDirectory = join(directory, "runs", reviewRun.run.id);
    mkdirSync(artifactDirectory, { recursive: true });
    const artifactPath = join(artifactDirectory, "persisted-browser-output.md");
    writeFileSync(artifactPath, "# Browser artifact opened");
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "artifact-browser",
      reviewItem.id,
      reviewRun.run.id,
      "markdown",
      artifactPath,
      JSON.stringify({ label: "Persisted browser output", media_type: "text/markdown" }),
      new Date().toISOString(),
    );
    const insertInvocation = database.prepare(`
      INSERT INTO agent_invocations (
        id, work_item_id, run_id, stage_key, role, sequence,
        profile_id, profile_version, profile_hash, adapter, provider_family,
        model_id, execution_location, status, started_at, ended_at, result_status, result_json
      ) VALUES (?, ?, ?, 'execute', ?, ?, ?, ?, ?, ?, ?, ?, 'local', 'finished', ?, ?, 'completed', ?)
    `);
    insertInvocation.run(
      "browser-planner-invocation",
      reviewItem.id,
      reviewRun.run.id,
      "planner",
      1,
      "claude_local",
      "1.0.0",
      "a".repeat(64),
      "claude_code_cli",
      "anthropic",
      null,
      "2026-08-11T12:00:00.000Z",
      "2026-08-11T12:00:01.000Z",
      JSON.stringify({ status: "completed", output: "browser-secret-fixture", artifacts: [] }),
    );
    insertInvocation.run(
      "browser-executor-invocation",
      reviewItem.id,
      reviewRun.run.id,
      "executor",
      2,
      "codex_local",
      "1.0.0",
      "b".repeat(64),
      "codex_cli",
      "openai",
      "gpt-5.6",
      "2026-08-11T12:00:02.000Z",
      "2026-08-11T12:00:03.000Z",
      JSON.stringify({ status: "completed", output: "Executed", artifacts: [] }),
    );

    const completedItem = repository.ingest({
      source: "manual",
      source_event_id: "browser-completed",
      title: "Completed browser work",
      workflow: "general",
      mode: "direct",
      yolo: false,
      payload: { instructions: "Remain terminal" },
    });
    completedItemId = completedItem.id;
    repository.transition(completedItem.id, "ready");
    const completedRun = repository.claimNext({ engine: "claude" })!;
    repository.transitionRunStage(
      completedRun.run.id,
      completedRun.run.attemptToken,
      "prepare",
      "running",
    );
    repository.transitionRunStage(
      completedRun.run.id,
      completedRun.run.attemptToken,
      "prepare",
      "passed",
    );
    repository.transitionRunStage(
      completedRun.run.id,
      completedRun.run.attemptToken,
      "execute",
      "running",
    );
    const completedPayload = { output: "Completed output", exit_code: 0 };
    repository.finishRun(completedRun.run.id, completedRun.run.attemptToken, {
      state: "needs_review",
      output: "Completed output",
      exitCode: 0,
      review: {
        action: "agent.output",
        payload: completedPayload,
        payloadHash: repository.reviewPayloadHash(completedPayload),
      },
    });
    const completedReview = repository
      .listReviews(completedItem.id)
      .find((review) => review.runId === completedRun.run.id)!;
    repository.approveReview(completedReview.id, completedReview.payloadHash, "browser-fixture");
    const hostileArtifactDirectory = join(directory, "runs", completedRun.run.id);
    mkdirSync(hostileArtifactDirectory, { recursive: true });
    const authenticatedMutation = `
      (async () => {
        const bootstrap = await fetch("/api/bootstrap", { credentials: "same-origin" });
        const { csrfToken } = await bootstrap.json();
        await fetch("/api/session/logout", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-agentos-csrf": csrfToken },
          body: "{}",
        });
      })();
    `;
    const hostileArtifacts = [
      {
        id: "artifact-hostile-html",
        filename: "hostile.html",
        mediaType: "text/html",
        body: `<!doctype html><script>${authenticatedMutation}</script>`,
      },
      {
        id: "artifact-hostile-svg",
        filename: "hostile.svg",
        mediaType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg"><script><![CDATA[${authenticatedMutation}]]></script></svg>`,
      },
    ];
    const insertHostileArtifact = database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const artifact of hostileArtifacts) {
      const artifactPath = join(hostileArtifactDirectory, artifact.filename);
      writeFileSync(artifactPath, artifact.body);
      insertHostileArtifact.run(
        artifact.id,
        completedItem.id,
        completedRun.run.id,
        "hostile",
        artifactPath,
        JSON.stringify({ label: artifact.filename, media_type: artifact.mediaType }),
        new Date().toISOString(),
      );
    }

    const articleItem = repository.ingest({
      source: "openclaw_article",
      source_event_id: `url:${"a".repeat(64)}`,
      title: "Published article snapshot",
      workflow: "article",
      payload: {
        raw_relative_path: "Research/karpathy-llm-wiki/raw/test-article--aaaaaaaaaaaa.md",
        canonical_url: "https://example.com/test-article",
        captured_at: "2026-08-05T14:30:00.000Z",
        capture_channel: "openclaw",
      },
      requested_engine: "fake",
      classification: "internal",
      project: "personal-knowledge",
    });
    articleItemId = articleItem.id;
    repository.transition(articleItem.id, "ready");
    const articleRun = repository.claimNext({ engine: "fake" })!;
    database.prepare("DELETE FROM run_stages WHERE run_id = ?").run(articleRun.run.id);
    database.prepare(`
      UPDATE runs
      SET workflow_id = NULL, workflow_version = NULL, selected_mode = NULL, resolved_mode = NULL,
          policy_snapshot_json = NULL, policy_snapshot_hash = NULL, yolo = 0, reduced_deliberation = 0
      WHERE id = ?
    `).run(articleRun.run.id);
    const articleArtifactDirectory = join(directory, "runs", articleRun.run.id, "published", "wiki", "sources");
    mkdirSync(articleArtifactDirectory, { recursive: true });
    const articleArtifactPath = join(articleArtifactDirectory, "test-article--aaaaaaaaaaaa.md");
    writeFileSync(articleArtifactPath, "# Test article snapshot\n");
    database.prepare(`
      INSERT INTO artifacts (id, work_item_id, run_id, kind, path, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "artifact-article-snapshot",
      articleItem.id,
      articleRun.run.id,
      "obsidian.markdown",
      articleArtifactPath,
      JSON.stringify({
        label: "wiki/sources/test-article--aaaaaaaaaaaa.md",
        media_type: "text/markdown",
        vault_relative_path: "wiki/sources/test-article--aaaaaaaaaaaa.md",
      }),
      new Date().toISOString(),
    );
    repository.finishRun(articleRun.run.id, articleRun.run.attemptToken, {
      state: "completed",
      output: "Published article knowledge.",
      exitCode: 0,
    });

    const inputItem = repository.ingest({
      source: "manual",
      source_event_id: "browser-needs-input",
      title: "Name the local agent",
      workflow: "general",
      mode: "direct",
      yolo: false,
      payload: { instructions: "Publish the selected product name" },
    });
    inputItemId = inputItem.id;
    repository.transition(inputItem.id, "ready");
    const inputRun = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(inputRun.run.id, inputRun.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(inputRun.run.id, inputRun.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(inputRun.run.id, inputRun.run.attemptToken, "execute", "running");
    const remoteProfile = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution", "background"],
      classification: "internal",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } });
    const remoteInvocation = repository.startAgentInvocation(inputRun.run.id, inputRun.run.attemptToken, {
      workItemId: inputItem.id,
      stageKey: "execute",
      role: "executor",
      resolvedProfile: remoteProfile,
    });
    const remoteJob = repository.createOrGetRemoteJob({
      invocationId: remoteInvocation.id,
      idempotencyKey: "browser-remote-input",
      request: {
        idempotencyKey: "browser-remote-input",
        prompt: "Ask for input",
        cwd: directory,
        homeDirectory: directory,
      },
    });
    repository.markRemoteDispatch(remoteJob.id, {
      remoteJobId: "browser-remote-job",
      cursor: 0,
      status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "product-name", prompt: "Which product name should I use?" }],
        reason: "The product name is ambiguous.",
        suggestedAssumptions: ["Use the repository name."],
      },
    });
    const paused = repository.pauseRunForInput(inputRun.run.id, inputRun.run.attemptToken, {
      reason: "The product name is ambiguous.",
      questions: [{ id: "product-name", prompt: "Which product name should I use?" }],
      suggestedAssumptions: ["Use the repository name."],
    });
    if (paused.kind !== "waiting") throw new Error("Expected browser input gate");

    const planItem = repository.ingest({
      source: "manual",
      source_event_id: "browser-plan-review",
      title: "Review the persisted plan",
      workflow: "general",
      mode: "plan",
      yolo: false,
      payload: { instructions: "Add release safeguards" },
    });
    planItemId = planItem.id;
    repository.transition(planItem.id, "ready");
    const planRun = repository.claimNext({ engine: "codex" })!;
    repository.transitionRunStage(planRun.run.id, planRun.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(planRun.run.id, planRun.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(planRun.run.id, planRun.run.attemptToken, "plan", "running");
    const planContent = "# Release plan\n\n1. Add rollback steps.";
    const planDirectory = join(directory, "runs", planRun.run.id, "plans", "round-1");
    mkdirSync(planDirectory, { recursive: true, mode: 0o700 });
    const planPath = join(planDirectory, "plan.md");
    writeFileSync(planPath, planContent, { encoding: "utf8", mode: 0o600 });
    chmodSync(planPath, 0o400);
    const planHash = createHash("sha256").update(planContent, "utf8").digest("hex");
    const planArtifact = repository.recordRunArtifact(planRun.run.id, planRun.run.attemptToken, {
      kind: "agent.plan",
      path: planPath,
      metadata: {
        label: "Release plan",
        media_type: "text/markdown",
        sha256: planHash,
        bytes: Buffer.byteLength(planContent, "utf8"),
      },
    });
    repository.pauseRunForPlanReview(planRun.run.id, planRun.run.attemptToken, {
      artifactId: planArtifact.id,
      artifactHash: planHash,
    });

    const port = await reservePort();
    origin = `http://127.0.0.1:${port}`;
    server = buildServer({
      repository,
      secret: "browser-install-secret",
      csrfToken: "initial-browser-csrf",
      runtimeDirectory: directory,
      allowedOrigins: [origin],
    });
    await server.listen({ host: "127.0.0.1", port });
    browser = await chromium.launch({ headless: true });
  }, 20_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    database?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("renders cards and persisted operational detail, filters actions, and restores focus on Escape", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(origin);
    await page.waitForSelector("#session-login-form:visible");
    await expect(page.locator("#session-username").inputValue()).resolves.toBe("agentos-local");
    await page.fill("#session-secret", "wrong-secret");
    await page.locator("#session-login-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
    await expect(page.locator("#session-login-form").isVisible()).resolves.toBe(true);
    await expect(page.locator("#board-status").textContent()).resolves.toContain("Unauthorized");

    await page.fill("#session-secret", "browser-install-secret");
    await page.locator("#session-login-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
    await page.waitForSelector(`.run-card[data-id="${reviewItemId}"]`);
    await expect(page.locator("#session-secret").inputValue()).resolves.toBe("");
    await expect(page.locator("#session-login-form").isHidden()).resolves.toBe(true);
    await expect(page.locator("#session-logout").isVisible()).resolves.toBe(true);

    await page.reload();
    await page.waitForSelector(`.run-card[data-id="${reviewItemId}"]`);
    await expect(page.locator("#session-login-form").isHidden()).resolves.toBe(true);
    await expect(page.locator("#session-secret").inputValue()).resolves.toBe("");

    await expect(page.locator(".lane").count()).resolves.toBe(4);
    await expect(page.locator(`.queue-item[data-id="${reviewItemId}"]`).count()).resolves.toBe(1);
    await expect(page.locator(`.queue-item[data-id="${completedItemId}"]`).count()).resolves.toBe(0);
    await expect(page.locator(`.history-item[data-id="${completedItemId}"]`).count()).resolves.toBe(1);
    await expect(page.locator(`.history-item[data-id="${articleItemId}"]`).count()).resolves.toBe(1);
    expect(await page.locator(".lane-count").allTextContents()).toEqual(["0", "0", "1", "2"]);
    await expect(page.locator("#attention-count").textContent()).resolves.toBe("3");
    await expect(page.locator("[data-queue-count=attention]").textContent()).resolves.toBe("3");
    await expect(page.getByRole("button", { name: "Attention" }).getAttribute("aria-pressed")).resolves.toBe("true");

    const reviewCard = page.locator(`.run-card[data-id="${reviewItemId}"]`);
    await expect(reviewCard.locator("h3").textContent()).resolves.toBe("Review persisted browser output");
    await expect(reviewCard.locator(".card-stamp").textContent()).resolves.toBe("slack");
    await expect(reviewCard.locator(".attempt-tick.is-filled").count()).resolves.toBe(1);

    await reviewCard.click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent !== "Loading…");
    expect(await page.locator("#detail-content .detail-section > h3").allTextContents()).toEqual([
      "Execution",
      "Available actions",
      "Agent invocations",
      "Attention",
      "Output",
      "Artifacts",
      "Instructions",
      "Runs",
      "Reviews",
      "Event timeline",
    ]);
    expect(await page.locator(".execution-stage").allTextContents()).toEqual([
      "Prepare",
      "Plan",
      "Plan review",
      "Execute",
      "Review",
    ]);
    await expect(page.locator('.execution-stage[data-status="current"]').textContent()).resolves.toBe("Review");
    const engineFact = page.locator(".detail-fact").filter({ hasText: "Engine" });
    await expect(engineFact.locator(".detail-value").textContent()).resolves.toBe("codex");
    await expect(page.locator(".output").last().textContent()).resolves.toBe("Actual persisted browser output");
    const invocationRecords = page.locator("[data-agent-invocation]");
    await expect(invocationRecords.count()).resolves.toBe(2);
    await expect(invocationRecords.nth(0).textContent()).resolves.toContain("planner");
    await expect(invocationRecords.nth(0).textContent()).resolves.toContain("claude_local@1.0.0");
    await expect(invocationRecords.nth(0).textContent()).resolves.toContain("anthropic");
    await expect(invocationRecords.nth(0).textContent()).resolves.not.toContain("gpt-5.6");
    await expect(invocationRecords.nth(1).textContent()).resolves.toContain("executor");
    await expect(invocationRecords.nth(1).textContent()).resolves.toContain("codex_local@1.0.0");
    await expect(invocationRecords.nth(1).textContent()).resolves.toContain("openai");
    await expect(invocationRecords.nth(1).textContent()).resolves.toContain("gpt-5.6");
    await expect(page.locator("#detail-content").textContent()).resolves.not.toContain("browser-secret-fixture");
    await expect(page.locator(".review-payload").textContent()).resolves.toContain('"summary": "Publish browser output"');
    await expect(page.locator(".review-status").textContent()).resolves.toBe("pending");
    await expect(page.locator(".artifact-list a").textContent()).resolves.toBe("Persisted browser output · markdown");
    await expect(page.locator(".artifact-list a").getAttribute("href")).resolves.toBe("/api/artifacts/artifact-browser");
    const artifactResponse = page.context().waitForEvent("response", { predicate: (response) => (
      response.url() === `${origin}/api/artifacts/artifact-browser`
    ) });
    const artifactPopup = page.waitForEvent("popup");
    await page.locator(".artifact-list a").click();
    const openedArtifact = await artifactResponse;
    expect(openedArtifact.status()).toBe(200);
    expect((await openedArtifact.request().allHeaders()).authorization).toBeUndefined();
    expect((await openedArtifact.request().allHeaders()).cookie).toContain("agentos_session=");
    const popup = await artifactPopup;
    await popup.waitForFunction(() => document.body.textContent?.includes("# Browser artifact opened"));
    await popup.close();
    expect(await page.locator(".detail-actions button").allTextContents()).toEqual([
      "Cancel run",
      "Approve agent.output",
      "Reject",
    ]);

    await page.keyboard.press("Escape");
    await expect(page.locator("#detail-drawer").getAttribute("hidden")).resolves.not.toBeNull();
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-id"))).toBe(reviewItemId);

    await page.locator(`.history-item[data-id="${completedItemId}"]`).click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent === "Completed browser work");
    expect(await page.locator(".execution-stage").allTextContents()).toEqual([
      "Prepare",
      "Plan",
      "Plan review",
      "Execute",
      "Review",
    ]);
    expect(await page.locator('.execution-stage[data-status="complete"]').count()).toBe(5);
    await expect(page.locator(".detail-actions button").count()).resolves.toBe(0);
    await expect(page.locator(".detail-actions").textContent()).resolves.toContain("No actions are valid in this state.");

    await page.keyboard.press("Escape");
    await page.locator(`.history-item[data-id="${articleItemId}"]`).click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent === "Published article snapshot");
    expect(await page.locator(".execution-stage").allTextContents()).toEqual([
      "Captured",
      "Planned",
      "Running",
      "Human review",
      "Published",
    ]);
    await expect(page.locator('.execution-stage').last().getAttribute("data-status")).resolves.toBe("complete");
    await expect(page.locator('.artifact-list a').textContent()).resolves.toBe(
      "wiki/sources/test-article--aaaaaaaaaaaa.md · obsidian.markdown",
    );
    await expect(page.locator('.artifact-list a').getAttribute("href")).resolves.toBe(
      "/api/artifacts/artifact-article-snapshot",
    );
    expect(await page.locator(".lane-count").allTextContents()).toEqual(["0", "0", "1", "2"]);
    await expect(page.locator("#attention-count").textContent()).resolves.toBe("3");
    await expect(page.locator("[data-queue-count=attention]").textContent()).resolves.toBe("3");
    await page.close();
  }, 20_000);

  it("downloads active artifacts without executing their authenticated mutation", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.run-card[data-id="${reviewItemId}"]`);

    for (const { id, filename } of [
      { id: "artifact-hostile-html", filename: "hostile.html" },
      { id: "artifact-hostile-svg", filename: "hostile.svg" },
    ]) {
      await page.evaluate(({ id: artifactId }) => {
        const link = document.createElement("a");
        link.dataset.hostileArtifact = artifactId;
        link.href = `/api/artifacts/${artifactId}`;
        link.target = "_blank";
        link.textContent = artifactId;
        document.body.append(link);
      }, { id });
      const downloadPromise = page.waitForEvent("download", { timeout: 2_000 });
      await page.locator(`[data-hostile-artifact="${id}"]`).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(filename);
      await download.path();
    }

    const sessionStatus = await page.evaluate(async () => (await fetch("/api/work-items")).status);
    expect(sessionStatus).toBe(200);
    await page.close();
  }, 20_000);

  it("removes a pairing fragment before exchange and logs out immediately", async () => {
    const pairing = await server.inject({
      method: "POST",
      url: "/api/session/pairings",
      headers: { host: new URL(origin).host, authorization: "Bearer browser-install-secret" },
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${origin}/#pair=${pairing.json().pairingToken}`);
    await expect.poll(() => page.url()).toBe(`${origin}/`);
    await page.waitForSelector(`.run-card[data-id="${reviewItemId}"]`);
    await page.locator("#session-logout").click();
    await page.waitForSelector("#session-login-form:visible");
    const status = await page.evaluate(async () => (await fetch("/api/work-items")).status);
    expect(status).toBe(401);
    await page.close();
  }, 20_000);

  it("keeps the authenticated UI available when logout fails", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(() => {
      window.addEventListener("unhandledrejection", (event) => {
        document.documentElement.dataset.unhandledRejection = String(event.reason);
      });
    });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.run-card[data-id="${reviewItemId}"]`);
    await page.route("**/api/session/logout", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated logout failure" }),
      });
    });

    const failedLogout = page.waitForResponse((response) => (
      response.url() === `${origin}/api/session/logout` && response.status() === 503
    ));
    await page.locator("#session-logout").click();
    await failedLogout;

    await expect(page.locator("#session-login-form").isHidden()).resolves.toBe(true);
    await expect(page.locator("#session-logout").isVisible()).resolves.toBe(true);
    await expect(page.locator("#board-status").textContent()).resolves.toBe(
      "Log out failed: Simulated logout failure",
    );
    await expect(page.locator("html").getAttribute("data-unhandled-rejection")).resolves.toBeNull();
    await page.unroute("**/api/session/logout");
    const sessionStatus = await page.evaluate(async () => (await fetch("/api/work-items")).status);
    expect(sessionStatus).toBe(200);
    await page.close();
  }, 20_000);

  it("sends the session cookie, current CSRF token, and browser Origin for mutations", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(origin);
    const bootstrapResponse = page.waitForResponse((response) => (
      response.url() === `${origin}/api/bootstrap` && response.status() === 200
    ));
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    const bootstrap = await (await bootstrapResponse).json();
    await page.locator(`.run-card[data-id="${reviewItemId}"]`).click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent === "Review persisted browser output");

    const mutationRequest = page.waitForRequest((request) => (
      request.method() === "POST"
      && request.url().startsWith(`${origin}/api/reviews/`)
      && request.url().endsWith("/approve")
    ));
    await page.getByRole("button", { name: "Approve agent.output" }).click();
    const request = await mutationRequest;
    const headers = await request.allHeaders();

    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toContain("agentos_session=");
    expect(headers.origin).toBe(origin);
    expect(headers["x-agentos-csrf"]).toBe(bootstrap.csrfToken);
    expect(request.postDataJSON()).toEqual({
      decidedBy: "local-user",
      payloadHash: "sha256:5046b26efc92db9af227fd6a22293eafe935d89135154ae4c61dbe08512c0974",
    });
    expect(bootstrap.csrfToken).not.toBe("initial-browser-csrf");
    expect(bootstrap.expiresAt).toBeGreaterThan(Date.now());
    await page.waitForFunction(
      (id) => document.querySelector(`.history-item[data-id="${id}"]`)?.getAttribute("data-state") === "completed",
      reviewItemId,
    );
    await page.close();
  }, 20_000);

  it("responds to a persisted input gate without losing a rejected response", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.run-card[data-id="${inputItemId}"]`);

    await expect(page.locator(`.queue-item[data-id="${inputItemId}"] .queue-state`).textContent()).resolves.toBe("Input requested");
    await page.locator(`.run-card[data-id="${inputItemId}"]`).click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent === "Name the local agent");
    await expect(page.getByText("The product name is ambiguous.", { exact: true }).count()).resolves.toBe(1);
    await expect(page.getByText("Which product name should I use?", { exact: true }).count()).resolves.toBe(1);
    await expect(page.getByText("Use the repository name.", { exact: true }).count()).resolves.toBe(1);
    await expect(page.getByRole("button", { name: "Approve agent.output" }).count()).resolves.toBe(0);
    await expect(page.getByRole("button", { name: "Respond and continue" }).count()).resolves.toBe(1);
    await expect(page.locator("[data-remote-job]").count()).resolves.toBe(1);
    await expect(page.locator("[data-remote-job]").textContent()).resolves.toContain("Waiting for human");
    await expect(page.locator("[data-attention-notification]").textContent()).resolves.toContain("Input requested");

    const responseField = page.getByLabel("Response");
    const respondButton = page.getByRole("button", { name: "Respond and continue" });
    await responseField.scrollIntoViewIfNeeded();
    await respondButton.scrollIntoViewIfNeeded();
    await expect(responseField.isVisible()).resolves.toBe(true);
    await expect(respondButton.isVisible()).resolves.toBe(true);
    await responseField.fill("AgentOS");

    await page.route("**/api/human-gates/*/respond", async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Input gate request hash mismatch" }),
      });
    }, { times: 1 });
    const rejectedResponse = page.waitForResponse((response) => (
      response.status() === 409 && /\/api\/human-gates\/[^/]+\/respond$/.test(response.url())
    ));
    await respondButton.click();
    await rejectedResponse;
    await expect(page.locator("#detail-content .form-error").textContent()).resolves.toContain("Input gate request hash mismatch");
    await expect(responseField.inputValue()).resolves.toBe("AgentOS");

    await responseField.focus();
    await responseField.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(3, 3));
    const previousField = await responseField.elementHandle();
    const refreshedDetail = page.waitForResponse((response) => (
      response.request().method() === "GET"
      && response.url() === `${origin}/api/work-items/${inputItemId}`
    ));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await refreshedDetail;
    await page.waitForFunction((field) => !field?.isConnected, previousField);
    await expect(responseField.inputValue()).resolves.toBe("AgentOS");
    await expect(page.locator("#detail-content .form-error").textContent()).resolves.toContain("Input gate request hash mismatch");
    await expect(responseField.evaluate((field: HTMLTextAreaElement) => ({
      focused: document.activeElement === field,
      selectionStart: field.selectionStart,
      selectionEnd: field.selectionEnd,
    }))).resolves.toEqual({ focused: true, selectionStart: 3, selectionEnd: 3 });

    const responseRequest = page.waitForRequest((request) => (
      request.method() === "POST" && /\/api\/human-gates\/[^/]+\/respond$/.test(request.url())
    ));
    await respondButton.click();
    const request = await responseRequest;
    expect(request.postDataJSON()).toEqual({
      requestHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      response: "AgentOS",
      decidedBy: "local-user",
    });
    await page.waitForFunction(() => document.querySelector("#detail-state")?.textContent === "Ready");
    await expect(page.locator(`.run-card[data-id="${inputItemId}"]`).getAttribute("data-state")).resolves.toBe("ready");
    expect(await page.evaluate(() => document.querySelector("#detail-drawer")?.contains(document.activeElement))).toBe(true);
    await page.close();
  }, 20_000);

  it("injects planning controls and retains failed plan revision input across refresh", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.run-card[data-id="${planItemId}"]`);

    await page.locator("#open-new-work").click();
    const mode = page.getByLabel("Planning mode");
    const yolo = page.getByLabel("YOLO");
    await expect(mode.isVisible()).resolves.toBe(true);
    await expect(yolo.isVisible()).resolves.toBe(true);
    expect(await mode.locator("option").allTextContents()).toEqual([
      "Workflow default",
      "Direct",
      "Plan",
      "Deliberate",
    ]);
    await mode.selectOption("plan");
    await yolo.check();
    await page.keyboard.press("Escape");

    await page.locator(`.run-card[data-id="${planItemId}"]`).click();
    await page.waitForFunction(() => document.querySelector("#detail-title")?.textContent === "Review the persisted plan");
    await expect(page.getByText("general@2.0.0", { exact: true }).count()).resolves.toBe(1);
    await page.waitForFunction(() => [...document.querySelectorAll("#detail-content h3")]
      .some((heading) => heading.textContent === "Plan artifacts"));
    await expect(page.getByRole("heading", { name: "Plan artifacts" }).count()).resolves.toBe(1);
    await expect(page.locator(".review-payload").textContent()).resolves.toContain('"artifact_id"');
    expect(await page.locator(".detail-actions button").allTextContents()).toEqual([
      "Cancel run",
      "Approve plan",
      "Request changes",
    ]);
    await expect(page.getByRole("button", { name: "Accept output" }).count()).resolves.toBe(0);

    const notes = page.getByLabel("Revision notes");
    await notes.fill("Add a tested rollback path.");
    await page.route("**/api/reviews/*/request-changes", async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Plan review is no longer pending" }),
      });
    }, { times: 1 });
    const rejectedRevision = page.waitForResponse((response) => (
      response.status() === 409 && /\/api\/reviews\/[^/]+\/request-changes$/.test(response.url())
    ));
    await page.getByRole("button", { name: "Request changes" }).click();
    await rejectedRevision;
    await expect(page.locator("[data-plan-review] .form-error").textContent()).resolves.toContain("Plan review is no longer pending");
    await expect(notes.inputValue()).resolves.toBe("Add a tested rollback path.");

    await notes.focus();
    await notes.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(4, 4));
    const previousNotes = await notes.elementHandle();
    const refreshedDetail = page.waitForResponse((response) => (
      response.request().method() === "GET" && response.url() === `${origin}/api/work-items/${planItemId}`
    ));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await refreshedDetail;
    await page.waitForFunction((field) => !field?.isConnected, previousNotes);
    await expect(notes.inputValue()).resolves.toBe("Add a tested rollback path.");
    await expect(notes.evaluate((field: HTMLTextAreaElement) => ({
      focused: document.activeElement === field,
      selectionStart: field.selectionStart,
      selectionEnd: field.selectionEnd,
    }))).resolves.toEqual({ focused: true, selectionStart: 4, selectionEnd: 4 });

    const revisionRequest = page.waitForRequest((request) => (
      request.method() === "POST" && /\/api\/reviews\/[^/]+\/request-changes$/.test(request.url())
    ));
    await page.getByRole("button", { name: "Request changes" }).click();
    const request = await revisionRequest;
    expect(request.postDataJSON()).toEqual({
      payloadHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      revisionNotes: "Add a tested rollback path.",
      decidedBy: "local-user",
    });
    await page.waitForFunction(() => document.querySelector("#detail-state")?.textContent === "Ready");
    await page.close();
  }, 20_000);

  it("submits Coding repository context and excludes it from other workflows", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const submissions: unknown[] = [];
    await page.route("**/api/work-items", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      submissions.push(route.request().postDataJSON());
      await route.fulfill({ status: 201, contentType: "application/json", body: "{}" });
    });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.run-card[data-id="${planItemId}"]`);

    await page.locator("#open-new-work").click();
    const dialog = page.getByRole("dialog", { name: "Create work item" });
    await dialog.getByLabel("Workflow").selectOption("coding");
    const repositoryId = dialog.getByLabel("Repository ID");
    const baseRef = dialog.getByLabel("Base ref");
    const repositoryContext = dialog.getByLabel("Repository context");
    const relevantSpecs = dialog.getByLabel("Relevant specifications");
    await expect(repositoryId.isVisible()).resolves.toBe(true);
    await expect(baseRef.isVisible()).resolves.toBe(true);
    await expect(repositoryContext.isVisible()).resolves.toBe(true);
    await expect(relevantSpecs.isVisible()).resolves.toBe(true);
    await expect(repositoryId.evaluate((field) => (
      field.getAttribute("placeholder") ?? field.getAttribute("title") ?? ""
    ))).resolves.toMatch(/registered/i);
    await expect(relevantSpecs.evaluate((field) => (
      field.getAttribute("placeholder") ?? field.getAttribute("title") ?? ""
    ))).resolves.toMatch(/one per line/i);

    await dialog.getByLabel("Title").fill("Implement repository change");
    await dialog.getByLabel("Instructions").fill("Update the requested behavior");
    await repositoryId.fill("   ");
    await baseRef.fill("\t");
    await repositoryContext.fill("  ");
    await dialog.getByRole("button", { name: "Create work" }).click();
    await expect(dialog.isVisible()).resolves.toBe(true);
    expect(submissions).toHaveLength(0);

    await repositoryId.fill("  wk/agentos  ");
    await baseRef.fill("  main  ");
    await repositoryContext.fill("  AgentOS repository  ");
    await relevantSpecs.fill("  \n\t  ");
    await dialog.getByLabel("Planning mode").selectOption("plan");
    await dialog.getByLabel("YOLO").check();
    await dialog.getByRole("button", { name: "Create work" }).click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({
      title: "Implement repository change",
      workflow: "coding",
      mode: "plan",
      yolo: true,
      payload: {
        instructions: "Update the requested behavior",
        repository_id: "wk/agentos",
        base_ref: "main",
        repository: "AgentOS repository",
        relevant_specs: [],
      },
    });
    expect(classifyWorkflowPackPayload(
      "coding",
      (submissions[0] as { payload: Record<string, unknown> }).payload,
    )).toBe("pack");

    await page.locator("#open-new-work").click();
    await dialog.getByLabel("Workflow").selectOption("coding");
    await expect(repositoryId.inputValue()).resolves.toBe("");
    await expect(baseRef.inputValue()).resolves.toBe("");
    await expect(repositoryContext.inputValue()).resolves.toBe("");
    await expect(relevantSpecs.inputValue()).resolves.toBe("");
    await expect(dialog.getByLabel("Planning mode").inputValue()).resolves.toBe("workflow_default");
    await expect(dialog.getByLabel("YOLO").isChecked()).resolves.toBe(false);

    await dialog.getByLabel("Title").fill("Implement specified change");
    await dialog.getByLabel("Instructions").fill("Follow the specifications");
    await repositoryId.fill("wk/agentos");
    await baseRef.fill("feature/base");
    await repositoryContext.fill("Monorepo package context");
    await relevantSpecs.fill("  specs/one.md\n\n specs/two.md  ");
    await dialog.getByRole("button", { name: "Create work" }).click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[1]).toMatchObject({
      workflow: "coding",
      payload: {
        instructions: "Follow the specifications",
        repository_id: "wk/agentos",
        base_ref: "feature/base",
        repository: "Monorepo package context",
        relevant_specs: ["specs/one.md", "specs/two.md"],
      },
    });

    await page.locator("#open-new-work").click();
    await dialog.getByLabel("Workflow").selectOption("coding");
    await repositoryId.fill("must-not-leak");
    await baseRef.fill("must-not-leak");
    await repositoryContext.fill("must-not-leak");
    await relevantSpecs.fill("must-not-leak.md");
    await dialog.getByLabel("Workflow").selectOption("general");
    await expect(repositoryId.isHidden()).resolves.toBe(true);
    await dialog.getByLabel("Title").fill("General work");
    await dialog.getByLabel("Instructions").fill("Handle general work");
    await dialog.getByRole("button", { name: "Create work" }).click();
    await expect.poll(() => submissions.length).toBe(3);
    expect(submissions[2]).toMatchObject({
      workflow: "general",
      payload: { instructions: "Handle general work" },
    });
    expect(submissions[2]).not.toHaveProperty("payload.repository_id");
    expect(submissions[2]).not.toHaveProperty("payload.base_ref");
    expect(submissions[2]).not.toHaveProperty("payload.repository");
    expect(submissions[2]).not.toHaveProperty("payload.relevant_specs");
    await page.close();
  }, 20_000);

  it("pauses background refresh while hidden and refreshes immediately when visible", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(() => {
      const nativeSetInterval = window.setInterval.bind(window);
      window.setInterval = ((handler: TimerHandler, _timeout?: number, ...args: unknown[]) => (
        nativeSetInterval(handler, 25, ...args)
      )) as typeof window.setInterval;
    });
    await page.goto(origin);
    await page.fill("#session-secret", "browser-install-secret");
    await page.press("#session-secret", "Enter");
    await page.waitForFunction(() => document.querySelector("#board-status")?.textContent?.includes("work items shown"));
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(75);

    const hiddenItem = repository.ingest({
      source: "manual",
      source_event_id: `visibility-refresh-${crypto.randomUUID()}`,
      title: "Appears after returning to AgentOS",
      workflow: "general",
      payload: { instructions: "Verify visibility-aware refresh" },
    });
    await page.waitForTimeout(125);
    await expect(page.locator(`.run-card[data-id="${hiddenItem.id}"]`).count()).resolves.toBe(0);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForSelector(`.run-card[data-id="${hiddenItem.id}"]`);
    await page.close();
  }, 20_000);

  it("applies narrow-lane stacking and the reduced-motion stylesheet in Chromium", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(origin);
    await page.waitForSelector(".board");

    const responsive = await page.locator(".board").evaluate((board) => {
      const style = getComputedStyle(board);
      const lanes = [...board.querySelectorAll(".lane")].slice(0, 2).map((lane) => lane.getBoundingClientRect());
      return {
        gridAutoFlow: style.gridAutoFlow,
        overflowX: style.overflowX,
        secondLaneBelowFirst: lanes[1].top >= lanes[0].bottom,
      };
    });
    expect(responsive).toEqual({
      gridAutoFlow: "row",
      overflowX: "visible",
      secondLaneBelowFirst: true,
    });
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    const reducedDuration = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.transitionDuration = "5s";
      document.body.append(probe);
      return Number.parseFloat(getComputedStyle(probe).transitionDuration);
    });
    expect(reducedDuration).toBeLessThan(0.001);
    await page.close();
  }, 20_000);
});
