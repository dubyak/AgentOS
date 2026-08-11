import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  readPhysicalPlanFile,
  readVerifiedPlanFile,
  RunAttemptNotActiveError,
  type AgentRepository,
  type AgentInvocationRecord,
  type ArtifactRecord,
  type ClaimedRun,
} from "../db/repository.js";
import type { WorkItem } from "../core/schema.js";
import type { AgentResult } from "./adapter.js";
import { ProfileSelectionError, type ResolvedAgentProfile } from "./profile-registry.js";
import { buildInvocationContext } from "./context-pack.js";
import {
  buildExecutionPrompt,
  buildPlanningPrompt,
  parsePlanningOutput,
  type PlanningMode,
  type PriorPlan,
} from "./planning.js";
import { executeGeneralStages } from "./stage-executor.js";
import type { AgentInvocationSpec, StartedAgentInvocation } from "./stage-executor.js";

export interface PlanningStageHandlers {
  readonly runDirectory: string;
  prepare(): void | Promise<void>;
  startInvocation?(spec: AgentInvocationSpec): Promise<StartedAgentInvocation>;
  plan(
    prompt: string,
    profile: ResolvedAgentProfile | undefined,
    invocation: AgentInvocationRecord | undefined,
  ): Promise<AgentResult>;
  execute(
    prompt: string,
    profile: ResolvedAgentProfile | undefined,
    invocation: AgentInvocationRecord | undefined,
  ): Promise<AgentResult>;
}

export interface PlanningContinuation {
  readonly inputGateId?: string;
}

export type PlanningStageOutcome =
  | { readonly kind: "waiting_for_plan_review" }
  | { readonly kind: "result"; readonly result: AgentResult };

interface FrozenPolicySnapshot {
  readonly definition: { readonly id: string; readonly version: string };
  readonly selectedMode: string;
  readonly resolvedMode: string;
  readonly yolo: boolean;
  readonly reducedDeliberation: boolean;
  readonly policy: {
    readonly planning: { readonly selectors: readonly { readonly capability: string }[] };
    readonly roles: {
      readonly executor: { readonly selectors: readonly { readonly capability: string }[] };
    };
  };
}

const UNAVAILABLE_REJECTED_PLAN = "[Rejected plan content unavailable: physical artifact failed verification.]";

interface PlanArtifactMetadata {
  readonly bytes: number;
  readonly sha256: string;
  readonly round: number;
  readonly mode: PlanningMode;
  readonly selected_mode: string;
  readonly reduced_deliberation: boolean;
  readonly media_type: "text/markdown";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function planningMode(claim: ClaimedRun): PlanningMode {
  const mode = claim.run.resolvedMode;
  if (mode === "plan" || mode === "plan_only" || mode === "agent_selected") return mode;
  throw new Error(`Run does not require planning: ${mode ?? "unversioned"}`);
}

function frozenPolicy(claim: ClaimedRun): FrozenPolicySnapshot {
  if (claim.run.policySnapshot === undefined) throw new Error("Run has no frozen planning policy");
  const snapshot = record(JSON.parse(claim.run.policySnapshot));
  const definition = record(snapshot?.definition);
  const policy = record(snapshot?.policy);
  const planning = record(policy?.planning);
  const roles = record(policy?.roles);
  const executor = record(roles?.executor);
  const planningSelectors = planning?.selectors;
  const executorSelectors = executor?.selectors;
  if (!Array.isArray(planningSelectors) || !Array.isArray(executorSelectors)) {
    throw new Error("Run frozen planning policy is invalid");
  }
  if (
    typeof definition?.id !== "string"
    || typeof definition.version !== "string"
    || definition.id !== claim.run.workflowId
    || definition.version !== claim.run.workflowVersion
    || snapshot?.selectedMode !== claim.run.selectedMode
    || snapshot?.resolvedMode !== claim.run.resolvedMode
    || snapshot?.yolo !== claim.run.yolo
    || snapshot?.reducedDeliberation !== claim.run.reducedDeliberation
  ) {
    throw new Error("Run frozen planning policy does not match the claim");
  }
  const parseSelectors = (selectors: unknown[]): { capability: string }[] => selectors.map((selector) => {
    const candidate = record(selector);
    if (typeof candidate?.capability !== "string" || candidate.capability.length === 0) {
      throw new Error("Run frozen planning policy is invalid");
    }
    return { capability: candidate.capability };
  });
  return {
    definition: { id: definition.id, version: definition.version },
    selectedMode: claim.run.selectedMode!,
    resolvedMode: claim.run.resolvedMode!,
    yolo: claim.run.yolo,
    reducedDeliberation: claim.run.reducedDeliberation,
    policy: {
      planning: { selectors: parseSelectors(planningSelectors) },
      roles: { executor: { selectors: parseSelectors(executorSelectors) } },
    },
  };
}

function role(selectors: readonly { readonly capability: string }[]): string {
  return `Required capabilities: ${selectors.map(({ capability }) => capability).join(", ")}`;
}

function safeWorkItem(repository: AgentRepository, workItem: WorkItem): WorkItem {
  return repository.sanitizeForPersistence(workItem) as WorkItem;
}

function failedResult(repository: AgentRepository, error: unknown): AgentResult {
  return {
    status: "failed",
    output: "",
    error: String(repository.sanitizeForPersistence(
      error instanceof Error ? error.message : String(error),
    )),
    transient: false,
  };
}

function ensurePhysicalDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isDirectory()) {
    throw new Error(`Plan artifact directory is not physical: ${path}`);
  }
}

