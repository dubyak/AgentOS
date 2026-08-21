import { describe, expect, it } from "vitest";

import {
  ARTICLE_WORKFLOW_V1,
  CODING_WORKFLOW_V1,
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  CODING_WORKFLOW_V4,
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  GENERAL_WORKFLOW_V3,
  RESEARCH_WORKFLOW_V1,
  SLACK_TASK_WORKFLOW_V1,
} from "../src/workflows/definition.js";
import {
  defaultWorkflowDefinition,
  workflowDefinition,
  workflowDefinitionForMode,
} from "../src/workflows/registry.js";

describe("workflow registry", () => {
  it("keeps the current general default while registering the policy workflows", () => {
    expect(defaultWorkflowDefinition("general")).toBe(GENERAL_WORKFLOW_V1_1);
    expect(defaultWorkflowDefinition("coding")).toBe(CODING_WORKFLOW_V4);
    expect(defaultWorkflowDefinition("research")).toBe(RESEARCH_WORKFLOW_V1);
    expect(defaultWorkflowDefinition("slack_task")).toBe(SLACK_TASK_WORKFLOW_V1);
    expect(defaultWorkflowDefinition("article")).toBe(ARTICLE_WORKFLOW_V1);
  });

  it("returns exact built-in general definitions by version", () => {
    expect(workflowDefinition("general", "1.0.0")).toBe(GENERAL_WORKFLOW_V1);
    expect(workflowDefinition("general", "1.1.0")).toBe(GENERAL_WORKFLOW_V1_1);
    expect(workflowDefinition("general", "2.0.0")).toBe(GENERAL_WORKFLOW_V2);
    expect(workflowDefinition("general", "3.0.0")).toBe(GENERAL_WORKFLOW_V3);
    expect(workflowDefinition("coding", "1.0.0")).toBe(CODING_WORKFLOW_V1);
    expect(workflowDefinition("coding", "2.0.0")).toBe(CODING_WORKFLOW_V2);
    expect(workflowDefinition("coding", "3.0.0")).toBe(CODING_WORKFLOW_V3);
    expect(workflowDefinition("coding", "4.0.0")).toBe(CODING_WORKFLOW_V4);
    expect(workflowDefinition("research", "1.0.0")).toBe(RESEARCH_WORKFLOW_V1);
    expect(workflowDefinition("slack_task", "1.0.0")).toBe(SLACK_TASK_WORKFLOW_V1);
    expect(workflowDefinition("article", "1.0.0")).toBe(ARTICLE_WORKFLOW_V1);
  });

  it("selects the supported fallback and strict deliberate definitions through ordinary intake modes", () => {
    expect(workflowDefinitionForMode("general", "deliberate")).toBe(GENERAL_WORKFLOW_V3);
    expect(workflowDefinitionForMode("coding", "deliberate")).toBe(CODING_WORKFLOW_V4);
    expect(workflowDefinitionForMode("coding", "plan")).toBe(CODING_WORKFLOW_V4);
    expect(workflowDefinitionForMode("coding", "direct")).toBe(CODING_WORKFLOW_V4);
    expect(workflowDefinitionForMode("research", "workflow_default")).toBe(RESEARCH_WORKFLOW_V1);
    expect(workflowDefinitionForMode("research", "deliberate")).toBe(RESEARCH_WORKFLOW_V1);
    expect(workflowDefinitionForMode("research", "direct")).toBe(RESEARCH_WORKFLOW_V1);
    expect(workflowDefinitionForMode("slack_task", "workflow_default")).toBe(SLACK_TASK_WORKFLOW_V1);
    expect(workflowDefinitionForMode("slack_task", "direct")).toBe(SLACK_TASK_WORKFLOW_V1);
  });

  it.each(["plan", "plan_only", "agent_selected"] as const)(
    "selects a versioned single-planner Research topology for %s mode",
    (mode) => {
      const definition = workflowDefinitionForMode("research", mode);

      expect(definition).toMatchObject({ id: "research", version: "1.1.0" });
      expect(definition?.stages.map(({ key }) => key)).toEqual([
        "prepare",
        "plan",
        "plan_review",
        "execute",
        "review",
      ]);
      expect(workflowDefinition("research", "1.1.0")).toBe(definition);
    },
  );

  it("does not resolve unsupported workflow IDs or versions", () => {
    expect(workflowDefinition("general", "9.9.9")).toBeUndefined();
    expect(workflowDefinition("unknown", "1.0.0")).toBeUndefined();
  });
});
