import type { AgentRepository, ClaimedRun, RunStageRecord } from "../db/repository.js";
import type { WorkflowDefinition } from "../workflows/definition.js";
import type { AgentResult } from "./adapter.js";

export interface GeneralStageHandlers {
  prepare(): void | Promise<void>;
  execute(): Promise<AgentResult>;
}

function validateGeneralStages(
  definition: WorkflowDefinition,
  stages: readonly RunStageRecord[],
): void {
  if (definition.id !== "general") {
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

  const [prepare, execute, review] = stages;
  const prepareCanRun = prepare?.status === "pending" || prepare?.status === "retrying";
  const executeCanRun = execute?.status === "pending" || execute?.status === "retrying";
  const validOrdering = review?.status === "pending"
    && (
      (prepareCanRun && execute?.status === "pending")
      || (prepare?.status === "passed" && executeCanRun)
      || (prepare?.status === "passed" && execute?.status === "waiting_for_human")
    );
  if (!validOrdering) throw new Error("General workflow stages are out of order");
}

export async function executeGeneralStages(
  repository: AgentRepository,
  claim: ClaimedRun,
  handlers: GeneralStageHandlers,
  continuationGateId?: string,
): Promise<AgentResult> {
  const definition = repository.getRunWorkflowDefinition(claim.run.id);
  const stages = repository.listRunStages(claim.run.id);
  validateGeneralStages(definition, stages);

  const prepare = stages[0]!;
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

  const execute = stages[1]!;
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
  return handlers.execute();
}
