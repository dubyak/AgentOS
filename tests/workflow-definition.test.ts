import { describe, expect, it } from "vitest";

import {
  GENERAL_WORKFLOW_V1,
  GENERAL_WORKFLOW_V1_1,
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
});
