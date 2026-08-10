import { describe, expect, it } from "vitest";

import { GENERAL_WORKFLOW_V1, GENERAL_WORKFLOW_V1_1 } from "../src/workflows/definition.js";
import { defaultWorkflowDefinition, workflowDefinition } from "../src/workflows/registry.js";

describe("workflow registry", () => {
  it("returns the latest built-in definition as the general default", () => {
    expect(defaultWorkflowDefinition("general")).toBe(GENERAL_WORKFLOW_V1_1);
  });

  it("returns exact built-in general definitions by version", () => {
    expect(workflowDefinition("general", "1.0.0")).toBe(GENERAL_WORKFLOW_V1);
    expect(workflowDefinition("general", "1.1.0")).toBe(GENERAL_WORKFLOW_V1_1);
  });

  it("does not resolve unsupported workflow IDs or versions", () => {
    expect(defaultWorkflowDefinition("article")).toBeUndefined();
    expect(workflowDefinition("general", "9.9.9")).toBeUndefined();
    expect(workflowDefinition("unknown", "1.0.0")).toBeUndefined();
  });
});
