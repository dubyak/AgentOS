import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium, type Browser, type Page } from "playwright";
import { afterEach, describe, expect, it } from "vitest";

import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { startAgentOS, type RunningAgentOS } from "../src/main.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";
import { runCleanups } from "./helpers/cleanup.js";

const repositoryRoot = dirname(new URL("../package.json", import.meta.url).pathname);
const origin = "http://127.0.0.1:4310";
const installSecret = "e2e-install-secret";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

function fixture(name: "slack" | "meeting"): string {
  const envelope = JSON.parse(
    readFileSync(new URL(`./fixtures/intake/${name}.json`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  return JSON.stringify({ ...envelope, requested_engine: "fake" });
}

function runCli(dataDirectory: string, args: readonly string[], input?: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, AGENTOS_DATA_DIR: dataDirectory },
    input,
    encoding: "utf8",
  });
}

function ingest(dataDirectory: string, name: "slack" | "meeting"): string {
  const result = runCli(dataDirectory, ["ingest", "--json", "-"], fixture(name));
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function waitForState(page: Page, id: string, state: string): Promise<void> {
  await expect.poll(async () => {
    const response = await fetch(`${origin}/api/work-items/${id}`, {
      headers: { authorization: `Bearer ${installSecret}` },
    });
    return ((await response.json()) as { state?: unknown }).state;
  }).toBe(state);
  await page.reload();
  await page.waitForSelector(`.run-card[data-id="${id}"][data-state="${state}"]`, { timeout: 5_000 });
  await expect(page.locator("#session-secret").inputValue()).resolves.toBe("");
}

describe("AgentOS end-to-end recovery", () => {
  it("deduplicates routine intake and preserves review decisions across restart", async () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-e2e-"));
    const dataDirectory = join(parent, "runtime");
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    ensureRuntime({ runtimeDirectory: dataDirectory, secret: installSecret });

    let running: RunningAgentOS | undefined = await startAgentOS({
      runtimeDirectory: dataDirectory,
      secret: installSecret,
      worker: { adapters: [new FakeAdapter()], pollMs: 10 },
    });
    cleanups.push(async () => running?.close());

    let browser: Browser | undefined = await chromium.launch({ headless: true });
    cleanups.push(async () => browser?.close());
    let page = await browser.newPage();
    await page.goto(origin);
    await page.fill("#session-secret", installSecret);
    await page.press("#session-secret", "Enter");
    await page.waitForFunction(
      () => document.querySelector("#board-status")?.textContent?.includes("work items shown"),
      undefined,
      { timeout: 5_000 },
    );

    const slackId = ingest(dataDirectory, "slack");
    const meetingId = ingest(dataDirectory, "meeting");
    expect(ingest(dataDirectory, "slack")).toBe(slackId);
    expect(ingest(dataDirectory, "meeting")).toBe(meetingId);

    await page.reload();
    await page.waitForSelector(`.run-card[data-id="${slackId}"]`, { timeout: 5_000 });
    await page.waitForSelector(`.run-card[data-id="${meetingId}"]`, { timeout: 5_000 });
    await expect(page.locator("#session-login-form").isHidden()).resolves.toBe(true);
    await expect(page.locator("#session-secret").inputValue()).resolves.toBe("");
    await expect(page.locator(".run-card").count()).resolves.toBe(2);

    for (const id of [slackId, meetingId]) {
      const result = runCli(dataDirectory, ["ready", id]);
      expect(result.status, result.stderr).toBe(0);
      await waitForState(page, id, "needs_review");
    }

    const reviews: Array<{ id: string; status: string }> = [];
    for (const id of [slackId, meetingId]) {
      const response = await fetch(`${origin}/api/work-items/${id}`, {
        headers: { authorization: `Bearer ${installSecret}` },
      });
      expect(response.status).toBe(200);
      const detail = (await response.json()) as {
        reviews?: Array<{
          id: string;
          action: string;
          payloadHash: string;
          payload: { output?: unknown; exit_code?: unknown };
          status: string;
        }>;
      };
      expect(detail.reviews).toEqual([
        expect.objectContaining({
          action: "agent.output",
          payloadHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          payload: expect.objectContaining({
            output: expect.stringContaining("Fake agent completed"),
            exit_code: 0,
          }),
          status: "pending",
        }),
      ]);
      reviews.push(detail.reviews![0]!);
    }

    for (const [id, label, status] of [
      [slackId, "Approve agent.output", "approved"],
      [meetingId, "Reject", "rejected"],
    ] as const) {
      await page.locator(`.run-card[data-id="${id}"]`).click();
      await page.getByRole("button", { name: label, exact: true }).click();
      await page.waitForFunction(
        (expected) => document.querySelector(".review-status")?.textContent === expected,
        status,
        { timeout: 5_000 },
      );
      await page.keyboard.press("Escape");
      await expect(page.locator("#detail-drawer").isHidden()).resolves.toBe(true);
    }

    const generalIngest = runCli(dataDirectory, ["ingest", "--json", "-"], JSON.stringify({
      source: "manual",
      source_event_id: "general-restart-acceptance",
      title: "Draft a durable update",
      workflow: "general",
      mode: "direct",
      yolo: false,
      payload: { prompt: "Draft a durable update" },
      requested_engine: "fake",
    }));
    expect(generalIngest.status, generalIngest.stderr).toBe(0);
    const generalId = generalIngest.stdout.trim();
    expect(runCli(dataDirectory, ["ready", generalId]).status).toBe(0);
    await waitForState(page, generalId, "needs_review");
    const generalShow = runCli(dataDirectory, ["show", generalId]);
    expect(generalShow.status, generalShow.stderr).toBe(0);
    expect(JSON.parse(generalShow.stdout)).toMatchObject({
      id: generalId,
      state: "needs_review",
      reviews: [expect.objectContaining({ action: "agent.output", status: "pending" })],
    });
    const generalResponse = await fetch(`${origin}/api/work-items/${generalId}`, {
      headers: { authorization: `Bearer ${installSecret}` },
    });
    expect(generalResponse.status).toBe(200);
    const generalDetail = (await generalResponse.json()) as {
      reviews: Array<{ id: string; payloadHash: string }>;
    };
    const generalReview = generalDetail.reviews[0]!;
    const generalApproval = runCli(dataDirectory, [
      "approve",
      generalReview.id,
      generalReview.payloadHash,
    ]);
    expect(generalApproval.status, generalApproval.stderr).toBe(0);

    await running.close();
    running = undefined;
    running = await startAgentOS({
      runtimeDirectory: dataDirectory,
      secret: installSecret,
      worker: { adapters: [new FakeAdapter()], pollMs: 10 },
    });

    await page.reload();
    await expect(page.locator("#session-login-form").isVisible()).resolves.toBe(true);
    await expect(page.locator("#board-status").textContent()).resolves.toContain("Unauthorized");
    await page.fill("#session-secret", installSecret);
    await page.press("#session-secret", "Enter");
    await page.waitForSelector(`.history-item[data-id="${slackId}"]`);

    for (const [id, status] of [[slackId, "approved"], [meetingId, "rejected"]] as const) {
      await page.locator(`.history-item[data-id="${id}"]`).click();
      await page.waitForFunction(
        (expected) => document.querySelector(".review-status")?.textContent === expected,
        status,
        { timeout: 5_000 },
      );
      await page.keyboard.press("Escape");
    }

    await page.close();
    await running.close();
    running = undefined;

    const verificationDatabase = openDatabase(join(dataDirectory, "agentos.sqlite"));
    const verification = new AgentRepository(verificationDatabase);
    expect(verification.listWorkItems()).toEqual([
      expect.objectContaining({ id: slackId, state: "completed" }),
      expect.objectContaining({ id: meetingId, state: "blocked" }),
      expect.objectContaining({ id: generalId, state: "completed" }),
    ]);
    expect(verification.getReview(reviews[0]!.id)?.status).toBe("approved");
    expect(verification.getReview(reviews[1]!.id)?.status).toBe("rejected");
    for (const id of [slackId, meetingId]) {
      expect(verification.listRuns(id)).toEqual([
        expect.objectContaining({ workflowId: undefined, workflowVersion: undefined }),
      ]);
    }
    for (const [id, decision] of [[slackId, "review.approved"], [meetingId, "review.rejected"]] as const) {
      expect(verification.listRuns(id)[0]).toMatchObject({
        status: "completed",
        engine: "fake",
        output: expect.stringContaining("Fake agent completed"),
      });
      const [artifact] = verification.listArtifacts(id);
      expect(artifact).toMatchObject({
        kind: "agent.final_text",
        path: expect.stringContaining(`/runs/${verification.listRuns(id)[0]!.id}/final.txt`),
        metadata: expect.objectContaining({ label: "Final response", media_type: "text/plain" }),
      });
      expect(readFileSync(artifact!.path, "utf8")).toContain("Fake agent completed");
      expect(verification.events(id).map((event) => event.type)).toEqual([
        "work.ingested",
        "work.transitioned",
        "run.claimed",
        "stage.transitioned",
        "stage.transitioned",
        "run.finished",
        "review.requested",
        "artifact.created",
        decision,
        "work.transitioned",
      ]);
    }
    const generalRun = verification.listRuns(generalId)[0]!;
    expect(generalRun).toMatchObject({
      status: "completed",
      engine: "fake",
      workflowId: "general",
      workflowVersion: "2.0.0",
      output: expect.stringContaining("Fake agent completed"),
    });
    expect(verification.getReview(generalReview.id)?.status).toBe("approved");
    expect(verification.listRunStages(generalRun.id).map(({ stageKey, kind, status }) => ({
      stageKey,
      kind,
      status,
    }))).toEqual([
      { stageKey: "prepare", kind: "deterministic", status: "passed" },
      { stageKey: "plan", kind: "agent", status: "skipped" },
      { stageKey: "plan_review", kind: "human_gate", status: "skipped" },
      { stageKey: "execute", kind: "agent", status: "passed" },
      { stageKey: "review", kind: "human_gate", status: "passed" },
    ]);
    verificationDatabase.close();
  }, 30_000);

  it("launches the built CLI from the repository root while preserving arguments", () => {
    const parent = mkdtempSync(join(tmpdir(), "agentos-launcher-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const fakeRepository = join(parent, "repository");
    const outsideDirectory = join(parent, "outside");
    mkdirSync(join(fakeRepository, "scripts"), { recursive: true });
    mkdirSync(join(fakeRepository, "dist", "src"), { recursive: true });
    mkdirSync(outsideDirectory);
    copyFileSync(join(repositoryRoot, "scripts", "agentos"), join(fakeRepository, "scripts", "agentos"));
    chmodSync(join(fakeRepository, "scripts", "agentos"), 0o755);
    writeFileSync(
      join(fakeRepository, "dist", "src", "cli.js"),
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cli: import.meta.url }))\n",
    );

    const result = spawnSync(join(fakeRepository, "scripts", "agentos"), ["show", "item-7"], {
      cwd: outsideDirectory,
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      argv: ["show", "item-7"],
      cli: pathToFileURL(join(realpathSync(fakeRepository), "dist", "src", "cli.js")).href,
    });
  });
});
