import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { defaultProfileRegistry } from "../src/runner/profile-registry.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const fixtureMatrix = [
  {
    name: "remote contract, persistence, restart, cancellation, observations, health, and decisions",
    files: [
      "tests/remote-execution-contract.test.ts",
      "tests/profile.test.ts",
      "tests/profile-registry.test.ts",
      "tests/adapter-registry.test.ts",
      "tests/remote-job-repository.test.ts",
      "tests/notification-outbox.test.ts",
      "tests/background-remote-worker.test.ts",
      "tests/remote-human-gates.test.ts",
      "tests/background-health-api.test.ts",
    ],
  },
  {
    name: "input, plan, output, and protected-action binding pauses",
    files: ["tests/repository.test.ts"],
    testNamePattern: "requires the exact binding",
  },
  {
    name: "legacy local profile and workflow compatibility",
    files: ["tests/provider-neutral-orchestration.test.ts"],
    testNamePattern: "runs one persisted Direct General definition unchanged across five profiles and legacy aliases",
    guardNodeEgress: false,
  },
  {
    name: "legacy direct worker compatibility",
    files: ["tests/worker.test.ts"],
    testNamePattern: "executes Coding through the current direct compatibility path",
  },
] as const;

function networkGuard(): string {
  const directory = mkdtempSync(join(tmpdir(), "agentos-phase7-network-guard-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "guard.mjs");
  writeFileSync(path, `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const sentinel = process.env.AGENTOS_PHASE7_EGRESS_SENTINEL;
const deny = (kind) => () => {
  if (sentinel) appendFileSync(sentinel, JSON.stringify({ kind }) + "\\n", "utf8");
  throw new Error("Phase 7 fixture acceptance attempted guarded Node egress: " + kind);
};

globalThis.fetch = deny("fetch");
net.Socket.prototype.connect = deny("net");
for (const method of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]) {
  childProcess[method] = deny("child_process");
}
syncBuiltinESMExports();
`, "utf8");
  return path;
}

function egressSentinel(): string {
  const directory = mkdtempSync(join(tmpdir(), "agentos-phase7-egress-sentinel-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "attempts.jsonl");
}

function caughtEgressProbe(kind: "fetch" | "net" | "child_process") {
  const guard = networkGuard();
  const directory = mkdtempSync(join(tmpdir(), "agentos-phase7-egress-probe-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const sentinel = join(directory, "attempts.jsonl");
  const probes = {
    fetch: `try { await fetch("http://127.0.0.1:9/"); } catch {}`,
    net: `
      const net = await import("node:net");
      try { net.createConnection({ host: "127.0.0.1", port: 9 }); } catch {}
    `,
    child_process: `
      const { spawnSync } = await import("node:child_process");
      try { spawnSync(process.execPath, ["--version"]); } catch {}
    `,
  };
  const result = spawnSync(process.execPath, ["--input-type=module", "--import", guard, "--eval", probes[kind]], {
    encoding: "utf8",
    env: { ...process.env, AGENTOS_PHASE7_EGRESS_SENTINEL: sentinel },
  });
  return { result, sentinel };
}

function phase7FixtureMatrix() {
  const guard = networkGuard();
  const vitest = join(process.cwd(), "node_modules", "vitest", "vitest.mjs");
  const results = fixtureMatrix.map(({ name, files, ...selection }) => {
    const guarded = !("guardNodeEgress" in selection) || selection.guardNodeEgress !== false;
    const sentinel = egressSentinel();
    const args = [vitest, "run", ...files, "--no-file-parallelism"];
    if ("testNamePattern" in selection) args.push("--testNamePattern", selection.testNamePattern);
    if (guarded) args.push("--pool=threads");
    const result = spawnSync(process.execPath, args, {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        ...(guarded ? {
          AGENTOS_PHASE7_EGRESS_SENTINEL: sentinel,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${guard}`.trim(),
        } : {}),
      },
      maxBuffer: 20 * 1024 * 1024,
    });
    return {
      name,
      guarded,
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      guardedEgressAttempts: existsSync(sentinel) ? readFileSync(sentinel, "utf8").trim().split("\n") : [],
    };
  });
  return {
    results,
    noGuardedNodeEgressAttempts: results.every(({ guarded, guardedEgressAttempts }) => (
      !guarded || guardedEgressAttempts.length === 0
    )),
  };
}

function remoteProfile(role: "planner" | "executor", capability: "planning" | "execution") {
  return defaultProfileRegistry.resolve({
    role,
    requiredCapabilities: [capability, "background"],
    classification: "internal",
    requestedEngine: "cursor_cloud_fixture",
  }, { cursor_cloud_fixture: { status: "ready" } });
}

function createRemotePause(
  kind: "input" | "plan" | "output" | "protected_action",
) {
  const directory = mkdtempSync(join(tmpdir(), `agentos-phase7-${kind}-`));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "agentos.sqlite");
  let database = openDatabase(databasePath);
  let repository = new AgentRepository(database);
  const item = repository.ingest({
    source: "test",
    source_event_id: `phase7-${kind}`,
    title: `Remote ${kind}`,
    workflow: "general",
    mode: kind === "plan" ? "plan" : "direct",
    classification: "internal",
    payload: { prompt: `Remote ${kind}` },
    requested_engine: "cursor_cloud_fixture",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "cursor_cloud_fixture" })!;
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
  const stage = kind === "plan" ? "plan" : "execute";
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, stage, "running");
  const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
    workItemId: item.id,
    stageKey: stage,
    role: kind === "plan" ? "planner" : "executor",
    resolvedProfile: remoteProfile(
      kind === "plan" ? "planner" : "executor",
      kind === "plan" ? "planning" : "execution",
    ),
  });

  if (kind === "input") {
    const paused = repository.pauseRunForInput(claim.run.id, claim.run.attemptToken, {
      questions: [{ id: "scope", prompt: "Which scope?" }],
      reason: "Scope is required",
      suggestedAssumptions: [],
    });
    if (paused.kind !== "waiting") throw new Error("Expected input pause");
  } else {
    repository.finishAgentInvocation(invocation.id, claim.run.id, claim.run.attemptToken, {
      status: "completed",
      result: { status: "completed", output: kind === "plan" ? "# Plan" : "Remote output", artifacts: [] },
    });
    if (kind === "plan") {
      const plan = "# Plan\n\nExecute safely.\n";
      const path = join(directory, "plan.md");
      writeFileSync(path, plan, { encoding: "utf8", mode: 0o600 });
      chmodSync(path, 0o400);
      const artifactHash = createHash("sha256").update(plan).digest("hex");
      const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
        kind: "agent.plan",
        path,
        metadata: {
          label: "Plan",
          media_type: "text/markdown",
          sha256: artifactHash,
          bytes: Buffer.byteLength(plan),
        },
      });
      repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
        artifactId: artifact.id,
        artifactHash,
      });
    } else {
      const payload = { output: "Remote output" };
      repository.finishRun(claim.run.id, claim.run.attemptToken, {
        state: "needs_review",
        output: "Remote output",
        review: {
          action: kind === "output" ? "agent.output" : "jira.create_issue",
          payload,
          payloadHash: repository.reviewPayloadHash(payload),
        },
      });
    }
  }

  database.close();
  database = openDatabase(databasePath);
  repository = new AgentRepository(database);
  if (kind === "input") {
    const gate = repository.listHumanGates(item.id)[0]!;
    repository.respondToInputGate(gate.id, gate.requestHash, "all", "tester", gate.binding);
    expect(repository.listHumanGates(item.id)[0]?.status).toBe("responded");
  } else {
    const review = repository.listReviews(item.id)[0]!;
    if (kind === "plan") {
      repository.approvePlanReview(review.id, review.payloadHash, "tester", review.binding);
      expect(repository.getReview(review.id)?.status).toBe("approved");
    } else {
      repository.rejectReview(review.id, review.payloadHash, "tester", undefined, review.binding);
      expect(repository.getReview(review.id)?.status).toBe("rejected");
    }
  }
  database.close();
}

describe("Phase 7 acceptance", () => {
  it.each(["fetch", "net", "child_process"] as const)(
    "records a caught %s attempt outside the guarded process",
    (kind) => {
      const { result, sentinel } = caughtEgressProbe(kind);
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(sentinel)).toBe(true);
      expect(readFileSync(sentinel, "utf8")).toContain(kind);
    },
  );

  it("keeps legacy local profiles and all fixture remote acceptance cases deterministic", () => {
    const { results, noGuardedNodeEgressAttempts } = phase7FixtureMatrix();

    for (const result of results) {
      expect(
        result.status,
        `${result.name}\nGuarded attempts: ${result.guardedEgressAttempts.join(", ")}\n${result.output}`,
      ).toBe(0);
      if (result.guarded) expect(result.guardedEgressAttempts, result.name).toEqual([]);
    }
    expect(noGuardedNodeEgressAttempts).toBe(true);
  }, 120_000);

  it.each(["input", "plan", "output", "protected_action"] as const)(
    "consumes one bound remote %s pause after a database restart",
    (kind) => createRemotePause(kind),
  );
});