function planPath(runDirectory: string, round: number): string {
  const root = resolve(runDirectory);
  const plansDirectory = resolve(root, "plans");
  const roundDirectory = resolve(plansDirectory, `round-${round}`);
  const path = resolve(roundDirectory, "plan.md");
  if (
    dirname(plansDirectory) !== root
    || dirname(roundDirectory) !== plansDirectory
    || dirname(path) !== roundDirectory
  ) {
    throw new Error("Invalid plan artifact path");
  }
  return path;
}

function expectedMetadata(claim: ClaimedRun, round: number, content: Buffer): PlanArtifactMetadata {
  return {
    bytes: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
    round,
    mode: planningMode(claim),
    selected_mode: claim.run.selectedMode ?? planningMode(claim),
    reduced_deliberation: claim.run.reducedDeliberation,
    media_type: "text/markdown",
  };
}

function parsePlanMetadata(
  artifact: ArtifactRecord,
  claim: ClaimedRun,
  round: number,
): PlanArtifactMetadata {
  const metadata = record(artifact.metadata);
  const expectedMode = planningMode(claim);
  const selectedMode = claim.run.selectedMode ?? expectedMode;
  if (
    metadata === undefined
    || typeof metadata.bytes !== "number"
    || !Number.isSafeInteger(metadata.bytes)
    || metadata.bytes < 0
    || typeof metadata.sha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(metadata.sha256)
    || metadata.round !== round
    || metadata.mode !== expectedMode
    || metadata.selected_mode !== selectedMode
    || metadata.reduced_deliberation !== claim.run.reducedDeliberation
    || metadata.media_type !== "text/markdown"
  ) {
    throw new Error("Plan artifact metadata is invalid");
  }
  return metadata as unknown as PlanArtifactMetadata;
}

function readVerifiedPlan(
  artifact: ArtifactRecord,
  claim: ClaimedRun,
  runDirectory: string,
  round: number,
  unavailableFallback?: string,
): string {
  if (artifact.kind !== "agent.plan") throw new Error("Artifact is not an agent plan");
  const expectedPath = planPath(runDirectory, round);
  if (resolve(artifact.path) !== expectedPath) throw new Error("Plan artifact path is invalid");
  const metadata = parsePlanMetadata(artifact, claim, round);
  let content: Buffer;
  try {
    content = readVerifiedPlanFile(expectedPath, metadata.bytes, metadata.sha256);
  } catch (error) {
    if (unavailableFallback === undefined) throw error;
    return unavailableFallback;
  }
  return content.toString("utf8");
}

function persistPlan(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
  round: number,
  plan: string,
): ArtifactRecord {
  const safePlan = String(repository.sanitizeForPersistence(plan));
  const content = Buffer.from(safePlan, "utf8");
  const path = planPath(runDirectory, round);
  ensurePhysicalDirectory(resolve(runDirectory, "plans"));
  ensurePhysicalDirectory(dirname(path));
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  chmodSync(path, 0o400);
  const metadata = expectedMetadata(claim, round, content);
  return repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
    kind: "agent.plan",
    path,
    metadata: {
      label: `Plan ${round}`,
      ...metadata,
    },
  });
}

function planHistory(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
): PriorPlan[] {
  return repository.listPlanHistory(claim.workItem.id, claim.run.id).map((entry) => ({
    round: entry.round,
    plan: readVerifiedPlan(
      entry.artifact,
      claim,
      runDirectory,
      entry.round,
      entry.review.status === "rejected" ? UNAVAILABLE_REJECTED_PLAN : undefined,
    ),
    revisionNotes: entry.revisionNotes,
  }));
}

