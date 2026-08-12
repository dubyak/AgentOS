import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type ClaimedRun } from "../src/db/repository.js";
import type { AgentResult } from "../src/runner/adapter.js";
import { AGENT_PROFILES, profileHash } from "../src/runner/profile.js";
import { ProfileSelectionError, type ResolvedAgentProfile } from "../src/runner/profile-registry.js";
import {
  executePlanningStages,
  recoverPlanningCheckpoint,
  type PlanningStageHandlers,
} from "../src/runner/planning-executor.js";
import type { WorkflowMode } from "../src/workflows/definition.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function completed(output: string): AgentResult {
  return { status: "completed", output, artifacts: [], exitCode: 0 };
}

function resolvedProfile(id: string): ResolvedAgentProfile {
  const profile = AGENT_PROFILES.find((candidate) => candidate.id === id);
  if (!profile) throw new Error(`Missing profile fixture: ${id}`);
  return { profile, profileHash: profileHash(profile) };
}

function createClaim(mode: WorkflowMode, yolo = false, workflow: "general" | "research" = "general") {
  const directory = mkdtempSync(join(tmpdir(), "agentos-planning-executor-"));
  const databasePath = join(directory, "agentos.sqlite");
  let activeDatabase = openDatabase(databasePath);
  const database = activeDatabase;
  cleanups.push(() => {
    activeDatabase.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database);
  const item = repository.ingest({
    source: "test",
    source_event_id: crypto.randomUUID(),
    title: "Ship configurable planning",
    workflow,
    mode,
    yolo,
    payload: { prompt: "Implement the frozen plan safely." },
    requested_engine: "fake",
  });
  repository.transition(item.id, "ready");
  const claim = repository.claimNext({ engine: "fake" });
  if (!claim) throw new Error("Expected a planning claim");
  const runDirectory = join(directory, "runs", claim.run.id);
  mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(join(runDirectory, "home"), { mode: 0o700 });
  return {
    database,
    repository,
    claim,
    item,
    directory,
    runDirectory,
    reopen: () => {
      activeDatabase.close();
      activeDatabase = openDatabase(databasePath);
      return new AgentRepository(activeDatabase);
    },
  };
}

function handlers(
  runDirectory: string,
  overrides: Partial<PlanningStageHandlers> = {},
): PlanningStageHandlers {
  return {
    runDirectory,
    prepare: () => {},
    plan: async () => completed('{"decision":"plan","plan":"# Plan\\n\\n1. Execute safely."}'),
    execute: async () => completed("finished"),
    ...overrides,
  };
}

async function parkPlan(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
  plan = "# Plan\n\n1. Execute safely.",
) {
  const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
    plan: async () => completed(JSON.stringify({ decision: "plan", plan })),
  }));
  expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
  return repository.listReviews(claim.workItem.id).at(-1)!;
}

