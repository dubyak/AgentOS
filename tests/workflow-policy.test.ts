import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  CODING_WORKFLOW_V2,
  CODING_WORKFLOW_V1,
  GENERAL_WORKFLOW_V2,
  GENERAL_WORKFLOW_V3,
  RESEARCH_WORKFLOW_V1,
  parseWorkflowDefinition,
} from "../src/workflows/definition.js";
import { resolveWorkflowPolicy, resolvedWorkflowPolicySchema } from "../src/workflows/policy.js";

describe("workflow policy resolution", () => {
  it("resolves the general default to agent_selected", () => {
    const resolved = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "workflow_default", yolo: false });

    expect(resolved.selectedMode).toBe("workflow_default");
    expect(resolved.resolvedMode).toBe("agent_selected");
    expect(resolved.yolo).toBe(false);
    expect(resolved.reducedDeliberation).toBe(false);
  });

  it("resolves the coding default to plan", () => {
    expect(resolveWorkflowPolicy(CODING_WORKFLOW_V1, { mode: "workflow_default", yolo: false }).resolvedMode)
      .toBe("plan");
  });

  it("freezes deliberate workflow policy without reducing it to a single planner", () => {
    const resolved = resolveWorkflowPolicy(GENERAL_WORKFLOW_V3, { mode: "deliberate", yolo: false });

    expect(resolved.resolvedMode).toBe("deliberate");
    expect(resolved.reducedDeliberation).toBe(false);
    expect(JSON.parse(resolved.snapshot).policy.fallback.insufficientPlanners).toBe("single_planner");

    expect(JSON.parse(resolveWorkflowPolicy(
      CODING_WORKFLOW_V2,
      { mode: "deliberate", yolo: false },
    ).snapshot).policy.fallback.insufficientPlanners).toBe("block");
  });

  it("resolves the Research default to deliberate with its public-web executor requirements", () => {
    const resolved = resolveWorkflowPolicy(RESEARCH_WORKFLOW_V1, {
      mode: "workflow_default",
      yolo: false,
    });

    expect(resolved).toMatchObject({
      selectedMode: "workflow_default",
      resolvedMode: "deliberate",
      reducedDeliberation: false,
    });
    expect(JSON.parse(resolved.snapshot).policy.roles.executor.selectors).toEqual([
      { capability: "research" },
      { capability: "public_web_read" },
    ]);
  });

  it("resolves plan plus YOLO to direct", () => {
    const resolved = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan", yolo: true });

    expect(resolved.resolvedMode).toBe("direct");
    expect(resolved.yolo).toBe(true);
  });

  it("rejects plan_only plus YOLO and leaves diverse-planner enforcement to profile selection", () => {
    expect(() => resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan_only", yolo: true })).toThrow();

    const noDeliberateFallback = parseWorkflowDefinition({
      ...GENERAL_WORKFLOW_V2,
      id: "strict-deliberate",
      policy: {
        ...GENERAL_WORKFLOW_V2.policy,
        fallback: { insufficientPlanners: "block" },
      },
    });
    expect(resolveWorkflowPolicy(noDeliberateFallback, { mode: "deliberate", yolo: false }))
      .toMatchObject({ resolvedMode: "deliberate", reducedDeliberation: false });
  });

  it("rejects YOLO when the effective default mode is plan_only", () => {
    const planOnlyDefault = parseWorkflowDefinition({
      ...GENERAL_WORKFLOW_V2,
      id: "plan-only-default",
      policy: { ...GENERAL_WORKFLOW_V2.policy!, defaultMode: "plan_only" },
    });

    expect(() => resolveWorkflowPolicy(planOnlyDefault, { mode: "workflow_default", yolo: true })).toThrow();
  });

  it("validates the resolver selection and skips deliberate fallback under YOLO", () => {
    expect(() => resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "invalid", yolo: false } as never)).toThrow();

    const noDeliberateFallback = parseWorkflowDefinition({
      ...GENERAL_WORKFLOW_V2,
      id: "strict-yolo",
      policy: {
        ...GENERAL_WORKFLOW_V2.policy!,
        fallback: { insufficientPlanners: "block" },
      },
    });
    expect(resolveWorkflowPolicy(noDeliberateFallback, { mode: "deliberate", yolo: true })).toMatchObject({
      resolvedMode: "direct",
      reducedDeliberation: false,
    });
  });

  it("produces identical canonical snapshot bytes and lowercase sha256 hashes for identical inputs", () => {
    const first = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan", yolo: false });
    const second = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan", yolo: false });

    expect(first.snapshot).toBe(second.snapshot);
    expect(first.snapshot).toBe(JSON.stringify(JSON.parse(first.snapshot)));
    expect(first.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.snapshotHash).toBe(createHash("sha256").update(first.snapshot).digest("hex"));
    expect(second.snapshotHash).toBe(first.snapshotHash);
  });

  it("freezes every level of the resolved policy", () => {
    const resolved = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan", yolo: false });

    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.snapshot)).toBe(true);
  });

  it("uses a strict schema for resolved policy values", () => {
    const resolved = resolveWorkflowPolicy(GENERAL_WORKFLOW_V2, { mode: "plan", yolo: false });

    expect(resolvedWorkflowPolicySchema.safeParse({ ...resolved, extra: true }).success).toBe(false);
    expect(resolvedWorkflowPolicySchema.safeParse({ ...resolved, snapshotHash: "not-a-hash" }).success).toBe(false);
  });
});