function directPrompt(
  repository: AgentRepository,
  claim: ClaimedRun,
  continuation: PlanningContinuation | undefined,
): string {
  return buildInvocationContext({
    workItem: safeWorkItem(repository, claim.workItem),
    humanGates: continuation?.inputGateId === undefined
      ? []
      : repository.listHumanGates(claim.workItem.id)
          .filter(({ runId }) => runId === claim.run.id),
    currentObjective: continuation?.inputGateId === undefined
      ? "Complete the requested work."
      : "Continue the interrupted execution stage.",
  });
}

function plannedExecutionPrompt(
  repository: AgentRepository,
  claim: ClaimedRun,
  handlers: PlanningStageHandlers,
  continuation: PlanningContinuation | undefined,
): string {
  const history = repository.listPlanHistory(claim.workItem.id, claim.run.id);
  const approved = history.filter(({ review }) => review.status === "approved");
  if (approved.length !== 1 || history.at(-1)?.review.status !== "approved") {
    throw new Error("Run has no current approved plan");
  }
  const selected = approved[0]!;
  const plan = readVerifiedPlan(selected.artifact, claim, handlers.runDirectory, selected.round);
  const policy = frozenPolicy(claim);
  let prompt = buildExecutionPrompt({
    workItem: safeWorkItem(repository, claim.workItem),
    role: role(policy.policy.roles.executor.selectors),
    approvedPlan: plan,
    continuationContext: continuation?.inputGateId === undefined
      ? undefined
      : directPrompt(repository, claim, continuation),
  });
  return prompt;
}

function prepareStage(
  repository: AgentRepository,
  claim: ClaimedRun,
  handler: PlanningStageHandlers["prepare"],
): Promise<AgentResult | undefined> {
  const prepare = repository.listRunStages(claim.run.id)
    .find(({ stageKey }) => stageKey === "prepare");
  if (!prepare) throw new Error("Planning run has no prepare stage");
  if (prepare.status === "passed") return Promise.resolve(undefined);
  if (prepare.status !== "pending" && prepare.status !== "retrying") {
    throw new Error("Planning workflow stages are out of order");
  }
  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "running");
  return Promise.resolve(handler()).then(() => {
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "passed");
    return undefined;
  }, (error: unknown) => {
    const result = failedResult(repository, error);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "prepare", "failed", {
      errorSummary: result.status === "failed" ? result.error : undefined,
    });
    return result;
  });
}

export function recoverPlanningCheckpoint(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
): boolean {
  const plan = repository.listRunStages(claim.run.id)
    .find(({ stageKey }) => stageKey === "plan");
  if (plan?.status !== "running") return false;
  const history = repository.listPlanHistory(claim.workItem.id, claim.run.id);
  const reviewed = new Set(history.map(({ artifact }) => artifact.id));
  const candidates = repository.listArtifacts(claim.workItem.id).filter((artifact) => (
    artifact.runId === claim.run.id
    && artifact.kind === "agent.plan"
    && !reviewed.has(artifact.id)
  ));
  const round = history.length + 1;
  if (candidates.length === 0) {
    const path = planPath(runDirectory, round);
    let content: Buffer;
    try {
      content = readPhysicalPlanFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
      kind: "agent.plan",
      path,
      metadata: {
        label: `Plan ${round}`,
        ...expectedMetadata(claim, round, content),
      },
    });
    const metadata = parsePlanMetadata(artifact, claim, round);
    repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
      artifactId: artifact.id,
      artifactHash: metadata.sha256,
    });
    return true;
  }
  if (candidates.length !== 1) throw new Error("Recovered planning checkpoint is ambiguous");
  const artifact = candidates[0]!;
  readVerifiedPlan(artifact, claim, runDirectory, round);
  const metadata = parsePlanMetadata(artifact, claim, round);
  repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
    artifactId: artifact.id,
    artifactHash: metadata.sha256,
  });
  return true;
}

