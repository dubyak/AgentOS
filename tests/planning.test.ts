import { describe, expect, it } from "vitest";

import type { WorkItem } from "../src/core/schema.js";
import {
  buildExecutionPrompt,
  buildPlanningPrompt,
  buildSynthesisPrompt,
  parsePlanningOutput,
} from "../src/runner/planning.js";

function workItem(instructions = "Prepare a safe migration"): WorkItem {
  return {
    id: "work-item-1",
    source: "test",
    source_event_id: "planning-contract",
    title: "Migrate the planner",
    workflow: "coding",
    payload: { instructions },
    requested_engine: "fake",
    classification: "internal",
    project: "AgentOS",
    state: "running",
    created_at: "2026-08-10T12:00:00.000Z",
    updated_at: "2026-08-10T12:05:00.000Z",
  };
}

describe("planning contracts", () => {
  it("builds a deterministic planning prompt with role, mode, prior rounds, and revision notes", () => {
    const prompt = buildPlanningPrompt({
      workItem: workItem(),
      mode: "agent_selected",
      role: "planner",
      priorPlans: [
        { round: 10, plan: "Tenth plan", revisionNotes: "Add monitoring." },
        { round: 2, plan: "Second plan", revisionNotes: "Add rollback." },
      ],
    });

    expect(prompt).toBe(`# AgentOS planning invocation
## Work item
Title: Migrate the planner
Workflow: coding
Classification: internal
Selected project: AgentOS
## Original instructions
Prepare a safe migration
## Planning role
planner
## Mode
agent_selected
## Prior plan history
### Revision round 2
Plan:
Second plan
Revision notes:
Add rollback.
### Revision round 10
Plan:
Tenth plan
Revision notes:
Add monitoring.
## Current objective
Decide whether this work should execute directly or needs an explicit plan.
## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"{\\"decision\\":\\"direct\\"} or {\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("requires an explicit plan for Plan and Plan-only modes", () => {
    for (const mode of ["plan", "plan_only"] as const) {
      expect(() => parsePlanningOutput('{"decision":"direct"}', mode)).toThrow(
        "Planning decision direct is not allowed for mode " + mode,
      );
    }
  });

  it("advertises only a plan decision for explicit planning modes", () => {
    for (const mode of ["plan", "plan_only"] as const) {
      const prompt = buildPlanningPrompt({
        workItem: workItem(),
        mode,
        role: "planner",
      });

      expect(prompt).toContain(
        'For completion: {"status":"completed","output":"{\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}","artifacts":[]}',
      );
      expect(prompt).toContain("Produce an explicit plan for this work. Do not return a direct decision.");
      expect(prompt).not.toContain('\\"decision\\":\\"direct\\"');
    }
  });

  it("accepts either strict decision shape for Agent-selected mode", () => {
    expect(parsePlanningOutput('{"decision":"direct"}')).toEqual({
      decision: "direct",
    });
    expect(parsePlanningOutput('{"decision":"plan","plan":"# Plan\\n\\nDo the work."}', "agent_selected")).toEqual({
      decision: "plan",
      plan: "# Plan\n\nDo the work.",
    });
  });

  it("rejects prose, unknown keys, and invalid strict planning JSON", () => {
    for (const output of [
      'Here is the plan: {"decision":"direct"}',
      '{"decision":"direct","plan":"unexpected"}',
      '{"decision":"plan","plan":"# Plan","extra":true}',
      '{"decision":"plan"}',
    ]) {
      expect(() => parsePlanningOutput(output, "agent_selected")).toThrow(
        "Planning output protocol error",
      );
    }
  });

  it("redacts repository-sensitive values before building planning or execution context", () => {
    const planningPrompt = buildPlanningPrompt({
      workItem: workItem("Use installation-secret"),
      mode: "plan",
      role: "planner",
      sensitiveValues: ["installation-secret"],
    });
    const executionPrompt = buildExecutionPrompt({
      workItem: workItem("Use installation-secret"),
      role: "executor",
      approvedPlan: "# Plan\n\nUse installation-secret",
      sensitiveValues: ["installation-secret"],
    });

    expect(planningPrompt).not.toContain("installation-secret");
    expect(executionPrompt).not.toContain("installation-secret");
    expect(executionPrompt).toContain("[REDACTED]");
  });

  it("includes the redacted approved plan byte-for-byte in the execution prompt", () => {
    const approvedPlan = "# Plan\n\n1. Write 🧪 tests.\n2. Deploy.";
    const prompt = buildExecutionPrompt({
      workItem: workItem(),
      role: "executor",
      approvedPlan,
    });

    expect(prompt).toContain(`## Approved plan\n${approvedPlan}`);
  });

  it("requires the exact cited-report inner envelope for Research execution", () => {
    const prompt = buildExecutionPrompt({
      workItem: { ...workItem(), workflow: "research" },
      role: "Required capabilities: research, public_web_read",
      approvedPlan: "# Plan\n\nCompare the evidence.",
    });

    expect(prompt).toContain(
      '{"title":"...","markdown":"... [source:s1]","sources":[{"id":"s1","url":"https://...","title":"..."}]}',
    );
    expect(prompt).toContain(
      'For completion: {"status":"completed","output":"{\\"title\\":\\"...\\",\\"markdown\\":\\"... [source:s1]\\",\\"sources\\":[{\\"id\\":\\"s1\\",\\"url\\":\\"https://...\\",\\"title\\":\\"...\\"}]}","artifacts":[]}',
    );
  });

  it("builds synthesis context from labeled candidate plans", () => {
    const prompt = buildSynthesisPrompt({
      workItem: workItem(),
      role: "Required capabilities: synthesis",
      candidates: [
        { label: "Planner 1 — codex_local (openai)", plan: "# Candidate one" },
        { label: "Planner 2 — claude_local (anthropic)", plan: "# Candidate two" },
      ],
    });

    expect(prompt).toBe(`# AgentOS plan synthesis invocation
## Work item
Title: Migrate the planner
Workflow: coding
Classification: internal
Selected project: AgentOS
## Original instructions
Prepare a safe migration
## Synthesis role
Required capabilities: synthesis
## Verified candidate plans
### Planner 1 — codex_local (openai)
# Candidate one
### Planner 2 — claude_local (anthropic)
# Candidate two
## Current objective
Synthesize the strongest parts of the verified candidates into one explicit plan.
## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"{\\"decision\\":\\"plan\\",\\"plan\\":\\"<markdown>\\"}","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("adds one identical verified workflow context to planning, synthesis, and execution", () => {
    const workflowContext = "# Verified Research context\n\nimmutable snapshot bytes";
    const planning = buildPlanningPrompt({
      workItem: workItem(),
      mode: "plan",
      role: "planner",
      workflowContext,
    });
    const synthesis = buildSynthesisPrompt({
      workItem: workItem(),
      role: "synthesizer",
      candidates: [{ label: "Candidate", plan: "candidate-only bytes" }],
      workflowContext,
    });
    const execution = buildExecutionPrompt({
      workItem: workItem(),
      role: "executor",
      approvedPlan: "approved-only bytes",
      continuationContext: "answered gate",
      workflowContext,
    });

    for (const prompt of [planning, synthesis, execution]) {
      expect(prompt.match(/# Verified Research context/g)).toHaveLength(1);
      expect(prompt).toContain(`## Workflow context\n${workflowContext}`);
    }
    expect(planning).not.toContain("candidate-only bytes");
    expect(planning).not.toContain("approved-only bytes");
    expect(synthesis).not.toContain("approved-only bytes");
  });

  it("enforces the 160000-byte UTF-8 context limit", () => {
    expect(() => buildPlanningPrompt({
      workItem: workItem("🧪".repeat(40_000)),
      mode: "plan",
      role: "planner",
    })).toThrow("Planning context exceeds 160000 bytes");
    expect(() => buildExecutionPrompt({
      workItem: workItem(),
      role: "executor",
      approvedPlan: "🧪".repeat(40_000),
    })).toThrow("Execution context exceeds 160000 bytes");
  });

  it("enforces the execution limit after adding planned input continuation context", () => {
    expect(() => buildExecutionPrompt({
      workItem: workItem(),
      role: "executor",
      approvedPlan: "p".repeat(70_000),
      continuationContext: "c".repeat(100_000),
    })).toThrow("Execution context exceeds 160000 bytes");
  });
});
