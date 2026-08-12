import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { workItemSchema } from "../src/core/schema.js";
import { parseWorkflowPackResult } from "../src/workflows/pack-result.js";
import {
  loadWorkflowPackContext,
  prepareWorkflowPackContext,
} from "../src/workflows/pack-context.js";
import { CODING_WORKFLOW_PACK, workflowPack, workflowPackForDefinition } from "../src/workflows/pack.js";
import { CODING_WORKFLOW_V1, CODING_WORKFLOW_V2, CODING_WORKFLOW_V3 } from "../src/workflows/definition.js";
import { buildExecutionPrompt, buildPlanningPrompt } from "../src/runner/planning.js";

const secret = "Bearer integration-secret";
const payload = {
  instructions: "Implement the approved change.",
  repository: "agentos/services/greeting Authorization: Bearer integration-secret",
  relevant_specs: ["docs/api.md Authorization: Bearer integration-secret"],
};

function codingWorkItem() {
  return workItemSchema.parse({
    id: "coding-pack-item",
    source: "test",
    source_event_id: "coding-pack-1",
    title: "Implement greeting",
    workflow: "coding",
    payload,
    state: "ready",
    created_at: "2026-08-12T00:00:00.000Z",
    updated_at: "2026-08-12T00:00:00.000Z",
  });
}

describe("Coding workflow pack", () => {
  it("registers the immutable coding pack with the coding executor capability", () => {
    expect(workflowPack("coding")).toBe(CODING_WORKFLOW_PACK);
    expect(CODING_WORKFLOW_PACK.definitionVersion).toBe("3.0.0");
    expect(CODING_WORKFLOW_PACK.executorCapabilities).toEqual(["coding"]);
    expect(Object.isFrozen(CODING_WORKFLOW_PACK)).toBe(true);
    expect(CODING_WORKFLOW_PACK).toMatchObject({
      rolePrompts: { planner: expect.any(String), executor: expect.any(String), direct: expect.any(String) },
      gates: { plan: "required", output: "required", protectedActions: "required" },
      limits: { clarificationRounds: 3, planRevisions: 2, outputRevisions: 2 },
    });
  });

  it("includes the strict Coding result contract in planner and executor prompts", () => {
    const item = codingWorkItem();
    const expected = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';

    expect(buildPlanningPrompt({
      workItem: item, mode: "plan", role: "planner", workflowPack: CODING_WORKFLOW_PACK,
    })).toContain(expected);
    expect(buildExecutionPrompt({
      workItem: item,
      role: "executor",
      approvedPlan: "# Approved plan",
      workflowPack: CODING_WORKFLOW_PACK,
    })).toContain(expected);
  });

  it("does not apply the V3 Coding contract without an active frozen pack", () => {
    const item = codingWorkItem();
    const expected = '{"summary":"...","changes":[{"path":"...","purpose":"..."}],"verification":["..."]}';

    expect(buildPlanningPrompt({ workItem: item, mode: "plan", role: "planner" })).not.toContain(expected);
    expect(buildExecutionPrompt({
      workItem: item, role: "executor", approvedPlan: "# Historical approved plan",
    })).not.toContain(expected);
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V1.version)).toBeUndefined();
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V2.version)).toBeUndefined();
    expect(workflowPackForDefinition("coding", CODING_WORKFLOW_V3.version)).toBe(CODING_WORKFLOW_PACK);
  });

  it("rejects a substituted canonical manifest when its recorded artifact hash does not match", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-workflow-pack-"));
    const item = codingWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => value,
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const substituted = JSON.parse(readFileSync(prepared.manifestPath, "utf8"));
      substituted.prompt = substituted.prompt.replace("agentos/services/greeting", "other/repository");
      substituted.prompt_sha256 = "1".repeat(64);
      substituted.prompt_sha256 = await import("node:crypto").then(({ createHash }) => createHash("sha256").update(substituted.prompt).digest("hex"));
      chmodSync(prepared.manifestPath, 0o600);
      writeFileSync(prepared.manifestPath, `${JSON.stringify(substituted, null, 2)}\n`, "utf8");
      chmodSync(prepared.manifestPath, 0o400);

      expect(() => loadWorkflowPackContext(item, directory, {
        listArtifacts: () => [{ path: prepared.manifestPath, metadata: { sha256: prepared.manifestSha256 } }],
      })).toThrow(/artifact hash/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("snapshots a bounded redacted approved repository boundary and reloads it", () => {
    const directory = mkdtempSync(join(tmpdir(), "agentos-workflow-pack-"));
    const item = codingWorkItem();
    const repository = {
      sanitizeForPersistence: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(secret, "[REDACTED]")),
      assertRunAttemptActive: () => ({ workItemId: item.id }),
    };
    try {
      const prepared = prepareWorkflowPackContext(item, directory, repository, "attempt-1");
      const reloaded = loadWorkflowPackContext(item, directory);

      expect(prepared.prompt).toContain("Approved repository boundary");
      expect(prepared.prompt).toContain("agentos/services/greeting Authorization: [REDACTED]");
      expect(prepared.prompt).not.toContain(secret);
      expect(reloaded).toEqual(prepared);
      expect(readFileSync(prepared.manifestPath, "utf8")).not.toContain(secret);
      expect(statSync(prepared.manifestPath).mode & 0o777).toBe(0o400);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed or unknown Coding result fields", () => {
    expect(parseWorkflowPackResult(CODING_WORKFLOW_PACK, JSON.stringify({
      summary: "Completed.",
      changes: [],
      verification: [],
    }))).toMatchObject({ summary: "Completed." });
    expect(() => parseWorkflowPackResult(CODING_WORKFLOW_PACK, JSON.stringify({
      summary: "Completed.", changes: [], verification: [], unexpected: true,
    }))).toThrow(/workflow pack result protocol/i);
    expect(() => parseWorkflowPackResult(CODING_WORKFLOW_PACK, "not json")).toThrow(/workflow pack result protocol/i);
  });
});
