import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { CursorFixtureAdapter } from "../src/runner/cursor-fixture-adapter.js";
import { Worker } from "../src/runner/worker.js";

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
    egressProof: "excluded_process_wrapper",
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
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const sentinel = process.env.AGENTOS_PHASE7_EGRESS_SENTINEL;
const deny = (kind) => function () {
  if (sentinel) appendFileSync(sentinel, JSON.stringify({ kind }) + "\\n", "utf8");
  throw new Error("Phase 7 fixture acceptance attempted guarded Node egress: " + kind);
};

globalThis.fetch = deny("fetch");
net.Socket.prototype.connect = deny("net");
dgram.createSocket = deny("dgram");
dgram.Socket = deny("dgram");
for (const method of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  dns[method] = deny("dns");
}
for (const method of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  dns.promises[method] = deny("dns");
}
for (const method of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTlsa", "resolveTxt", "reverse"]) {
  dns.Resolver.prototype[method] = deny("dns_resolver_callback");
  dns.promises.Resolver.prototype[method] = deny("dns_resolver_promise");
}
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

function caughtEgressProbe(
  kind: "fetch" | "net" | "dgram" | "dns" | "dns_resolver" | "child_process",
) {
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
    dgram: `
      const dgram = await import("node:dgram");
      let socket;
      try { socket = new dgram.Socket("udp4"); } catch {} finally { socket?.close(); }
    `,
    dns: `
      const dns = await import("node:dns");
      try { await dns.promises.lookup("phase7.invalid"); } catch {}
    `,
    dns_resolver: `
      const dns = await import("node:dns");
      const callbackResolver = new dns.Resolver();
      try { callbackResolver.resolve4(Symbol("invalid"), () => {}); } catch {}
      const promiseResolver = new dns.promises.Resolver();
      try { await promiseResolver.resolve4(Symbol("invalid")); } catch {}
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
  const results = fixtureMatrix.map((entry) => {
    const { name, files } = entry;
    const egressProof = "egressProof" in entry ? entry.egressProof : "guarded";
    const guarded = egressProof === "guarded";
    const sentinel = egressSentinel();
    const args = [vitest, "run", ...files, "--no-file-parallelism"];
    if ("testNamePattern" in entry) args.push("--testNamePattern", entry.testNamePattern);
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
      egressProof,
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

function remoteAcceptanceRail(kind: "input" | "plan" | "output" | "protected_action") {
  const directory = mkdtempSync(join(tmpdir(), `agentos-phase7-${kind}-`));
  const databasePath = join(directory, "agentos.sqlite");
  let database = openDatabase(databasePath);
  let repository = new AgentRepository(database);
  const item = repository.ingest({
    source: "test",
    source_event_id: `phase7-${kind}`,
    title: `Remote ${kind}`,
    workflow: "general",
    mode: kind === "plan" || kind === "protected_action" ? "plan" : "direct",
    yolo: kind === "protected_action",
    classification: "internal",
    payload: { prompt: `Remote ${kind}` },
    requested_engine: "cursor_cloud_fixture",
  });
  if (kind === "protected_action") {
    const payload = { repository: "AgentOS", branch: "main", commit: "phase7" };
    repository.createReview(item.id, {
      action: "github.push",
      payload,
      payloadHash: repository.reviewPayloadHash(payload),
    });
  }
  repository.transition(item.id, "ready");
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const restart = () => {
    database.close();
    database = openDatabase(databasePath);
    repository = new AgentRepository(database);
  };
  const worker = (adapter: CursorFixtureAdapter) => new Worker(repository, {
    adapters: [adapter],
    runtimeDirectory: directory,
    pollMs: 1,
  });
  const dispatch = async (transcript: readonly unknown[]) => {
    expect(await worker(new CursorFixtureAdapter([])).tick()).toBe(true);
    const deferred = repository.listRemoteJobs(item.id).at(-1)!;
    expect(deferred).toMatchObject({ status: "pending_dispatch", retryCount: 1 });
    restart();
    const pending = repository.listRemoteJobs(item.id).find(({ id }) => id === deferred.id)!;
    database.prepare("UPDATE remote_jobs SET next_attempt_at = ?, lease_expires_at = NULL WHERE id = ?")
      .run(new Date(0).toISOString(), pending.id);
    expect(await worker(new CursorFixtureAdapter([], { [pending.idempotencyKey]: transcript })).tick()).toBe(true);
  };
  return {
    directory,
    dispatch,
    get item() { return item; },
    get repository() { return repository; },
    restart,
    worker,
  };
}

function completedRemote(remoteJobId: string, output: string) {
  return [{
    remoteJobId,
    cursor: 0,
    status: "completed",
    result: { status: "completed", output, artifacts: [] },
  }];
}

function approveOutputOnce(rail: ReturnType<typeof remoteAcceptanceRail>) {
  const review = rail.repository.listReviews(rail.item.id).find(({ action }) => action === "agent.output")!;
  rail.repository.approveReview(review.id, review.payloadHash, "tester", undefined, review.binding);
  expect(() => rail.repository.approveReview(review.id, review.payloadHash, "tester", undefined, review.binding))
    .toThrow("Review is no longer pending");
}

function expectsOneCompletedTerminal(rail: ReturnType<typeof remoteAcceptanceRail>) {
  expect(rail.repository.getWorkItem(rail.item.id)?.state).toBe("completed");
  expect(rail.repository.events(rail.item.id).filter((event) => (
    event.type === "work.transitioned" && (event.data as { to?: string }).to === "completed"
  ))).toHaveLength(1);
}

describe("Phase 7 acceptance", () => {
  it.each([
    "fetch",
    "net",
    "dgram",
    "dns",
    "dns_resolver",
    "child_process",
  ] as const)(
    "records a caught %s attempt outside the guarded process",
    (kind) => {
      const { result, sentinel } = caughtEgressProbe(kind);
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(sentinel)).toBe(true);
      const attempts = readFileSync(sentinel, "utf8");
      if (kind === "dns_resolver") {
        expect(attempts).toContain("dns_resolver_callback");
        expect(attempts).toContain("dns_resolver_promise");
      } else {
        expect(attempts).toContain(kind);
      }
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
    expect(results.filter(({ egressProof }) => egressProof === "excluded_process_wrapper"))
      .toMatchObject([{ name: "legacy local profile and workflow compatibility", guarded: false }]);
    expect(noGuardedNodeEgressAttempts).toBe(true);
  }, 120_000);

  it("drives input, plan, output, and protected-action pauses through the Worker remote rail across restart", async () => {
    const input = remoteAcceptanceRail("input");
    await input.dispatch([{
      remoteJobId: "input-wait", cursor: 0, status: "waiting_for_human",
      result: {
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required",
        suggestedAssumptions: [],
      },
    }]);
    expect(input.repository.getWorkItem(input.item.id)?.state).toBe("needs_input");
    input.restart();
    const gate = input.repository.listHumanGates(input.item.id)[0]!;
    input.repository.respondToInputGate(gate.id, gate.requestHash, "all", "tester", gate.binding);
    expect(() => input.repository.respondToInputGate(gate.id, gate.requestHash, "all", "tester", gate.binding))
      .toThrow("Input gate is no longer pending");
    const waitingJob = input.repository.listRemoteJobs(input.item.id)
      .find(({ status }) => status === "waiting_for_human")!;
    expect(await input.worker(new CursorFixtureAdapter([], { [waitingJob.idempotencyKey]: [
      {
        remoteJobId: "input-wait", cursor: 0, status: "waiting_for_human",
        result: {
          status: "needs_input",
          questions: [{ id: "scope", prompt: "Which scope?" }],
          reason: "Scope is required",
          suggestedAssumptions: [],
        },
      },
      {
        remoteJobId: "input-wait", cursor: 1, status: "cancelled",
        result: { status: "cancelled", output: "" },
      },
    ] })).tick()).toBe(true);
    expect(input.repository.listRemoteJobs(input.item.id).find(({ id }) => id === waitingJob.id))
      .toMatchObject({ status: "cancelled" });
    await input.dispatch(completedRemote("input-complete", "Input completed once"));
    input.restart();
    approveOutputOnce(input);
    expectsOneCompletedTerminal(input);

    const plan = remoteAcceptanceRail("plan");
    await plan.dispatch(completedRemote("plan-ready", JSON.stringify({
      decision: "plan",
      plan: "# Plan\n\n1. Execute safely.\n",
    })));
    expect(plan.repository.getWorkItem(plan.item.id)?.state).toBe("needs_review");
    plan.restart();
    const planReview = plan.repository.listReviews(plan.item.id)[0]!;
    plan.repository.approvePlanReview(planReview.id, planReview.payloadHash, "tester", planReview.binding);
    expect(() => plan.repository.approvePlanReview(planReview.id, planReview.payloadHash, "tester", planReview.binding))
      .toThrow("Review is no longer pending");
    await plan.dispatch(completedRemote("plan-execute", "Plan completed once"));
    plan.restart();
    approveOutputOnce(plan);
    expectsOneCompletedTerminal(plan);

    const output = remoteAcceptanceRail("output");
    await output.dispatch(completedRemote("output-ready", "Output completed once"));
    expect(output.repository.getWorkItem(output.item.id)?.state).toBe("needs_review");
    output.restart();
    approveOutputOnce(output);
    expectsOneCompletedTerminal(output);

    const protectedAction = remoteAcceptanceRail("protected_action");
    await protectedAction.dispatch(completedRemote("protected-ready", "YOLO output"));
    expect(protectedAction.repository.getWorkItem(protectedAction.item.id)?.state).toBe("needs_review");
    protectedAction.restart();
    const review = protectedAction.repository.listReviews(protectedAction.item.id)[0]!;
    expect(review).toMatchObject({ action: "github.push", status: "pending" });
    expect(protectedAction.repository.listReviews(protectedAction.item.id).some(({ action }) => action === "agent.output"))
      .toBe(false);
    expect(() => protectedAction.repository.rejectReview(
      review.id,
      `sha256:${"0".repeat(64)}`,
      "tester",
      undefined,
      review.binding,
    )).toThrow("Review payload hash mismatch");
    protectedAction.repository.rejectReview(review.id, review.payloadHash, "tester", undefined, review.binding);
    expect(() => protectedAction.repository.rejectReview(review.id, review.payloadHash, "tester", undefined, review.binding))
      .toThrow("Review is no longer pending");
    expect(protectedAction.repository.getWorkItem(protectedAction.item.id)?.state).toBe("blocked");
  }, 60_000);
});