export async function executePlanningStages(
  repository: AgentRepository,
  claim: ClaimedRun,
  handlers: PlanningStageHandlers,
  continuation?: PlanningContinuation,
): Promise<PlanningStageOutcome> {
  frozenPolicy(claim);
  if (claim.run.resolvedMode === "direct") {
    const policy = frozenPolicy(claim);
    const result = await executeGeneralStages(repository, claim, {
      prepare: handlers.prepare,
      startInvocation: handlers.startInvocation,
      execute: (profile, invocation) => handlers.execute(
        directPrompt(repository, claim, continuation),
        profile,
        invocation,
      ),
    }, continuation?.inputGateId, {
      role: "executor",
      requiredCapabilities: policy.policy.roles.executor.selectors.map(({ capability }) => capability),
    });
    return { kind: "result", result };
  }

  const mode = planningMode(claim);
  const prepared = await prepareStage(repository, claim, handlers.prepare);
  if (prepared !== undefined) return { kind: "result", result: prepared };
  const stages = repository.listRunStages(claim.run.id);
  const plan = stages.find(({ stageKey }) => stageKey === "plan");
  const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
  if (!plan || !planReview) throw new Error("Planning run has no planning stages");

  if (plan.status === "passed" && planReview.status === "waiting_for_human") {
    return { kind: "waiting_for_plan_review" };
  }
  if (plan.status === "passed" && (planReview.status === "passed" || planReview.status === "skipped")) {
    if (mode === "plan_only") throw new Error("Plan-only run cannot execute");
    const result = await executeGeneralStages(repository, claim, {
      prepare: handlers.prepare,
      startInvocation: handlers.startInvocation,
      execute: (profile, invocation) => handlers.execute(
        planReview.status === "skipped"
          ? directPrompt(repository, claim, continuation)
          : plannedExecutionPrompt(repository, claim, handlers, continuation),
        profile,
        invocation,
      ),
    }, continuation?.inputGateId, {
      role: "executor",
      requiredCapabilities: frozenPolicy(claim).policy.roles.executor.selectors
        .map(({ capability }) => capability),
    });
    return { kind: "result", result };
  }
  if (
    (plan.status !== "pending" && plan.status !== "retrying")
    || planReview.status !== "pending"
    || continuation?.inputGateId !== undefined
  ) {
    throw new Error("Planning workflow stages are out of order");
  }

  repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
  const history = planHistory(repository, claim, handlers.runDirectory);
  const invocationMode = mode === "agent_selected" && history.length > 0 ? "plan" : mode;
  const policy = frozenPolicy(claim);
  let plannerResult: AgentResult;
  try {
    const prompt = buildPlanningPrompt({
      workItem: safeWorkItem(repository, claim.workItem),
      mode: invocationMode,
      role: role(policy.policy.planning.selectors),
      priorPlans: history,
    });
    const started = await handlers.startInvocation?.({
      stageKey: "plan",
      role: invocationMode === "agent_selected" ? "selector" : "planner",
      requiredCapabilities: policy.policy.planning.selectors.map(({ capability }) => capability),
    });
    plannerResult = await handlers.plan(prompt, started?.profile, started?.invocation);
  } catch (error) {
    if (error instanceof ProfileSelectionError || error instanceof RunAttemptNotActiveError) throw error;
    plannerResult = failedResult(repository, error);
  }
  if (plannerResult.status !== "completed") {
    const result = plannerResult.status === "needs_input"
      ? failedResult(repository, "Planner input requests are not supported at the plan gate")
      : plannerResult;
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      "plan",
      result.status === "cancelled" ? "cancelled" : "failed",
      {
        errorSummary: result.status === "failed"
          ? String(repository.sanitizeForPersistence(result.error))
          : undefined,
      },
    );
    return { kind: "result", result };
  }

  let decision;
  try {
    decision = parsePlanningOutput(plannerResult.output, invocationMode);
  } catch (error) {
    const result = failedResult(repository, error);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "failed", {
      errorSummary: result.status === "failed" ? result.error : undefined,
    });
    return { kind: "result", result };
  }
  if (decision.decision === "direct") {
    repository.resolveAgentSelectedDirect(claim.run.id, claim.run.attemptToken);
    const result = await executeGeneralStages(repository, claim, {
      prepare: handlers.prepare,
      startInvocation: handlers.startInvocation,
      execute: (profile, invocation) => handlers.execute(
        directPrompt(repository, claim, continuation),
        profile,
        invocation,
      ),
    }, undefined, {
      role: "executor",
      requiredCapabilities: policy.policy.roles.executor.selectors.map(({ capability }) => capability),
    });
    return { kind: "result", result };
  }

  try {
    const round = history.length + 1;
    const artifact = persistPlan(repository, claim, handlers.runDirectory, round, decision.plan);
    const metadata = parsePlanMetadata(artifact, claim, round);
    repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
      artifactId: artifact.id,
      artifactHash: metadata.sha256,
    });
    return { kind: "waiting_for_plan_review" };
  } catch (error) {
    if (error instanceof RunAttemptNotActiveError) throw error;
    const result = failedResult(repository, error);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "failed", {
      errorSummary: result.status === "failed" ? result.error : undefined,
    });
    return { kind: "result", result };
  }
}
