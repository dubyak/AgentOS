import type {
  AgentInvocationRecord,
  AgentRepository,
  ClaimedRun,
  RunStageRecord,
} from "../db/repository.js";
import type { WorkflowDefinition } from "../workflows/definition.js";
import type { AgentResult } from "./adapter.js";
import type { ResolvedAgentProfile } from "./profile-registry.js";

export interface AgentInvocationSpec {
  readonly stageKey: string;
  readonly role: string;
  readonly requiredCapabilities: readonly string[];
  readonly resolvedProfile?: ResolvedAgentProfile;
}

export interface StartedAgentInvocation {
  readonly profile: ResolvedAgentProfile;
  readonly invocation: AgentInvocationRecord;
}

export interface GeneralStageHandlers {
  prepare(): void | Promise<void>;
  startInvocation?(spec: AgentInvocationSpec): Promise<StartedAgentInvocation>;
  execute(
    profile: ResolvedAgentProfile | undefined,
    invocation: AgentInvocationRecord | undefined,
  ): Promise<AgentResult>;
}

function validateGeneralStages(
  claim: ClaimedRun,
  definition: WorkflowDefinition,
  stages: readonly RunStageRecord[],
): { prepare: RunStageRecord; execute: RunStageRecord; review: RunStageRecord } {
  if (definition.id !== "general" && definition.id !== "coding" && definition.id !== "research") {
    throw new Error(`Unsupported staged workflow: ${definition.id}@${definition.version}`);
  }
  const exactStages = stages.length === definition.stages.length
    && stages.every((stage, position) => {
      const expected = definition.stages[position];
      return expected !== undefined
        && stage.stageKey === expected.key
        && stage.kind === expected.kind
        && stage.position === position;
    });
  if (!exactStages) {
    throw new Error(
      `Persisted stages do not match workflow definition: ${definition.id}@${definition.version}`,
    );
  }

  const prepare = stages.find((stage) => stage.stageKey === "prepare");
  const execute = stages.find((stage) => stage.stageKey === "execute");
  const review = stages.find((stage) => stage.stageKey === "review");
  const plan = stages.find((stage) => stage.stageKey === "plan");
  const synthesis = stages.find((stage) => stage.stageKey === "synthesis");
  const planReview = stages.find((stage) => stage.stageKey === "plan_review");
  const planningStagesValid = plan === undefined && synthesis === undefined && planReview === undefined
    || plan?.status === "skipped"
      && (synthesis === undefined || synthesis.status === "skipped")
      && planReview?.status === "skipped"
    || plan?.status === "passed" && synthesis === undefined && planReview?.status === "passed"
    || plan?.status === "passed" && synthesis?.status === "passed" && planReview?.status === "passed"
    || claim.run.resolvedMode === "agent_selected"
      && plan?.status === "passed"
      && synthesis === undefined
      && planReview?.status === "skipped";
  const prepareCanRun = prepare?.status === "pending" || prepare?.status === "retrying";
  const executeCanRun = execute?.status === "pending" || execute?.status === "retrying";
  const reviewCanWait = review?.status === "pending"
    || claim.run.yolo && review?.status === "skipped";
  const validOrdering = prepare !== undefined
    && execute !== undefined
    && review !== undefined
    && planningStagesValid
    && reviewCanWait
    && (
      (prepareCanRun && execute.status === "pending")
      || (prepare?.status === "passed" && executeCanRun)
      || (prepare?.status === "passed" && execute?.status === "waiting_for_human")
    );
  if (!validOrdering) throw new Error("General workflow stages are out of order");
  return { prepare, execute, review };
}

export async function executeGeneralStages(
  repository: AgentRepository,
  claim: ClaimedRun,
  handlers: GeneralStageHandlers,
  continuationGateId?: string,
  invocationSpec?: Omit<AgentInvocationSpec, "stageKey">,
): Promise<AgentResult> {
  const definition = repository.getRunWorkflowDefinition(claim.run.id);
  const stages = repository.listRunStages(claim.run.id);
  const { prepare, execute } = validateGeneralStages(claim, definition, stages);

  if (prepare.status !== "passed") {
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      prepare.stageKey,
      "running",
    );
    try {
      await handlers.prepare();
    } catch (error) {
      const errorSummary = String(repository.sanitizeForPersistence(
        error instanceof Error ? error.message : String(error),
      ));
      repository.transitionRunStage(
        claim.run.id,
        claim.run.attemptToken,
        prepare.stageKey,
        "failed",
        { errorSummary },
      );
      return { status: "failed", output: "", error: errorSummary, transient: false };
    }
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      prepare.stageKey,
      "passed",
    );
  }

  if (execute.status === "waiting_for_human") {
    if (continuationGateId === undefined) throw new Error("Continuation gate is required");
    repository.continueRunStageAfterInput(
      claim.run.id,
      claim.run.attemptToken,
      execute.stageKey,
      continuationGateId,
    );
  } else {
    if (continuationGateId !== undefined) {
      throw new Error("Continuation gate requires a waiting execute stage");
    }
    repository.transitionRunStage(
      claim.run.id,
      claim.run.attemptToken,
      execute.stageKey,
      "running",
    );
  }
  const started = await handlers.startInvocation?.({
    stageKey: execute.stageKey,
    role: invocationSpec?.role ?? "executor",
    requiredCapabilities: invocationSpec?.requiredCapabilities
      ?? definition.policy?.roles.executor.selectors.map(({ capability }) => capability)
      ?? ["execution"],
    resolvedProfile: invocationSpec?.resolvedProfile,
  });
  return handlers.execute(started?.profile, started?.invocation);
}