describe("executePlanningStages", () => {
  it("runs independent diverse planners before synthesizing one reviewable plan", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    const events: string[] = [];
    const plannerPrompts: string[] = [];
    let synthesisPrompt = "";

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      workflowContext: "# Verified Research context\n\nimmutable snapshot bytes",
      preselectProfiles: async (spec) => {
        events.push(`preselect:${spec.role}`);
        return spec.role === "planner" ? [codex, claude] : [synthesizer];
      },
      startInvocation: async (spec) => {
        events.push(`start:${spec.stageKey}:${spec.role}:${spec.resolvedProfile?.profile.id}`);
        if (!spec.resolvedProfile) throw new Error("Expected a preselected profile");
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile,
        });
        return { profile: spec.resolvedProfile, invocation };
      },
      plan: async (prompt, profile, invocation) => {
        plannerPrompts.push(prompt);
        const ordinal = plannerPrompts.length;
        const result = completed(JSON.stringify({
          decision: "plan",
          plan: ordinal === 1 ? "# Candidate one" : "# Candidate two",
        }));
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        expect(profile?.profile.id).toBe(ordinal === 1 ? "codex_local" : "claude_local");
        return result;
      },
      synthesize: async (prompt, profile, invocation) => {
        synthesisPrompt = prompt;
        const result = completed(JSON.stringify({ decision: "plan", plan: "# Synthesized plan" }));
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        expect(profile?.profile.id).toBe("openrouter_fixture");
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(events.slice(0, 2)).toEqual(["preselect:planner", "preselect:synthesizer"]);
    expect(plannerPrompts).toHaveLength(2);
    expect(plannerPrompts[0]).toContain("# Verified Research context\n\nimmutable snapshot bytes");
    expect(plannerPrompts[1]).toContain("# Verified Research context\n\nimmutable snapshot bytes");
    expect(plannerPrompts[1]).not.toContain("# Candidate one");
    expect(synthesisPrompt).toContain("# Verified Research context\n\nimmutable snapshot bytes");
    expect(synthesisPrompt).toContain("### Planner 1 — codex_local (openai)\n# Candidate one");
    expect(synthesisPrompt).toContain("### Planner 2 — claude_local (anthropic)\n# Candidate two");
    expect(repository.listAgentInvocations(item.id, claim.run.id).map((invocation) => ({
      stageKey: invocation.stageKey,
      role: invocation.role,
      profileId: invocation.profileId,
    }))).toEqual([
      { stageKey: "plan", role: "planner", profileId: "codex_local" },
      { stageKey: "plan", role: "planner", profileId: "claude_local" },
      { stageKey: "synthesis", role: "synthesizer", profileId: "openrouter_fixture" },
    ]);
    expect(repository.listArtifacts(item.id).map(({ kind }) => kind)).toEqual([
      "agent.plan_candidate",
      "agent.plan_candidate",
      "agent.plan",
    ]);
    expect(repository.listReviews(item.id)).toHaveLength(1);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(2);
    expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)?.candidateIds).toEqual(
      repository.listDeliberationCandidates(item.id, claim.run.id)
        .map(({ candidateArtifactId }) => candidateArtifactId),
    );
  });

  it("blocks strict diversity before starting any adapter", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    let starts = 0;

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async () => {
        throw new ProfileSelectionError("insufficient_provider_diversity", "Need two families");
      },
      startInvocation: async () => {
        starts += 1;
        throw new Error("adapter must not start");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "unsupported", error: "Need two families" },
    });
    expect(starts).toBe(0);
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: "failed" });
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "synthesis"))
      .toMatchObject({ status: "pending" });
    expect(repository.listReviews(item.id)).toEqual([]);
  });

  it("persists reduced deliberation before launching its single planner fallback", async () => {
    const { database, repository, claim, item, runDirectory } = createClaim("deliberate");
    const snapshot = JSON.parse(claim.run.policySnapshot!) as Record<string, unknown>;
    const policy = snapshot.policy as { fallback: { insufficientPlanners: string } };
    policy.fallback.insufficientPlanners = "single_planner";
    const policySnapshot = JSON.stringify(snapshot);
    database.prepare(`
      UPDATE runs SET policy_snapshot_json = ?, policy_snapshot_hash = ? WHERE id = ?
    `).run(policySnapshot, createHash("sha256").update(policySnapshot).digest("hex"), claim.run.id);
    claim.run.policySnapshot = policySnapshot;
    claim.run.policySnapshotHash = createHash("sha256").update(policySnapshot).digest("hex");
    const codex = resolvedProfile("codex_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    let starts = 0;

    await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "synthesizer") return [synthesizer];
        if (spec.count === 2) {
          throw new ProfileSelectionError("insufficient_provider_diversity", "Only one family");
        }
        return [codex];
      },
      startInvocation: async (spec) => {
        starts += 1;
        expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
        if (!spec.resolvedProfile) throw new Error("Expected preselected profile");
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile,
        });
        return { profile: spec.resolvedProfile, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Solo candidate"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Solo synthesis"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    }));

    expect(starts).toBe(2);
    expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(1);
  });

  it("keeps a persisted reduced restart at one candidate when two providers become available", async () => {
    const { database, repository, claim, item, runDirectory } = createClaim("deliberate");
    const snapshot = JSON.parse(claim.run.policySnapshot!) as Record<string, unknown>;
    (snapshot.policy as { fallback: { insufficientPlanners: string } })
      .fallback.insufficientPlanners = "single_planner";
    const policySnapshot = JSON.stringify(snapshot);
    const snapshotHash = createHash("sha256").update(policySnapshot).digest("hex");
    database.prepare(`
      UPDATE runs SET policy_snapshot_json = ?, policy_snapshot_hash = ? WHERE id = ?
    `).run(policySnapshot, snapshotHash, claim.run.id);
    claim.run.policySnapshot = policySnapshot;
    claim.run.policySnapshotHash = snapshotHash;
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    let initialPlannerStarts = 0;

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "synthesizer") return [synthesizer];
        if (spec.count === 2) {
          throw new ProfileSelectionError("insufficient_provider_diversity", "Only one family");
        }
        return [codex];
      },
      startInvocation: async (spec) => {
        if (spec.stageKey === "synthesis") throw new Error("crash before synthesis start");
        initialPlannerStarts += 1;
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Persisted solo candidate"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async () => { throw new Error("must not be reached"); },
    }))).rejects.toThrow("crash before synthesis start");
    expect(repository.listRuns(item.id)[0]?.reducedDeliberation).toBe(true);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toHaveLength(1);
    const reducedClaim: ClaimedRun = { ...claim, run: repository.listRuns(item.id)[0]! };

    let recoveryPlannerStarts = 0;
    let recoveryPlannerSelections = 0;
    const outcome = await executePlanningStages(repository, reducedClaim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "planner") {
          recoveryPlannerSelections += 1;
          return [codex, claude];
        }
        return [synthesizer];
      },
      startInvocation: async (spec) => {
        if (spec.stageKey === "plan") recoveryPlannerStarts += 1;
        const invocation = repository.startAgentInvocation(
          reducedClaim.run.id,
          reducedClaim.run.attemptToken,
          {
            workItemId: item.id,
            stageKey: spec.stageKey,
            role: spec.role,
            resolvedProfile: spec.resolvedProfile!,
          },
        );
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async () => { throw new Error("planner must not relaunch"); },
      synthesize: async (prompt, _profile, invocation) => {
        expect(prompt).toContain("# Persisted solo candidate");
        expect(prompt).not.toContain("Planner 2");
        const result = completed('{"decision":"plan","plan":"# Solo synthesis after restart"}');
        repository.finishAgentInvocation(
          invocation!.id,
          reducedClaim.run.id,
          reducedClaim.run.attemptToken,
          {
            status: result.status,
            result,
          },
        );
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(initialPlannerStarts).toBe(1);
    expect(recoveryPlannerSelections).toBe(0);
    expect(recoveryPlannerStarts).toBe(0);
    expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)?.candidateIds).toHaveLength(1);
    expect(repository.listAgentInvocations(item.id, claim.run.id)
      .filter(({ stageKey }) => stageKey === "plan")).toHaveLength(1);
  });

  it("keeps a materialized ordinal bound when recovery profile order reverses", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner"
        ? [codex, claude].filter(({ profile }) => (
            !(spec.excludedProviderFamilies ?? []).includes(profile.providerFamily)
          )).slice(0, spec.count)
        : [synthesizer],
      startInvocation: async (spec) => {
        if (spec.stageKey === "plan" && spec.resolvedProfile?.profile.id === "claude_local") {
          throw new Error("crash before ordinal two");
        }
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# OpenAI ordinal one"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async () => { throw new Error("must not synthesize"); },
    }))).rejects.toThrow("crash before ordinal two");

    const recoveryStarts: string[] = [];
    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "synthesizer") return [synthesizer];
        expect(spec.count).toBe(1);
        expect((spec as { excludedProviderFamilies?: readonly string[] }).excludedProviderFamilies)
          .toEqual(["openai"]);
        return [claude, codex].slice(0, spec.count);
      },
      startInvocation: async (spec) => {
        recoveryStarts.push(`${spec.stageKey}:${spec.resolvedProfile?.profile.id}`);
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Anthropic ordinal two"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Stable synthesis"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(recoveryStarts).toEqual(["plan:claude_local", "synthesis:openrouter_fixture"]);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id).map(({ invocationId }) => invocationId))
      .toHaveLength(2);
    expect(repository.listAgentInvocations(item.id, claim.run.id)
      .filter(({ stageKey }) => stageKey === "plan")
      .map(({ providerFamily }) => providerFamily)).toEqual(["openai", "anthropic"]);
  });

  it("materializes an unbound finished ordinal before selecting around its provider family", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const checkpoint = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "plan",
      role: "planner",
      resolvedProfile: codex,
    });
    const checkpointResult = completed('{"decision":"plan","plan":"# Finished OpenAI checkpoint"}');
    repository.finishAgentInvocation(checkpoint.id, claim.run.id, claim.run.attemptToken, {
      status: checkpointResult.status,
      result: checkpointResult,
    });
    const starts: string[] = [];

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "synthesizer") return [synthesizer];
        expect(spec.count).toBe(1);
        expect((spec as { excludedProviderFamilies?: readonly string[] }).excludedProviderFamilies)
          .toEqual(["openai"]);
        return [claude, codex].slice(0, spec.count);
      },
      startInvocation: async (spec) => {
        starts.push(`${spec.stageKey}:${spec.resolvedProfile?.profile.id}`);
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Fresh Anthropic candidate"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Checkpoint synthesis"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(starts).toEqual(["plan:claude_local", "synthesis:openrouter_fixture"]);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id).map(({ invocationId }) => invocationId))
      .toContain(checkpoint.id);
    expect(repository.listAgentInvocations(item.id, claim.run.id)
      .filter(({ stageKey }) => stageKey === "plan")
      .map(({ providerFamily }) => providerFamily)).toEqual(["openai", "anthropic"]);
  });

  it("settles synthesis when its profile becomes unavailable during recovery", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner" ? [codex, claude] : [synthesizer],
      startInvocation: async (spec) => {
        if (spec.stageKey === "synthesis") throw new Error("crash before synthesis provider start");
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed(`{"decision":"plan","plan":"# Candidate ${invocation!.sequence}"}`);
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async () => { throw new Error("must not synthesize"); },
    }))).rejects.toThrow("crash before synthesis provider start");

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => {
        if (spec.role === "synthesizer") {
          throw new ProfileSelectionError("no_matching_profile", "Synthesizer unavailable");
        }
        return [codex, claude];
      },
      startInvocation: async () => { throw new Error("no provider may start"); },
      plan: async () => { throw new Error("planner must not relaunch"); },
      synthesize: async () => { throw new Error("synthesizer must not launch"); },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "unsupported", error: "Synthesizer unavailable" },
    });
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: "passed" });
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "synthesis"))
      .toMatchObject({ status: "failed" });
    expect(repository.listReviews(item.id)).toEqual([]);
  });

  it("materializes a finished planner invocation before launching only the missing candidate", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const checkpoint = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
      workItemId: item.id,
      stageKey: "plan",
      role: "planner",
      resolvedProfile: codex,
    });
    const checkpointResult = completed('{"decision":"plan","plan":"# Checkpoint candidate"}');
    repository.finishAgentInvocation(checkpoint.id, claim.run.id, claim.run.attemptToken, {
      status: checkpointResult.status,
      result: checkpointResult,
    });
    const starts: string[] = [];

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner"
        ? [codex, claude].filter(({ profile }) => (
            !(spec.excludedProviderFamilies ?? []).includes(profile.providerFamily)
          )).slice(0, spec.count)
        : [synthesizer],
      startInvocation: async (spec) => {
        starts.push(`${spec.stageKey}:${spec.resolvedProfile?.profile.id}`);
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (prompt, _profile, invocation) => {
        expect(prompt).not.toContain("# Checkpoint candidate");
        const result = completed('{"decision":"plan","plan":"# Fresh candidate"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Recovered synthesis"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(starts).toEqual(["plan:claude_local", "synthesis:openrouter_fixture"]);
    expect(repository.listDeliberationCandidates(item.id, claim.run.id).map(({ invocationId }) => invocationId))
      .toContain(checkpoint.id);
  });

  it("materializes a finished synthesis invocation without launching another provider", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    const preselectProfiles: PlanningStageHandlers["preselectProfiles"] = async (spec) => (
      spec.role === "planner" ? [codex, claude] : [synthesizer]
    );

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles,
      startInvocation: async (spec) => {
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed(`{"decision":"plan","plan":"# Candidate ${invocation!.sequence}"}`);
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Durable synthesis checkpoint"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        throw new Error("simulated crash after synthesis checkpoint");
      },
    }))).rejects.toThrow("simulated crash after synthesis checkpoint");

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles,
      startInvocation: async () => { throw new Error("provider must not relaunch"); },
      plan: async () => { throw new Error("planner must not relaunch"); },
      synthesize: async () => { throw new Error("synthesizer must not relaunch"); },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(repository.listAgentInvocations(item.id, claim.run.id)).toHaveLength(3);
    expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeDefined();
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("reuses a candidate artifact left unlinked by an interrupted persistence step", async () => {
    const { repository, claim, item, runDirectory, reopen } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    const originalRecordCandidate = repository.recordDeliberationCandidate.bind(repository);
    repository.recordDeliberationCandidate = () => {
      throw new Error("simulated interruption after candidate artifact insert");
    };

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner" ? [codex, claude] : [synthesizer],
      startInvocation: async (spec) => {
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Reusable candidate"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async () => { throw new Error("synthesis must not start before restart"); },
    }))).rejects.toThrow("simulated interruption after candidate artifact insert");
    repository.recordDeliberationCandidate = originalRecordCandidate;
    const orphanCandidate = repository.listArtifacts(item.id)
      .find(({ kind }) => kind === "agent.plan_candidate")!;
    expect(orphanCandidate).toBeDefined();
    expect(repository.listDeliberationCandidates(item.id, claim.run.id)).toEqual([]);

    const restartedRepository = reopen();
    const recoveryStarts: string[] = [];
    const outcome = await executePlanningStages(restartedRepository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner"
        ? [claude]
        : [synthesizer],
      startInvocation: async (spec) => {
        recoveryStarts.push(`${spec.stageKey}:${spec.resolvedProfile?.profile.id}`);
        const invocation = restartedRepository.startAgentInvocation(
          claim.run.id,
          claim.run.attemptToken,
          {
            workItemId: item.id,
            stageKey: spec.stageKey,
            role: spec.role,
            resolvedProfile: spec.resolvedProfile!,
          },
        );
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Fresh candidate"}');
        restartedRepository.finishAgentInvocation(
          invocation!.id,
          claim.run.id,
          claim.run.attemptToken,
          { status: result.status, result },
        );
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Candidate recovery synthesis"}');
        restartedRepository.finishAgentInvocation(
          invocation!.id,
          claim.run.id,
          claim.run.attemptToken,
          { status: result.status, result },
        );
        return result;
      },
    }));

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(recoveryStarts).toEqual(["plan:claude_local", "synthesis:openrouter_fixture"]);
    expect(restartedRepository.listArtifacts(item.id)
      .filter(({ kind }) => kind === "agent.plan_candidate")).toHaveLength(2);
    const recoveredCandidates = restartedRepository.listDeliberationCandidates(item.id, claim.run.id);
    expect(recoveredCandidates).toHaveLength(2);
    expect(recoveredCandidates.find(({ plannerOrdinal }) => plannerOrdinal === 1)?.candidateArtifactId)
      .toBe(orphanCandidate.id);
    expect(restartedRepository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeDefined();
    expect(restartedRepository.listReviews(item.id)).toHaveLength(1);
  });

  it("reuses an unlinked synthesized plan without poisoning checkpoint or revision recovery", async () => {
    const { repository, claim, item, runDirectory, reopen } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    repository.recordDeliberationSynthesis = () => {
      throw new Error("simulated interruption after synthesis artifact insert");
    };

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner" ? [codex, claude] : [synthesizer],
      startInvocation: async (spec) => {
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed(`{"decision":"plan","plan":"# Candidate ${invocation!.sequence}"}`);
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Reusable synthesis"}');
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    }))).rejects.toThrow("simulated interruption after synthesis artifact insert");
    const orphanSynthesis = repository.listArtifacts(item.id)
      .find(({ kind }) => kind === "agent.plan")!;
    expect(orphanSynthesis).toBeDefined();
    expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 1)).toBeUndefined();

    const restartedRepository = reopen();
    expect(recoverPlanningCheckpoint(restartedRepository, claim, runDirectory)).toBe(false);
    expect(restartedRepository.listReviews(item.id)).toEqual([]);
    const recovered = await executePlanningStages(restartedRepository, claim, handlers(runDirectory, {
      preselectProfiles: async () => { throw new Error("profiles must not be reselected"); },
      startInvocation: async () => { throw new Error("provider must not relaunch"); },
      plan: async () => { throw new Error("planner must not relaunch"); },
      synthesize: async () => { throw new Error("synthesizer must not relaunch"); },
    }));

    expect(recovered).toEqual({ kind: "waiting_for_plan_review" });
    const roundOneSynthesis = restartedRepository.getDeliberationSynthesis(item.id, claim.run.id, 1);
    expect(roundOneSynthesis).toBeDefined();
    expect(roundOneSynthesis?.synthesizedArtifactId).toBe(orphanSynthesis.id);
    expect(restartedRepository.listArtifacts(item.id)
      .filter(({ kind }) => kind === "agent.plan")).toHaveLength(1);
    expect(restartedRepository.listAgentInvocations(item.id, claim.run.id)).toHaveLength(3);
    expect(restartedRepository.listReviews(item.id)).toHaveLength(1);

    const firstReview = restartedRepository.listReviews(item.id)[0]!;
    restartedRepository.requestPlanRevision(firstReview.id, firstReview.payloadHash, "Add rollback.");
    const continued = restartedRepository.claimPlanContinuation()!;
    const revised = await executePlanningStages(restartedRepository, continued, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner" ? [codex, claude] : [synthesizer],
      startInvocation: async (spec) => {
        const invocation = restartedRepository.startAgentInvocation(
          continued.run.id,
          continued.run.attemptToken,
          {
            workItemId: item.id,
            stageKey: spec.stageKey,
            role: spec.role,
            resolvedProfile: spec.resolvedProfile!,
          },
        );
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed(`{"decision":"plan","plan":"# Revision ${invocation!.sequence}"}`);
        restartedRepository.finishAgentInvocation(
          invocation!.id,
          continued.run.id,
          continued.run.attemptToken,
          { status: result.status, result },
        );
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed('{"decision":"plan","plan":"# Revised synthesis"}');
        restartedRepository.finishAgentInvocation(
          invocation!.id,
          continued.run.id,
          continued.run.attemptToken,
          { status: result.status, result },
        );
        return result;
      },
    }));

    expect(revised).toEqual({ kind: "waiting_for_plan_review" });
    expect(restartedRepository.listDeliberationCandidates(item.id, claim.run.id).map(({ round }) => round))
      .toEqual([1, 1, 2, 2]);
    expect(restartedRepository.getDeliberationSynthesis(item.id, claim.run.id, 2)).toBeDefined();
    expect(restartedRepository.listArtifacts(item.id)
      .filter(({ kind }) => kind === "agent.plan")).toHaveLength(2);
    expect(restartedRepository.listReviews(item.id)).toHaveLength(2);
  });

  it("starts a fresh candidate and synthesis round after deliberate plan revision", async () => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    const codex = resolvedProfile("codex_local");
    const claude = resolvedProfile("claude_local");
    const synthesizer = resolvedProfile("openrouter_fixture");
    let candidateNumber = 0;
    let activeClaim = claim;
    const stageHandlers = handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner" ? [codex, claude] : [synthesizer],
      startInvocation: async (spec) => {
        const invocation = repository.startAgentInvocation(activeClaim.run.id, activeClaim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile!,
        });
        return { profile: spec.resolvedProfile!, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        candidateNumber += 1;
        const result = completed(JSON.stringify({
          decision: "plan",
          plan: `# Candidate ${candidateNumber}`,
        }));
        repository.finishAgentInvocation(invocation!.id, activeClaim.run.id, activeClaim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async (_prompt, _profile, invocation) => {
        const result = completed(JSON.stringify({
          decision: "plan",
          plan: `# Synthesis ${Math.ceil(candidateNumber / 2)}`,
        }));
        repository.finishAgentInvocation(invocation!.id, activeClaim.run.id, activeClaim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
    });
    await executePlanningStages(repository, claim, stageHandlers);
    const firstReview = repository.listReviews(item.id)[0]!;
    repository.requestPlanRevision(firstReview.id, firstReview.payloadHash, "Add rollback.");
    const continued = repository.claimPlanContinuation()!;
    activeClaim = continued;

    const outcome = await executePlanningStages(repository, continued, stageHandlers);

    expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
    expect(repository.listDeliberationCandidates(item.id, claim.run.id).map(({ round }) => round))
      .toEqual([1, 1, 2, 2]);
    expect(repository.getDeliberationSynthesis(item.id, claim.run.id, 2)).toBeDefined();
    expect(repository.listArtifacts(item.id).filter(({ kind }) => kind === "agent.plan"))
      .toHaveLength(2);
    expect(repository.listReviews(item.id)).toHaveLength(2);
  });

  it.each([
    ["malformed", completed("not-json"), "failed"],
    ["failed", { status: "failed", output: "", error: "planner failed", transient: false }, "failed"],
    ["cancelled", { status: "cancelled", output: "" }, "cancelled"],
    ["needs_input", {
      status: "needs_input",
      questions: [{ id: "q", prompt: "Need input" }],
      reason: "blocked",
      suggestedAssumptions: [],
    }, "failed"],
  ] as const)("stops deliberate planning after a %s planner result", async (_name, plannerResult, stageStatus) => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    let starts = 0;
    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner"
        ? [resolvedProfile("codex_local"), resolvedProfile("claude_local")]
        : [resolvedProfile("openrouter_fixture")],
      startInvocation: async (spec) => {
        starts += 1;
        return { profile: spec.resolvedProfile!, invocation: {} as never };
      },
      plan: async () => plannerResult,
      synthesize: async () => { throw new Error("synthesis must not start"); },
    }));

    expect(outcome).toMatchObject({ kind: "result", result: { status: stageStatus === "cancelled" ? "cancelled" : "failed" } });
    expect(starts).toBe(1);
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: stageStatus });
    expect(repository.listReviews(item.id)).toEqual([]);
  });

  it.each([
    ["malformed", completed("not-json"), "failed"],
    ["failed", { status: "failed", output: "", error: "synthesis failed", transient: false }, "failed"],
    ["cancelled", { status: "cancelled", output: "" }, "cancelled"],
    ["needs_input", {
      status: "needs_input",
      questions: [{ id: "q", prompt: "Need input" }],
      reason: "blocked",
      suggestedAssumptions: [],
    }, "failed"],
  ] as const)("does not create approval after a %s synthesis result", async (_name, synthesisResult, stageStatus) => {
    const { repository, claim, item, runDirectory } = createClaim("deliberate");
    let starts = 0;
    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      preselectProfiles: async (spec) => spec.role === "planner"
        ? [resolvedProfile("codex_local"), resolvedProfile("claude_local")]
        : [resolvedProfile("openrouter_fixture")],
      startInvocation: async (spec) => {
        starts += 1;
        if (!spec.resolvedProfile) throw new Error("Expected preselected profile");
        const invocation = repository.startAgentInvocation(claim.run.id, claim.run.attemptToken, {
          workItemId: item.id,
          stageKey: spec.stageKey,
          role: spec.role,
          resolvedProfile: spec.resolvedProfile,
        });
        return { profile: spec.resolvedProfile, invocation };
      },
      plan: async (_prompt, _profile, invocation) => {
        const result = completed(JSON.stringify({ decision: "plan", plan: `# Candidate ${starts}` }));
        repository.finishAgentInvocation(invocation!.id, claim.run.id, claim.run.attemptToken, {
          status: result.status,
          result,
        });
        return result;
      },
      synthesize: async () => synthesisResult,
    }));

    expect(outcome).toMatchObject({ kind: "result", result: { status: stageStatus === "cancelled" ? "cancelled" : "failed" } });
    expect(starts).toBe(3);
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: "passed" });
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "synthesis"))
      .toMatchObject({ status: stageStatus });
    expect(repository.listReviews(item.id)).toEqual([]);
  });

  it("uses selector, planner, and executor role provenance from frozen capabilities", async () => {
    for (const mode of ["agent_selected", "plan"] as const) {
      const { repository, claim, runDirectory } = createClaim(mode);
      const roles: string[] = [];
      const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
        startInvocation: async (spec) => {
          roles.push(`${spec.role}:${spec.requiredCapabilities.join(",")}`);
          return { profile: {} as never, invocation: {} as never };
        },
        plan: async () => completed(mode === "agent_selected"
          ? '{"decision":"direct"}'
          : '{"decision":"plan","plan":"# Plan"}'),
      }));

      expect(roles[0]).toBe(mode === "agent_selected" ? "selector:planning" : "planner:planning");
      if (mode === "agent_selected") {
        expect(outcome.kind).toBe("result");
        expect(roles[1]).toBe("executor:execution");
      }
    }
  });

  it("preserves direct execution without invoking a planner", async () => {
    const { repository, claim, runDirectory } = createClaim("direct");
    const calls: string[] = [];

    const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
      prepare: () => { calls.push("prepare"); },
      plan: async () => {
        throw new Error("direct mode must not plan");
      },
      execute: async (prompt) => {
        calls.push("execute");
        expect(prompt).toContain("Complete the requested work");
        return completed("direct result");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "completed", output: "direct result" },
    });
    expect(calls).toEqual(["prepare", "execute"]);
  });

  it("enforces the final direct prompt limit after workflow context is appended", async () => {
    const { repository, claim, runDirectory } = createClaim("direct");
    let executed = false;

    await expect(executePlanningStages(repository, claim, handlers(runDirectory, {
      workflowContext: "x".repeat(160_000),
      execute: async () => {
        executed = true;
        return completed("must not execute");
      },
    }))).rejects.toThrow("Execution context exceeds 160000 bytes");

    expect(executed).toBe(false);
  });

  it("parks a read-only hash-bound plan and resumes its exact approved bytes", async () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    const approvedPlan = "# Plan\n\n1. Test.\n2. Ship.";
    const review = await parkPlan(repository, claim, runDirectory, approvedPlan);
    const artifact = repository.listArtifacts(item.id)[0]!;
    const metadata = artifact.metadata as Record<string, unknown>;

    expect(artifact.path).toBe(join(runDirectory, "plans", "round-1", "plan.md"));
    expect(statSync(artifact.path).mode & 0o777).toBe(0o400);
    expect(readFileSync(artifact.path, "utf8")).toBe(approvedPlan);
    expect(metadata).toMatchObject({
      bytes: Buffer.byteLength(approvedPlan),
      sha256: createHash("sha256").update(approvedPlan).digest("hex"),
      round: 1,
      mode: "plan",
      selected_mode: "plan",
      reduced_deliberation: false,
    });
    expect(repository.listReviews(item.id)).toEqual([review]);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");

    repository.approvePlanReview(review.id, review.payloadHash, "reviewer");
    const continued = repository.claimPlanContinuation()!;
    let executionPrompt = "";
    const outcome = await executePlanningStages(repository, continued, handlers(runDirectory, {
      workflowContext: "# Verified Research context\n\nimmutable snapshot bytes",
      prepare: () => { throw new Error("passed prepare must not repeat"); },
      plan: async () => { throw new Error("passed planner must not repeat"); },
      execute: async (prompt) => {
        executionPrompt = prompt;
        return completed("planned result");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "completed", output: "planned result" },
    });
    expect(executionPrompt).toContain(`## Approved plan\n${approvedPlan}`);
    expect(executionPrompt).toContain("# Verified Research context\n\nimmutable snapshot bytes");
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "execute"))
      .toMatchObject({ status: "running", attemptCount: 1 });
  });

  it("includes the verified workflow context exactly once after execution input continuation", async () => {
    const { repository, claim, runDirectory } = createClaim("plan");
    const review = await parkPlan(repository, claim, runDirectory);
    repository.approvePlanReview(review.id, review.payloadHash, "reviewer");
    const approved = repository.claimPlanContinuation()!;
    const workflowContext = "# Verified Research context\n\nimmutable snapshot bytes";
    const waiting = await executePlanningStages(repository, approved, handlers(runDirectory, {
      workflowContext,
      execute: async () => ({
        status: "needs_input",
        questions: [{ id: "scope", prompt: "Which scope?" }],
        reason: "Scope is required.",
        suggestedAssumptions: [],
      }),
    }));
    if (waiting.kind !== "result" || waiting.result.status !== "needs_input") {
      throw new Error("Expected an execution input request");
    }
    const paused = repository.pauseRunForInput(
      approved.run.id,
      approved.run.attemptToken,
      {
        questions: waiting.result.questions,
        reason: waiting.result.reason,
        suggestedAssumptions: waiting.result.suggestedAssumptions,
      },
    );
    if (paused.kind !== "waiting") throw new Error("Expected a waiting input gate");
    repository.respondToInputGate(paused.gate.id, paused.gate.requestHash, "all projects");
    const continued = repository.claimInputContinuation()!;
    let continuationPrompt = "";

    await executePlanningStages(repository, continued, handlers(runDirectory, {
      workflowContext,
      execute: async (prompt) => {
        continuationPrompt = prompt;
        return completed("continued result");
      },
    }), { inputGateId: paused.gate.id });

    expect(continuationPrompt.match(/# Verified Research context/g)).toHaveLength(1);
    expect(continuationPrompt).toContain("Response: all projects");
  });

  it("includes immutable round-one plan and revision notes in round two", async () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    const firstReview = await parkPlan(repository, claim, runDirectory, "# First plan");
    const firstArtifact = repository.listArtifacts(item.id)[0]!;
    const eventsBeforeRevision = repository.events(item.id);
    repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Add rollback steps.",
      "reviewer",
    );
    const continued = repository.claimPlanContinuation()!;
    let revisionPrompt = "";

    await executePlanningStages(repository, continued, handlers(runDirectory, {
      prepare: () => { throw new Error("passed prepare must not repeat"); },
      plan: async (prompt) => {
        revisionPrompt = prompt;
        return completed('{"decision":"plan","plan":"# Revised plan\\n\\nAdd rollback."}');
      },
    }));

    expect(revisionPrompt).toContain("### Revision round 1\nPlan:\n# First plan");
    expect(revisionPrompt).toContain("Revision notes:\nAdd rollback steps.");
    expect(repository.getArtifact(firstArtifact.id)).toEqual(firstArtifact);
    expect(repository.events(item.id).slice(0, eventsBeforeRevision.length)).toEqual(eventsBeforeRevision);
    expect(repository.listArtifacts(item.id).map(({ path }) => path)).toEqual([
      join(runDirectory, "plans", "round-1", "plan.md"),
      join(runDirectory, "plans", "round-2", "plan.md"),
    ]);
  });

  it("supports agent-selected direct and planned decisions", async () => {
    for (const decision of ["direct", "plan"] as const) {
      const { repository, claim, item, runDirectory } = createClaim("agent_selected");
      let executorCalls = 0;
      const outcome = await executePlanningStages(repository, claim, handlers(runDirectory, {
        plan: async () => completed(decision === "direct"
          ? '{"decision":"direct"}'
          : '{"decision":"plan","plan":"# Selected plan"}'),
        execute: async () => {
          executorCalls += 1;
          return completed("selected direct result");
        },
      }));

      if (decision === "direct") {
        expect(outcome).toMatchObject({ kind: "result", result: { status: "completed" } });
        expect(executorCalls).toBe(1);
        expect(repository.listReviews(item.id)).toEqual([]);
      } else {
        expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
        expect(executorCalls).toBe(0);
        expect(repository.listReviews(item.id)).toHaveLength(1);
      }
    }
  });

  it("requires another plan when an agent-selected plan enters revision", async () => {
    const { repository, claim, item, runDirectory } = createClaim("agent_selected");
    const firstReview = await parkPlan(repository, claim, runDirectory, "# Selected plan");
    repository.requestPlanRevision(
      firstReview.id,
      firstReview.payloadHash,
      "Add rollback steps.",
    );
    const continued = repository.claimPlanContinuation()!;
    let executorCalls = 0;

    const outcome = await executePlanningStages(repository, continued, handlers(runDirectory, {
      plan: async (prompt) => {
        expect(prompt).toContain("## Mode\nplan");
        return completed('{"decision":"direct"}');
      },
      execute: async () => {
        executorCalls += 1;
        return completed("must not execute");
      },
    }));

    expect(outcome).toMatchObject({
      kind: "result",
      result: { status: "failed", error: expect.stringContaining("direct is not allowed") },
    });
    expect(executorCalls).toBe(0);
    expect(repository.getWorkItem(item.id)?.state).toBe("running");
    expect(repository.listRunStages(claim.run.id).find(({ stageKey }) => stageKey === "plan"))
      .toMatchObject({ status: "failed" });
  });

  it("ends plan-only at approval", async () => {
    const planOnly = createClaim("plan_only");
    let planOnlyExecutorCalls = 0;
    const planOnlyOutcome = await executePlanningStages(
      planOnly.repository,
      planOnly.claim,
      handlers(planOnly.runDirectory, {
        execute: async () => {
          planOnlyExecutorCalls += 1;
          return completed("must not execute");
        },
      }),
    );
    expect(planOnlyOutcome).toEqual({ kind: "waiting_for_plan_review" });
    const planOnlyReview = planOnly.repository.listReviews(planOnly.item.id)[0]!;
    planOnly.repository.approvePlanReview(planOnlyReview.id, planOnlyReview.payloadHash);
    expect(planOnly.repository.getWorkItem(planOnly.item.id)?.state).toBe("completed");
    expect(planOnlyExecutorCalls).toBe(0);

  });

  it.each(["plan", "plan_only"] as const)(
    "runs Research %s through one planner and survives restart at approval",
    async (mode) => {
      const fixture = createClaim(mode, false, "research");
      let plannerCalls = 0;
      let executorCalls = 0;
      const parked = await executePlanningStages(
        fixture.repository,
        fixture.claim,
        handlers(fixture.runDirectory, {
          plan: async () => {
            plannerCalls += 1;
            return completed('{"decision":"plan","plan":"# Research plan"}');
          },
        }),
      );
      expect(parked).toEqual({ kind: "waiting_for_plan_review" });

      expect(fixture.claim.run.workflowVersion).toBe("1.1.0");
      expect(fixture.repository.listRunStages(fixture.claim.run.id).map(({ stageKey }) => stageKey))
        .toEqual(["prepare", "plan", "plan_review", "execute", "review"]);
      const review = fixture.repository.listReviews(fixture.item.id)[0]!;
      fixture.repository.approvePlanReview(review.id, review.payloadHash, "reviewer");

      if (mode === "plan_only") {
        const reopened = fixture.reopen();
        expect(reopened.getWorkItem(fixture.item.id)?.state).toBe("completed");
        expect(reopened.claimPlanContinuation()).toBeUndefined();
      } else {
        const reopened = fixture.reopen();
        const continued = reopened.claimPlanContinuation();
        if (!continued) throw new Error("Expected approved Research continuation after restart");
        const outcome = await executePlanningStages(reopened, continued, handlers(fixture.runDirectory, {
          prepare: () => { throw new Error("Research prepare must not repeat after restart"); },
          plan: async () => {
            plannerCalls += 1;
            return completed('{"decision":"plan","plan":"must not repeat"}');
          },
          execute: async () => {
            executorCalls += 1;
            return completed("Research complete");
          },
        }));
        expect(outcome).toMatchObject({ kind: "result", result: { status: "completed" } });
      }

      expect(plannerCalls).toBe(1);
      expect(executorCalls).toBe(mode === "plan" ? 1 : 0);
    },
  );

  it.each(["direct", "plan"] as const)(
    "supports the Research agent-selected %s outcome without synthesis",
    async (decision) => {
      const fixture = createClaim("agent_selected", false, "research");
      let executorCalls = 0;
      const outcome = await executePlanningStages(
        fixture.repository,
        fixture.claim,
        handlers(fixture.runDirectory, {
          plan: async () => completed(decision === "direct"
            ? '{"decision":"direct"}'
            : '{"decision":"plan","plan":"# Selected Research plan"}'),
          execute: async () => {
            executorCalls += 1;
            return completed("Research complete");
          },
        }),
      );

      expect(fixture.repository.listRunStages(fixture.claim.run.id).map(({ stageKey }) => stageKey))
        .toEqual(["prepare", "plan", "plan_review", "execute", "review"]);
      if (decision === "direct") {
        expect(outcome).toMatchObject({ kind: "result", result: { status: "completed" } });
        expect(executorCalls).toBe(1);
      } else {
        expect(outcome).toEqual({ kind: "waiting_for_plan_review" });
        const review = fixture.repository.listReviews(fixture.item.id)[0]!;
        expect(() => fixture.repository.approvePlanReview(review.id, review.payloadHash, "reviewer"))
          .not.toThrow();
        expect(executorCalls).toBe(0);
      }
    },
  );

  it("recovers only the exact physical plan checkpoint", () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const path = join(runDirectory, "plans", "round-1", "plan.md");
    mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
    const plan = "# Durable plan";
    writeFileSync(path, plan, { mode: 0o600 });
    chmodSync(path, 0o400);
    const hash = createHash("sha256").update(plan).digest("hex");
    repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "agent.plan",
      path,
      metadata: {
        bytes: Buffer.byteLength(plan),
        sha256: hash,
        round: 1,
        mode: "plan",
        selected_mode: "plan",
        reduced_deliberation: false,
        media_type: "text/markdown",
      },
    });

    expect(recoverPlanningCheckpoint(repository, claim, runDirectory)).toBe(true);
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("adopts a read-only plan file when a crash precedes its artifact insert", () => {
    const { repository, claim, item, runDirectory } = createClaim("plan");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
    const path = join(runDirectory, "plans", "round-1", "plan.md");
    mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
    const plan = "# Plan written before crash";
    writeFileSync(path, plan, { mode: 0o600 });
    chmodSync(path, 0o400);

    expect(repository.listArtifacts(item.id)).toEqual([]);
    expect(recoverPlanningCheckpoint(repository, claim, runDirectory)).toBe(true);

    const artifact = repository.listArtifacts(item.id)[0]!;
    expect(artifact).toMatchObject({
      kind: "agent.plan",
      path,
      metadata: {
        bytes: Buffer.byteLength(plan),
        sha256: createHash("sha256").update(plan).digest("hex"),
        round: 1,
        mode: "plan",
      },
    });
    expect(repository.getWorkItem(item.id)?.state).toBe("needs_review");
    expect(repository.listReviews(item.id)).toHaveLength(1);
  });

  it("rejects recovered plan checkpoints with altered path, mode, bytes, hash, or permissions", () => {
    for (const alteration of ["path", "mode", "bytes", "hash", "permissions"] as const) {
      const { repository, claim, item, runDirectory } = createClaim("plan");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
      const path = join(runDirectory, "plans", "round-1", "plan.md");
      mkdirSync(join(runDirectory, "plans", "round-1"), { recursive: true, mode: 0o700 });
      const plan = "# Bound plan";
      writeFileSync(path, plan, { mode: 0o600 });
      if (alteration !== "permissions") chmodSync(path, 0o400);
      const hash = createHash("sha256").update(plan).digest("hex");
      repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
        kind: "agent.plan",
        path: alteration === "path" ? join(runDirectory, "plan.md") : path,
        metadata: {
          bytes: alteration === "bytes" ? Buffer.byteLength(plan) + 1 : Buffer.byteLength(plan),
          sha256: alteration === "hash" ? "0".repeat(64) : hash,
          round: 1,
          mode: alteration === "mode" ? "agent_selected" : "plan",
          selected_mode: "plan",
          reduced_deliberation: false,
          media_type: "text/markdown",
        },
      });

      expect(() => recoverPlanningCheckpoint(repository, claim, runDirectory)).toThrow();
      expect(repository.getWorkItem(item.id)?.state).toBe("running");
      expect(repository.listReviews(item.id)).toEqual([]);
    }
  });
});
