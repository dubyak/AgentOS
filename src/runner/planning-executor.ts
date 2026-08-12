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
  buildSynthesisPrompt,
  assertWorkflowPromptSize,
  executionResultEnvelope,
  parsePlanningOutput,
  workflowPackRolePrompt,
  type PlanningMode,
  type PriorPlan,
} from "./planning.js";
import { executeGeneralStages } from "./stage-executor.js";
import type { AgentInvocationSpec, StartedAgentInvocation } from "./stage-executor.js";
import { workflowPackForDefinition, type WorkflowPack } from "../workflows/pack.js";

export interface PlanningStageHandlers {
  readonly runDirectory: string;
  readonly workflowContext?: string;
  prepare(): void | Promise<void>;
  preselectProfiles?(spec: {
    readonly role: "planner" | "synthesizer";
    readonly requiredCapabilities: readonly string[];
    readonly count: number;
    readonly diversityGroup?: "provider_family";
    readonly excludedProviderFamilies?: readonly string[];
  }): Promise<readonly ResolvedAgentProfile[]>;
  startInvocation?(spec: AgentInvocationSpec): Promise<StartedAgentInvocation>;
  plan(
    prompt: string,
    profile: ResolvedAgentProfile | undefined,
    invocation: AgentInvocationRecord | undefined,
  ): Promise<AgentResult>;
  synthesize?(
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
    readonly planning: {
      readonly count: number;
      readonly selectors: readonly { readonly capability: string }[];
      readonly diversityGroup?: "provider_family";
    };
    readonly roles: {
      readonly executor: { readonly selectors: readonly { readonly capability: string }[] };
      readonly synthesizer?: { readonly selectors: readonly { readonly capability: string }[] };
    };
    readonly fallback: { readonly insufficientPlanners: "single_planner" | "block" };
  };
}

const UNAVAILABLE_REJECTED_PLAN = "[Rejected plan content unavailable: physical artifact failed verification.]";

interface PlanArtifactMetadata {
  readonly bytes: number;
  readonly sha256: string;
  readonly round: number;
  readonly mode: PlanningMode | "deliberate";
  readonly selected_mode: string;
  readonly reduced_deliberation: boolean;
  readonly media_type: "text/markdown";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function planningMode(claim: ClaimedRun): PlanningMode | "deliberate" {
  const mode = claim.run.resolvedMode;
  if (
    mode === "plan"
    || mode === "plan_only"
    || mode === "agent_selected"
    || mode === "deliberate"
  ) return mode;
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
  const synthesizer = record(roles?.synthesizer);
  const fallback = record(policy?.fallback);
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
    || typeof planning?.count !== "number"
    || !Number.isSafeInteger(planning.count)
    || planning.count < 1
    || (planning.diversityGroup !== undefined && planning.diversityGroup !== "provider_family")
    || (fallback?.insufficientPlanners !== "single_planner" && fallback?.insufficientPlanners !== "block")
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
      planning: {
        count: planning.count,
        selectors: parseSelectors(planningSelectors),
        ...(planning.diversityGroup === undefined
          ? {}
          : { diversityGroup: planning.diversityGroup as "provider_family" }),
      },
      roles: {
        executor: { selectors: parseSelectors(executorSelectors) },
        ...(Array.isArray(synthesizer?.selectors)
          ? { synthesizer: { selectors: parseSelectors(synthesizer.selectors) } }
          : {}),
      },
      fallback: {
        insufficientPlanners: fallback.insufficientPlanners as "single_planner" | "block",
      },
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

function candidatePath(runDirectory: string, round: number, ordinal: number): string {
  const root = resolve(runDirectory);
  const plansDirectory = resolve(root, "plans");
  const roundDirectory = resolve(plansDirectory, `round-${round}`);
  const path = resolve(roundDirectory, `candidate-${ordinal}.md`);
  if (
    dirname(plansDirectory) !== root
    || dirname(roundDirectory) !== plansDirectory
    || dirname(path) !== roundDirectory
  ) {
    throw new Error("Invalid candidate artifact path");
  }
  return path;
}

function persistReadOnlyFile(path: string, content: Buffer): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    chmodSync(path, 0o400);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = readPhysicalPlanFile(path);
    if (!existing.equals(content)) throw new Error("Recovered plan artifact bytes do not match");
  }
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
  repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
  ensurePhysicalDirectory(resolve(runDirectory, "plans"));
  ensurePhysicalDirectory(dirname(path));
  persistReadOnlyFile(path, content);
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

function persistCandidate(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
  round: number,
  ordinal: number,
  invocation: AgentInvocationRecord,
  plan: string,
): ArtifactRecord {
  const safePlan = String(repository.sanitizeForPersistence(plan));
  const content = Buffer.from(safePlan, "utf8");
  const path = candidatePath(runDirectory, round, ordinal);
  repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
  ensurePhysicalDirectory(resolve(runDirectory, "plans"));
  ensurePhysicalDirectory(dirname(path));
  persistReadOnlyFile(path, content);
  const recovered = repository.listArtifacts(claim.workItem.id).filter((artifact) => {
    const metadata = record(artifact.metadata);
    return artifact.runId === claim.run.id
      && artifact.kind === "agent.plan_candidate"
      && (
        resolve(artifact.path) === path
        || (
          metadata?.round === round
          && metadata.planner_ordinal === ordinal
          && metadata.invocation_id === invocation.id
        )
      );
  });
  if (recovered.length > 1) throw new Error("Recovered candidate artifact checkpoint is ambiguous");
  if (recovered.length === 1) {
    const artifact = recovered[0]!;
    if (readVerifiedCandidate(
      artifact,
      claim,
      runDirectory,
      round,
      ordinal,
      invocation,
    ).plan !== safePlan) {
      throw new Error("Recovered candidate artifact content does not match invocation result");
    }
    repository.recordDeliberationCandidate(claim.run.id, claim.run.attemptToken, {
      workItemId: claim.workItem.id,
      round,
      plannerOrdinal: ordinal,
      invocationId: invocation.id,
      candidateArtifactId: artifact.id,
    });
    return artifact;
  }
  const metadata = expectedMetadata(claim, round, content);
  const artifact = repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
    kind: "agent.plan_candidate",
    path,
    metadata: {
      label: `Planner ${ordinal} — ${invocation.profileId} (${invocation.providerFamily})`,
      ...metadata,
      planner_ordinal: ordinal,
      invocation_id: invocation.id,
    },
  });
  repository.recordDeliberationCandidate(claim.run.id, claim.run.attemptToken, {
    workItemId: claim.workItem.id,
    round,
    plannerOrdinal: ordinal,
    invocationId: invocation.id,
    candidateArtifactId: artifact.id,
  });
  return artifact;
}

