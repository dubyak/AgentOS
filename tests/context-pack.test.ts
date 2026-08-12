import { describe, expect, it } from "vitest";

import type { WorkItem } from "../src/core/schema.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type HumanGateRecord } from "../src/db/repository.js";
import {
  buildInvocationContext,
  type InvocationContextInput,
} from "../src/runner/context-pack.js";

function researchItem(instructions = "Compare this harness"): WorkItem {
  return {
    id: "work-item-1",
    source: "test",
    source_event_id: "research-context",
    title: "Compare agent harnesses",
    workflow: "research",
    payload: { instructions },
    requested_engine: "fake",
    classification: "internal",
    project: "AgentOS",
    state: "running",
    created_at: "2026-08-09T12:00:00.000Z",
    updated_at: "2026-08-09T12:05:00.000Z",
  };
}

function answeredGate(
  round: number,
  overrides: Partial<HumanGateRecord> = {},
): HumanGateRecord {
  return {
    id: `gate-${round}`,
    workItemId: "work-item-1",
    runId: "run-1",
    stageKey: "execute",
    kind: "input",
    status: "responded",
    round,
    limitSnapshot: 3,
    requestHash: `sha256:${String(round).padStart(64, "0")}`,
    request: {
      questions: [{ id: "project", prompt: "Which harness?" }],
      reason: "The target changes the comparison.",
      suggestedAssumptions: [],
    },
    response: { response: "AgentOS" },
    requestedAt: "2026-08-09T12:01:00.000Z",
    resolvedAt: "2026-08-09T12:02:00.000Z",
    ...overrides,
  };
}

function contextInput(overrides: Partial<InvocationContextInput> = {}): InvocationContextInput {
  return {
    workItem: researchItem(),
    humanGates: [answeredGate(1)],
    currentObjective: "Continue the interrupted execution stage.",
    ...overrides,
  };
}

describe("buildInvocationContext", () => {
  it("builds the exact persisted continuation prompt", () => {
    expect(buildInvocationContext(contextInput())).toBe(`# AgentOS invocation context
## Work item
Title: Compare agent harnesses
Workflow: research
Classification: internal
Selected project: AgentOS
## Original instructions
Compare this harness
## Human interaction history
### Clarification 1
Reason: The target changes the comparison.
Question project: Which harness?
Response: AgentOS
## Current objective
Continue the interrupted execution stage.
## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"<final output>","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("produces identical UTF-8 bytes for identical persisted input", () => {
    const input = contextInput();

    const first = Buffer.from(buildInvocationContext(input));
    const second = Buffer.from(buildInvocationContext(input));

    expect(second.equals(first)).toBe(true);
  });

  it("orders every answered clarification by numeric round", () => {
    const prompt = buildInvocationContext(contextInput({
      humanGates: [
        answeredGate(10, {
          request: {
            questions: [{ id: "tenth", prompt: "Tenth question?" }],
            reason: "Tenth reason.",
            suggestedAssumptions: [],
          },
          response: { response: "Tenth response" },
        }),
        answeredGate(2, {
          request: {
            questions: [{ id: "second", prompt: "Second question?" }],
            reason: "Second reason.",
            suggestedAssumptions: [],
          },
          response: { response: "Second response" },
        }),
        answeredGate(1),
      ],
    }));

    expect(prompt.indexOf("### Clarification 1")).toBeLessThan(prompt.indexOf("### Clarification 2"));
    expect(prompt.indexOf("### Clarification 2")).toBeLessThan(prompt.indexOf("### Clarification 10"));
    expect(prompt).toContain("Question tenth: Tenth question?\nResponse: Tenth response");
  });

  it("always includes the required result contract when there is no gate history", () => {
    const prompt = buildInvocationContext(contextInput({ humanGates: [] }));

    expect(prompt).toContain(`## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"<final output>","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("does not serialize raw Research project files or sources as original instructions", () => {
    const prompt = buildInvocationContext(contextInput({
      workItem: {
        ...researchItem(),
        payload: {
          project_files: [{ path: "notes.md", content: "intake-only-project-bytes" }],
          sources: [{
            url: "https://intake-only.example/source",
            title: "Intake-only source",
            excerpt: "intake-only-excerpt-bytes",
          }],
        },
      },
    }));

    expect(prompt).toContain("## Original instructions\nNo additional instructions were supplied.");
    expect(prompt).not.toContain("project_files");
    expect(prompt).not.toContain("intake-only-project-bytes");
    expect(prompt).not.toContain("https://intake-only.example/source");
    expect(prompt).not.toContain("intake-only-excerpt-bytes");
  });

  it("does not restore values already redacted at the repository boundary", () => {
    const database = openDatabase(":memory:");
    try {
      const repository = new AgentRepository(database, {
        sensitiveValues: ["installation-secret"],
      });
      const redactedInput = repository.sanitizeForPersistence(contextInput({
        workItem: {
          ...researchItem("installation-secret"),
          title: "installation-secret",
          project: "installation-secret",
        },
        humanGates: [answeredGate(1, {
          request: {
            questions: [{ id: "project", prompt: "Which installation-secret?" }],
            reason: "installation-secret",
            suggestedAssumptions: [],
          },
          response: { response: "installation-secret" },
        })],
      })) as unknown as InvocationContextInput;

      const prompt = buildInvocationContext(redactedInput);

      expect(prompt).not.toContain("installation-secret");
      expect(prompt).toContain("[REDACTED]");
    } finally {
      database.close();
    }
  });

  it("rejects required context above the 160000-byte hard limit", () => {
    const input = contextInput({
      workItem: researchItem("x".repeat(160_000)),
    });

    expect(() => buildInvocationContext(input)).toThrow(
      "Invocation context exceeds 160000 bytes",
    );
  });

  it("redacts sensitive values before deterministic context is assembled", () => {
    const prompt = buildInvocationContext(contextInput({
      workItem: researchItem("installation-secret"),
      humanGates: [answeredGate(1, {
        response: { response: "installation-secret" },
      })],
      sensitiveValues: ["installation-secret"],
    }));

    expect(prompt).not.toContain("installation-secret");
    expect(prompt).toContain("[REDACTED]");
  });
});
