import { describe, expect, it } from "vitest";

import {
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V3,
  CODING_WORKFLOW_V4,
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
  GENERAL_WORKFLOW_V2,
  GENERAL_WORKFLOW_V3,
  PRESENTATION_WORKFLOW_V1,
  RESEARCH_WORKFLOW_V1,
  SLACK_TASK_WORKFLOW_V1,
  STRATEGY_WORKFLOW_V1,
  parseWorkflowDefinition,
} from "../src/workflows/definition.js";

const validDefinition = {
  id: "general",
  version: "1.0.0",
  stages: [
    { key: "prepare", kind: "deterministic", maxAttempts: 1 },
    { key: "execute", kind: "agent", maxAttempts: 1 },
    { key: "review", kind: "human_gate", maxAttempts: 1 },
  ],
  completionGate: "review",
};

describe("workflow definitions", () => {
  it("defines the immutable general 1.0.0 workflow with its exact ordered stages", () => {
    expect(GENERAL_WORKFLOW_V1).toEqual(validDefinition);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V1)).toBe(true);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V1.stages)).toBe(true);
    expect(GENERAL_WORKFLOW_V1.stages.every(Object.isFrozen)).toBe(true);
  });

  it("defines the immutable general 1.1.0 workflow with its exact ordered stages", () => {
    expect(GENERAL_WORKFLOW_V1_1).toEqual({
      id: "general",
      version: "1.1.0",
      stages: [
        { key: "prepare", kind: "deterministic", maxAttempts: 2 },
        { key: "execute", kind: "agent", maxAttempts: 2 },
        { key: "review", kind: "human_gate", maxAttempts: 1 },
      ],
      completionGate: "review",
    });
    expect(Object.isFrozen(GENERAL_WORKFLOW_V1_1)).toBe(true);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V1_1.stages)).toBe(true);
  });

  it("rejects unknown definition and stage keys", () => {
    expect(() => parseWorkflowDefinition({ ...validDefinition, routing: "fake" })).toThrow();
    expect(() => parseWorkflowDefinition({
      ...validDefinition,
      stages: [{ ...validDefinition.stages[0], vendor: "fake" }, ...validDefinition.stages.slice(1)],
    })).toThrow();
  });

  it("rejects invalid semantic versions", () => {
    for (const version of ["1", "1.0", "v1.0.0", "01.0.0", "1.0.0.0", "1.0.0-01"]) {
      expect(() => parseWorkflowDefinition({ ...validDefinition, version })).toThrow();
    }
  });

  it("rejects duplicate stage keys and unknown or missing completion gates", () => {
    expect(() => parseWorkflowDefinition({
      ...validDefinition,
      stages: [validDefinition.stages[0], validDefinition.stages[0]],
    })).toThrow();
    expect(() => parseWorkflowDefinition({ ...validDefinition, completionGate: "publish" })).toThrow();
    const { completionGate: _completionGate, ...missingGate } = validDefinition;
    expect(() => parseWorkflowDefinition(missingGate)).toThrow();
  });

  it("requires each stage to have a nonzero bounded attempt count", () => {
    for (const maxAttempts of [0, -1, 101, 1.5]) {
      expect(() => parseWorkflowDefinition({
        ...validDefinition,
        stages: [{ ...validDefinition.stages[0], maxAttempts }, ...validDefinition.stages.slice(1)],
      })).toThrow();
    }
  });

  it("defines an immutable general 2.0.0 policy workflow", () => {
    expect(GENERAL_WORKFLOW_V2).toMatchObject({
      id: "general",
      version: "2.0.0",
      stages: [
        { key: "prepare" },
        { key: "plan" },
        { key: "plan_review" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: { defaultMode: "agent_selected" },
    });
    expect(Object.isFrozen(GENERAL_WORKFLOW_V2)).toBe(true);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V2.policy)).toBe(true);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V2.policy!.planning.selectors)).toBe(true);
    expect(Object.isFrozen(GENERAL_WORKFLOW_V2.policy!.planning.selectors[0])).toBe(true);
  });

  it("defines immutable deliberate workflows with diverse planning and synthesis", () => {
    for (const definition of [GENERAL_WORKFLOW_V3, CODING_WORKFLOW_V2]) {
      expect(definition.stages.map(({ key }) => key)).toEqual([
        "prepare",
        "plan",
        "synthesis",
        "plan_review",
        "execute",
        "review",
      ]);
      expect(definition.policy).toMatchObject({
        planning: { count: 2, diversityGroup: "provider_family" },
        roles: { synthesizer: { selectors: [{ capability: "synthesis" }] } },
      });
      expect(Object.isFrozen(definition)).toBe(true);
      expect(Object.isFrozen(definition.policy)).toBe(true);
    }
    expect(GENERAL_WORKFLOW_V3.policy?.fallback.insufficientPlanners).toBe("single_planner");
    expect(CODING_WORKFLOW_V2.policy?.fallback.insufficientPlanners).toBe("block");
  });

  it("defines the immutable Coding 4.0.0 pack workflow with the required coding executor", () => {
    expect(CODING_WORKFLOW_V4).toMatchObject({
      id: "coding",
      version: "4.0.0",
      stages: [
        { key: "prepare" },
        { key: "plan" },
        { key: "synthesis" },
        { key: "plan_review" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: {
        defaultMode: "plan",
        planning: { count: 2, diversityGroup: "provider_family" },
        roles: {
          executor: { selectors: [{ capability: "coding" }] },
          synthesizer: { selectors: [{ capability: "synthesis" }] },
        },
        gates: { plan: "required", output: "required" },
      },
    });
    expect(Object.isFrozen(CODING_WORKFLOW_V4)).toBe(true);
  });

  it("defines the immutable direct Slack drafting workflow without planning stages", () => {
    expect(SLACK_TASK_WORKFLOW_V1).toMatchObject({
      id: "slack_task",
      version: "1.0.0",
      stages: [
        { key: "prepare" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: {
        defaultMode: "direct",
        roles: { executor: { selectors: [{ capability: "slack_draft" }] } },
        gates: { plan: "not_required", output: "required", protectedActions: "required" },
      },
    });
    expect(Object.isFrozen(SLACK_TASK_WORKFLOW_V1)).toBe(true);
  });

  it("defines an immutable deliberate Research workflow with both public-web executor capabilities", () => {
    expect(RESEARCH_WORKFLOW_V1).toMatchObject({
      id: "research",
      version: "1.0.0",
      stages: [
        { key: "prepare" },
        { key: "plan" },
        { key: "synthesis" },
        { key: "plan_review" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: {
        defaultMode: "deliberate",
        planning: {
          count: 2,
          diversityGroup: "provider_family",
          selectors: [{ capability: "planning" }],
        },
        roles: {
          synthesizer: { selectors: [{ capability: "synthesis" }] },
          executor: { selectors: [{ capability: "research" }, { capability: "public_web_read" }] },
        },
        gates: { plan: "required", output: "required" },
        fallback: { insufficientPlanners: "single_planner" },
      },
    });
    expect(Object.isFrozen(RESEARCH_WORKFLOW_V1)).toBe(true);
    expect(Object.isFrozen(RESEARCH_WORKFLOW_V1.policy)).toBe(true);
  });

  it("defines the immutable deliberate Presentation workflow", () => {
    expect(PRESENTATION_WORKFLOW_V1).toMatchObject({
      id: "presentation",
      version: "1.0.0",
      stages: [
        { key: "prepare" },
        { key: "plan" },
        { key: "synthesis" },
        { key: "plan_review" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: {
        defaultMode: "deliberate",
        planning: { count: 2, diversityGroup: "provider_family" },
        roles: {
          executor: { selectors: [{ capability: "presentation" }] },
          synthesizer: { selectors: [{ capability: "synthesis" }] },
        },
        gates: { plan: "required", output: "required", protectedActions: "required" },
        fallback: { insufficientPlanners: "single_planner" },
      },
    });
    expect(Object.isFrozen(PRESENTATION_WORKFLOW_V1)).toBe(true);
  });

  it("defines the immutable deliberate Strategy workflow", () => {
    expect(STRATEGY_WORKFLOW_V1).toMatchObject({
      id: "strategy",
      version: "1.0.0",
      stages: [
        { key: "prepare" },
        { key: "plan" },
        { key: "synthesis" },
        { key: "plan_review" },
        { key: "execute" },
        { key: "review" },
      ],
      policy: {
        defaultMode: "deliberate",
        planning: { count: 2, diversityGroup: "provider_family" },
        roles: {
          executor: { selectors: [{ capability: "strategy" }] },
          synthesizer: { selectors: [{ capability: "synthesis" }] },
        },
        gates: { plan: "required", output: "required", protectedActions: "required" },
        fallback: { insufficientPlanners: "single_planner" },
      },
    });
    expect(Object.isFrozen(STRATEGY_WORKFLOW_V1)).toBe(true);
  });

  it("rejects policy unknown keys, missing selectors, invalid limits, and plan gates without plan stages", () => {
    const policyDefinition = {
      id: "policy-test",
      version: "1.0.0",
      stages: [
        { key: "prepare", kind: "deterministic", maxAttempts: 1 },
        { key: "plan", kind: "agent", maxAttempts: 1 },
        { key: "plan_review", kind: "human_gate", maxAttempts: 1 },
        { key: "execute", kind: "agent", maxAttempts: 1 },
        { key: "review", kind: "human_gate", maxAttempts: 1 },
      ],
      completionGate: "review",
      policy: {
        defaultMode: "plan",
        planning: { count: 1, selectors: [{ capability: "planning" }] },
        roles: { executor: { selectors: [{ capability: "execution" }] } },
        gates: { plan: "required", output: "required", protectedActions: "required" },
        limits: { clarificationRounds: 3, planRevisions: 2, outputRevisions: 2 },
        fallback: { insufficientPlanners: "single_planner" },
      },
    };

    expect(() => parseWorkflowDefinition({
      ...policyDefinition,
      policy: { ...policyDefinition.policy, surprise: true },
    })).toThrow();
    expect(() => parseWorkflowDefinition({
      ...policyDefinition,
      policy: {
        ...policyDefinition.policy,
        planning: { count: 1 },
      },
    })).toThrow();
    expect(() => parseWorkflowDefinition({
      ...policyDefinition,
      policy: {
        ...policyDefinition.policy,
        roles: { executor: {} },
      },
    })).toThrow();
    expect(() => parseWorkflowDefinition({
      ...policyDefinition,
      policy: {
        ...policyDefinition.policy,
        limits: { clarificationRounds: 0, planRevisions: 2, outputRevisions: 2 },
      },
    })).toThrow();
    expect(() => parseWorkflowDefinition({
      ...policyDefinition,
      stages: policyDefinition.stages.filter((stage) => stage.key !== "plan"),
    })).toThrow();
  });
});