function persistSynthesisPlan(
  repository: AgentRepository,
  claim: ClaimedRun,
  runDirectory: string,
  round: number,
  invocation: AgentInvocationRecord,
  plan: string,
): ArtifactRecord {
  const safePlan = String(repository.sanitizeForPersistence(plan));
  const content = Buffer.from(safePlan, "utf8");
  const path = planPath(runDirectory, round);
  repository.assertRunAttemptActive(claim.run.id, claim.run.attemptToken);
  ensurePhysicalDirectory(resolve(runDirectory, "plans"));
  ensurePhysicalDirectory(dirname(path));
  persistReadOnlyFile(path, content);
  const recovered = repository.listArtifacts(claim.workItem.id).filter((artifact) => {
    const metadata = record(artifact.metadata);
    return artifact.runId === claim.run.id
      && artifact.kind === "agent.plan"
      && (
        resolve(artifact.path) === path
        || (
          metadata?.round === round
          && metadata.deliberation_role === "synthesizer"
          && metadata.invocation_id === invocation.id
        )
      );
  });
  if (recovered.length > 1) throw new Error("Recovered synthesis artifact checkpoint is ambiguous");
  if (recovered.length === 1) {
    const artifact = recovered[0]!;
    const metadata = record(artifact.metadata);
    if (
      metadata?.deliberation_role !== "synthesizer"
      || metadata.invocation_id !== invocation.id
    ) {
      throw new Error("Synthesis artifact metadata is invalid");
    }
    if (readVerifiedPlan(artifact, claim, runDirectory, round) !== safePlan) {
      throw new Error("Recovered synthesis artifact content does not match invocation result");
    }
    return artifact;
  }
  return repository.recordRunArtifact(claim.run.id, claim.run.attemptToken, {
    kind: "agent.plan",
    path,
    metadata: {
      label: `Plan ${round}`,
      ...expectedMetadata(claim, round, content),
      deliberation_role: "synthesizer",
      invocation_id: invocation.id,
    },
  });
}

function readVerifiedCandidate(
  artifact: ArtifactRecord,
  claim: ClaimedRun,
  runDirectory: string,
  round: number,
  ordinal: number,
  invocation: AgentInvocationRecord,
): { readonly label: string; readonly plan: string } {
  if (artifact.kind !== "agent.plan_candidate") throw new Error("Artifact is not a plan candidate");
  const path = candidatePath(runDirectory, round, ordinal);
  if (resolve(artifact.path) !== path) throw new Error("Candidate artifact path is invalid");
  const metadata = record(artifact.metadata);
  const expected = expectedMetadata(claim, round, Buffer.alloc(0));
  if (
    metadata === undefined
    || typeof metadata.bytes !== "number"
    || !Number.isSafeInteger(metadata.bytes)
    || metadata.bytes < 0
    || typeof metadata.sha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(metadata.sha256)
    || metadata.round !== round
    || metadata.mode !== expected.mode
    || metadata.selected_mode !== expected.selected_mode
    || (
      metadata.reduced_deliberation !== claim.run.reducedDeliberation
      && !(claim.run.reducedDeliberation && metadata.reduced_deliberation === false)
    )
    || metadata.media_type !== "text/markdown"
    || metadata.planner_ordinal !== ordinal
    || metadata.invocation_id !== invocation.id
  ) {
    throw new Error("Candidate artifact metadata is invalid");
  }
  const content = readVerifiedPlanFile(path, metadata.bytes, metadata.sha256);
  return {
    label: `Planner ${ordinal} — ${invocation.profileId} (${invocation.providerFamily})`,
    plan: content.toString("utf8"),
  };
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
  workflowContext?: string,
): string {
  const pack = activeWorkflowPack(claim);
  const prompt = buildInvocationContext({
    workItem: safeWorkItem(repository, claim.workItem),
    humanGates: continuation?.inputGateId === undefined
      ? []
      : repository.listHumanGates(claim.workItem.id)
          .filter(({ runId }) => runId === claim.run.id),
    currentObjective: continuation?.inputGateId === undefined
      ? "Complete the requested work."
      : "Continue the interrupted execution stage.",
    includeResultEnvelope: claim.workItem.workflow !== "research",
  });
  const sections = [prompt];
  if (workflowContext !== undefined) sections.push("## Workflow context", workflowContext);
  const directRolePrompt = workflowPackRolePrompt(pack, "direct");
  if (directRolePrompt !== undefined) sections.push("## Workflow role contract", directRolePrompt);
  if (pack !== undefined) {
    sections.push("## Required result envelope", executionResultEnvelope(claim.workItem.workflow, pack));
  }
  if (claim.workItem.workflow === "research") {
    sections.push("## Required result envelope", executionResultEnvelope("research"));
  }
  const fullPrompt = sections.join("\n");
  return assertWorkflowPromptSize(fullPrompt, "Execution");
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
    workflowContext: handlers.workflowContext,
    workflowPack: activeWorkflowPack(claim),
    continuationContext: continuation?.inputGateId === undefined
      ? undefined
      : directPrompt(repository, claim, continuation),
  });
  return prompt;
}

function activeWorkflowPack(claim: ClaimedRun): WorkflowPack | undefined {
  return claim.run.workflowId === claim.workItem.workflow
    ? workflowPackForDefinition(claim.run.workflowId, claim.run.workflowVersion)
    : undefined;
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
  if (claim.run.resolvedMode === "deliberate") return false;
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

function unsupportedSelectionResult(repository: AgentRepository, error: ProfileSelectionError): AgentResult {
  return {
    status: "unsupported",
    output: "",
    error: String(repository.sanitizeForPersistence(error.message)),
  };
}

function settleDeliberationStage(
  repository: AgentRepository,
  claim: ClaimedRun,
  stageKey: "plan" | "synthesis",
  result: AgentResult,
  inputError: string,
): AgentResult {
  const settled = result.status === "needs_input"
    ? failedResult(repository, inputError)
    : result;
  repository.transitionRunStage(
    claim.run.id,
    claim.run.attemptToken,
    stageKey,
    settled.status === "cancelled" ? "cancelled" : "failed",
    {
      errorSummary: settled.status === "failed" || settled.status === "unsupported"
        ? String(repository.sanitizeForPersistence(settled.error))
        : undefined,
    },
  );
  return settled;
}

function validatePreselection(
  selected: readonly ResolvedAgentProfile[],
  count: number,
  diverse: boolean,
  excludedProviderFamilies: ReadonlySet<string> = new Set(),
): readonly ResolvedAgentProfile[] {
  if (selected.length !== count) {
    throw new ProfileSelectionError(
      "insufficient_provider_diversity",
      `Expected ${count} preselected profiles; received ${selected.length}`,
    );
  }
  if (diverse && new Set(selected.map(({ profile }) => profile.providerFamily)).size !== count) {
    throw new ProfileSelectionError(
      "insufficient_provider_diversity",
      `Expected ${count} distinct provider families`,
    );
  }
  if (selected.some(({ profile }) => excludedProviderFamilies.has(profile.providerFamily))) {
    throw new ProfileSelectionError(
      "insufficient_provider_diversity",
      "Preselected profile duplicates a recovered provider family",
    );
  }
  return selected;
}

function validateRecoveredPlannerInvocation(invocation: AgentInvocationRecord): void {
  if (
    invocation.stageKey !== "plan"
    || invocation.role !== "planner"
    || invocation.status !== "finished"
    || invocation.result === undefined
  ) {
    throw new Error("Recovered planner invocation checkpoint is invalid");
  }
}

async function executeDeliberatePlanning(
  repository: AgentRepository,
  originalClaim: ClaimedRun,
  handlers: PlanningStageHandlers,
): Promise<PlanningStageOutcome> {
  let claim = originalClaim;
  let policy = frozenPolicy(claim);
  const stages = repository.listRunStages(claim.run.id);
  const planStage = stages.find(({ stageKey }) => stageKey === "plan");
  const synthesisStage = stages.find(({ stageKey }) => stageKey === "synthesis");
  const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
  if (!planStage || !synthesisStage || !planReview) {
    throw new Error("Deliberate run has no deliberation stages");
  }
  if (
    planStage.status === "passed"
    && synthesisStage.status === "passed"
    && planReview.status === "waiting_for_human"
  ) {
    return { kind: "waiting_for_plan_review" };
  }
  if (
    (
      planStage.status !== "pending"
      && planStage.status !== "retrying"
      && planStage.status !== "running"
      && !(
        planStage.status === "passed"
        && (
          synthesisStage.status === "pending"
          || synthesisStage.status === "running"
          || synthesisStage.status === "retrying"
        )
      )
    )
    || (
      synthesisStage.status !== "pending"
      && synthesisStage.status !== "running"
      && synthesisStage.status !== "retrying"
    )
    || planReview.status !== "pending"
  ) {
    throw new Error("Deliberate planning stages are out of order");
  }
  if (!handlers.preselectProfiles) {
    throw new Error("Deliberate planning handlers are not installed");
  }

  const plannerCapabilities = policy.policy.planning.selectors.map(({ capability }) => capability);
  const synthesizerSelectors = policy.policy.roles.synthesizer?.selectors;
  if (!synthesizerSelectors) throw new Error("Deliberate policy has no synthesizer role");
  const synthesizerCapabilities = synthesizerSelectors.map(({ capability }) => capability);
  const history = planHistory(repository, claim, handlers.runDirectory);
  const round = history.length + 1;
  const allCandidates = repository.listDeliberationCandidates(claim.workItem.id, claim.run.id);
  const currentCandidates = allCandidates.filter((candidate) => candidate.round === round);
  const invocations = repository.listAgentInvocations(claim.workItem.id, claim.run.id);
  const invocationById = new Map(invocations.map((invocation) => [invocation.id, invocation]));
  const existingSynthesis = repository.getDeliberationSynthesis(
    claim.workItem.id,
    claim.run.id,
    round,
  );
  const synthesisIds = new Set(Array.from({ length: round - 1 }, (_, offset) => (
    repository.getDeliberationSynthesis(claim.workItem.id, claim.run.id, offset + 1)?.invocationId
  )).filter((id): id is string => id !== undefined));
  let synthesisInvocation = invocations.find((invocation) => (
    invocation.stageKey === "synthesis"
    && invocation.role === "synthesizer"
    && invocation.status === "finished"
    && !synthesisIds.has(invocation.id)
  ));
  const usedInvocationIds = new Set(allCandidates.map(({ invocationId }) => invocationId));
  const checkpointInvocations = new Map<number, AgentInvocationRecord>();
  for (const candidate of currentCandidates) {
    const invocation = invocationById.get(candidate.invocationId);
    if (!invocation) throw new Error("Deliberation candidate checkpoint is incomplete");
    validateRecoveredPlannerInvocation(invocation);
    checkpointInvocations.set(candidate.plannerOrdinal, invocation);
  }
  const unmaterialized = invocations.filter((invocation) => (
    invocation.stageKey === "plan"
    && invocation.role === "planner"
    && invocation.status === "finished"
    && !usedInvocationIds.has(invocation.id)
  ));
  let targetPlannerCount = claim.run.reducedDeliberation ? 1 : policy.policy.planning.count;
  for (const invocation of unmaterialized) {
    validateRecoveredPlannerInvocation(invocation);
    const ordinal = Array.from({ length: targetPlannerCount }, (_, index) => index + 1)
      .find((candidateOrdinal) => !checkpointInvocations.has(candidateOrdinal));
    if (ordinal === undefined) throw new Error("Recovered planner invocation checkpoint is ambiguous");
    checkpointInvocations.set(ordinal, invocation);
  }
  if (Array.from(checkpointInvocations.keys()).some((ordinal) => ordinal > targetPlannerCount)) {
    throw new Error("Recovered planner ordinal exceeds the persisted deliberation topology");
  }
  const recoveredFamilies = new Set<string>();
  for (const invocation of checkpointInvocations.values()) {
    if (recoveredFamilies.has(invocation.providerFamily)) {
      throw new Error("Recovered planner checkpoints duplicate a provider family");
    }
    recoveredFamilies.add(invocation.providerFamily);
  }
  let missingOrdinals = Array.from({ length: targetPlannerCount }, (_, index) => index + 1)
    .filter((ordinal) => !checkpointInvocations.has(ordinal));
  let plannerProfiles: readonly ResolvedAgentProfile[] = [];
  let synthesizerProfiles: readonly ResolvedAgentProfile[] = [];
  try {
    try {
      if (missingOrdinals.length > 0) {
        plannerProfiles = validatePreselection(
          await handlers.preselectProfiles({
            role: "planner",
            requiredCapabilities: plannerCapabilities,
            count: missingOrdinals.length,
            diversityGroup: policy.policy.planning.diversityGroup,
            excludedProviderFamilies: [...recoveredFamilies],
          }),
          missingOrdinals.length,
          policy.policy.planning.diversityGroup === "provider_family",
          recoveredFamilies,
        );
      }
    } catch (error) {
      if (
        !(error instanceof ProfileSelectionError)
        || error.code !== "insufficient_provider_diversity"
        || policy.policy.fallback.insufficientPlanners !== "single_planner"
      ) throw error;
      targetPlannerCount = 1;
      if (Array.from(checkpointInvocations.keys()).some((ordinal) => ordinal > 1)) {
        throw new Error("Cannot reduce a deliberation round with multiple recovered planners");
      }
      missingOrdinals = checkpointInvocations.has(1) ? [] : [1];
      if (missingOrdinals.length > 0) {
        plannerProfiles = validatePreselection(
          await handlers.preselectProfiles({
            role: "planner",
            requiredCapabilities: plannerCapabilities,
            count: 1,
            excludedProviderFamilies: [...recoveredFamilies],
          }),
          1,
          false,
          recoveredFamilies,
        );
      } else {
        plannerProfiles = [];
      }
    }
    if (!existingSynthesis && !synthesisInvocation) {
      synthesizerProfiles = validatePreselection(
        await handlers.preselectProfiles({
          role: "synthesizer",
          requiredCapabilities: synthesizerCapabilities,
          count: 1,
        }),
        1,
        false,
      );
    }
    if (targetPlannerCount < policy.policy.planning.count && !claim.run.reducedDeliberation) {
      const run = repository.recordReducedDeliberation(claim.run.id, claim.run.attemptToken);
      claim = { ...claim, run };
      policy = frozenPolicy(claim);
    }
  } catch (error) {
    if (!(error instanceof ProfileSelectionError)) throw error;
    const activeStage = planStage.status === "passed" ? "synthesis" : "plan";
    const currentStage = activeStage === "plan" ? planStage : synthesisStage;
    if (currentStage.status === "pending" || currentStage.status === "retrying") {
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, activeStage, "running");
    }
    const result = unsupportedSelectionResult(repository, error);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, activeStage, "failed", {
      errorSummary: result.status === "unsupported" ? result.error : undefined,
    });
    return { kind: "result", result };
  }
  if (!handlers.synthesize || !handlers.startInvocation) {
    throw new Error("Deliberate planning handlers are not installed");
  }

  if (planStage.status === "pending" || planStage.status === "retrying") {
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "running");
  }
  const candidateInputs: Array<{ label: string; plan: string; artifactId: string }> = [];
  const selectedByOrdinal = new Map(missingOrdinals.map((ordinal, index) => (
    [ordinal, plannerProfiles[index]!] as const
  )));

  for (let ordinal = 1; ordinal <= targetPlannerCount; ordinal += 1) {
    const existing = currentCandidates.find((candidate) => candidate.plannerOrdinal === ordinal);
    if (existing) {
      const invocation = invocationById.get(existing.invocationId);
      const artifact = repository.getArtifact(existing.candidateArtifactId);
      if (!invocation || !artifact) throw new Error("Deliberation candidate checkpoint is incomplete");
      candidateInputs.push({
        ...readVerifiedCandidate(artifact, claim, handlers.runDirectory, round, ordinal, invocation),
        artifactId: artifact.id,
      });
      continue;
    }

    let invocation = checkpointInvocations.get(ordinal);
    let result: AgentResult;
    if (invocation) {
      if (invocation.result === undefined) throw new Error("Recovered planner invocation has no result");
      result = invocation.result;
    } else {
      const selected = selectedByOrdinal.get(ordinal);
      if (!selected) throw new Error("Missing planner ordinal has no preselected profile");
      const started = await handlers.startInvocation({
        stageKey: "plan",
        role: "planner",
        requiredCapabilities: plannerCapabilities,
        resolvedProfile: selected,
      });
      invocation = started.invocation;
      result = await handlers.plan(
        buildPlanningPrompt({
          workItem: safeWorkItem(repository, claim.workItem),
          mode: "plan",
          role: role(policy.policy.planning.selectors),
          priorPlans: history,
          workflowContext: handlers.workflowContext,
          workflowPack: activeWorkflowPack(claim),
        }),
        started.profile,
        invocation,
      );
    }
    if (result.status !== "completed") {
      return {
        kind: "result",
        result: settleDeliberationStage(
          repository,
          claim,
          "plan",
          result,
          "Planner input requests are not supported at the plan gate",
        ),
      };
    }
    if (invocation === undefined) throw new Error("Completed planner invocation is missing");
    let decision;
    try {
      decision = parsePlanningOutput(result.output, "plan");
    } catch (error) {
      const failed = failedResult(repository, error);
      repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "failed", {
        errorSummary: failed.status === "failed" ? failed.error : undefined,
      });
      return { kind: "result", result: failed };
    }
    if (decision.decision !== "plan") throw new Error("Deliberate planner did not produce a plan");
    const artifact = persistCandidate(
      repository,
      claim,
      handlers.runDirectory,
      round,
      ordinal,
      invocation,
      decision.plan,
    );
    usedInvocationIds.add(invocation.id);
    candidateInputs.push({
      ...readVerifiedCandidate(artifact, claim, handlers.runDirectory, round, ordinal, invocation),
      artifactId: artifact.id,
    });
  }

  if (planStage.status !== "passed") {
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "plan", "passed");
  }
  if (synthesisStage.status !== "running") {
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "synthesis", "running");
  }
  if (existingSynthesis) {
    const invocation = invocationById.get(existingSynthesis.invocationId);
    const artifact = repository.getArtifact(existingSynthesis.synthesizedArtifactId);
    if (
      !invocation
      || invocation.stageKey !== "synthesis"
      || invocation.role !== "synthesizer"
      || invocation.status !== "finished"
      || invocation.result?.status !== "completed"
      || !artifact
    ) {
      throw new Error("Deliberation synthesis checkpoint is incomplete");
    }
    readVerifiedPlan(artifact, claim, handlers.runDirectory, round);
    const metadata = parsePlanMetadata(artifact, claim, round);
    repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
      artifactId: artifact.id,
      artifactHash: metadata.sha256,
    });
    return { kind: "waiting_for_plan_review" };
  }

  let synthesisResult: AgentResult;
  if (synthesisInvocation) {
    if (
      synthesisInvocation.stageKey !== "synthesis"
      || synthesisInvocation.role !== "synthesizer"
      || synthesisInvocation.status !== "finished"
      || synthesisInvocation.result === undefined
    ) {
      throw new Error("Recovered synthesis invocation checkpoint is invalid");
    }
    synthesisResult = synthesisInvocation.result;
  } else {
    const synthesizerProfile = synthesizerProfiles[0];
    if (!synthesizerProfile) throw new Error("Missing synthesizer profile selection");
    const started = await handlers.startInvocation({
      stageKey: "synthesis",
      role: "synthesizer",
      requiredCapabilities: synthesizerCapabilities,
      resolvedProfile: synthesizerProfile,
    });
    synthesisInvocation = started.invocation;
    synthesisResult = await handlers.synthesize(
      buildSynthesisPrompt({
        workItem: safeWorkItem(repository, claim.workItem),
        role: role(synthesizerSelectors),
        candidates: candidateInputs,
        workflowContext: handlers.workflowContext,
      }),
      started.profile,
      synthesisInvocation,
    );
  }
  if (synthesisResult.status !== "completed") {
    return {
      kind: "result",
      result: settleDeliberationStage(
        repository,
        claim,
        "synthesis",
        synthesisResult,
        "Synthesizer input requests are not supported at the plan gate",
      ),
    };
  }
  if (synthesisInvocation === undefined) throw new Error("Completed synthesis invocation is missing");
  let synthesisDecision;
  try {
    synthesisDecision = parsePlanningOutput(synthesisResult.output, "plan");
  } catch (error) {
    const failed = failedResult(repository, error);
    repository.transitionRunStage(claim.run.id, claim.run.attemptToken, "synthesis", "failed", {
      errorSummary: failed.status === "failed" ? failed.error : undefined,
    });
    return { kind: "result", result: failed };
  }
  if (synthesisDecision.decision !== "plan") throw new Error("Synthesizer did not produce a plan");
  const artifact = persistSynthesisPlan(
    repository,
    claim,
    handlers.runDirectory,
    round,
    synthesisInvocation,
    synthesisDecision.plan,
  );
  repository.recordDeliberationSynthesis(claim.run.id, claim.run.attemptToken, {
    workItemId: claim.workItem.id,
    round,
    invocationId: synthesisInvocation.id,
    synthesizedArtifactId: artifact.id,
    candidateIds: candidateInputs.map(({ artifactId }) => artifactId),
  });
  const metadata = parsePlanMetadata(artifact, claim, round);
  repository.pauseRunForPlanReview(claim.run.id, claim.run.attemptToken, {
    artifactId: artifact.id,
    artifactHash: metadata.sha256,
  });
  return { kind: "waiting_for_plan_review" };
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
        directPrompt(repository, claim, continuation, handlers.workflowContext),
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
  const synthesis = stages.find(({ stageKey }) => stageKey === "synthesis");
  const planReview = stages.find(({ stageKey }) => stageKey === "plan_review");
  if (!plan || !planReview) throw new Error("Planning run has no planning stages");

  if (
    plan.status === "passed"
    && (mode !== "deliberate" || synthesis?.status === "passed")
    && planReview.status === "waiting_for_human"
  ) {
    return { kind: "waiting_for_plan_review" };
  }
  if (
    plan.status === "passed"
    && (mode !== "deliberate" || synthesis?.status === "passed")
    && (planReview.status === "passed" || planReview.status === "skipped")
  ) {
    if (mode === "plan_only") throw new Error("Plan-only run cannot execute");
    const result = await executeGeneralStages(repository, claim, {
      prepare: handlers.prepare,
      startInvocation: handlers.startInvocation,
      execute: (profile, invocation) => handlers.execute(
        planReview.status === "skipped"
          ? directPrompt(repository, claim, continuation, handlers.workflowContext)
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
  if (mode === "deliberate") {
    if (continuation?.inputGateId !== undefined) {
      throw new Error("Planning workflow stages are out of order");
    }
    return executeDeliberatePlanning(repository, claim, handlers);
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
  const invocationMode: PlanningMode = mode === "agent_selected" && history.length > 0 ? "plan" : mode;
  const policy = frozenPolicy(claim);
  let plannerResult: AgentResult;
  try {
    const prompt = buildPlanningPrompt({
      workItem: safeWorkItem(repository, claim.workItem),
      mode: invocationMode,
      role: role(policy.policy.planning.selectors),
      priorPlans: history,
      workflowContext: handlers.workflowContext,
      workflowPack: activeWorkflowPack(claim),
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
        directPrompt(repository, claim, continuation, handlers.workflowContext),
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
