import { describe, expect, it } from "vitest";

import {
  parseAgentResult,
  parseAgentResultEnvelope,
  redactAgentResult,
} from "../src/runner/result-contract.js";
import { FakeAdapter } from "../src/runner/fake-adapter.js";

describe("parseAgentResultEnvelope", () => {
  it("accepts completed results", () => {
    expect(parseAgentResultEnvelope(JSON.stringify({
      status: "completed",
      output: "Research draft",
      artifacts: [],
    }))).toEqual({ status: "completed", output: "Research draft", artifacts: [] });
  });

  it("accepts needs-input results and maps serialized assumptions", () => {
    expect(parseAgentResultEnvelope(JSON.stringify({
      status: "needs_input",
      questions: [{ id: "project", prompt: "Which harness do you mean?" }],
      reason: "The target project changes the research scope.",
      suggested_assumptions: ["Assume AgentOS"],
    }))).toEqual({
      status: "needs_input",
      questions: [{ id: "project", prompt: "Which harness do you mean?" }],
      reason: "The target project changes the research scope.",
      suggestedAssumptions: ["Assume AgentOS"],
    });
  });

  it("accepts failed results and maps retryability", () => {
    expect(parseAgentResultEnvelope(JSON.stringify({
      status: "failed",
      error: "Source unavailable",
      retryable: false,
    }))).toMatchObject({ status: "failed", error: "Source unavailable", transient: false });
  });

  it.each([
    ["prose around JSON", 'Result: {"status":"completed","output":"draft","artifacts":[]}'],
    ["unknown keys", JSON.stringify({ status: "completed", output: "draft", artifacts: [], extra: true })],
    ["empty question IDs", JSON.stringify({
      status: "needs_input",
      questions: [{ id: "", prompt: "Which project?" }],
      reason: "Project is required.",
      suggested_assumptions: [],
    })],
    ["duplicate question IDs", JSON.stringify({
      status: "needs_input",
      questions: [
        { id: "project", prompt: "Which project?" },
        { id: "project", prompt: "Which repository?" },
      ],
      reason: "Project is required.",
      suggested_assumptions: [],
    })],
    ["more than five questions", JSON.stringify({
      status: "needs_input",
      questions: Array.from({ length: 6 }, (_, index) => ({
        id: `question-${index}`,
        prompt: `Question ${index}?`,
      })),
      reason: "More information is required.",
      suggested_assumptions: [],
    })],
    ["empty reasons", JSON.stringify({
      status: "needs_input",
      questions: [{ id: "project", prompt: "Which project?" }],
      reason: "",
      suggested_assumptions: [],
    })],
    ["malformed JSON", '{"status":"completed"'],
  ])("rejects %s with the protocol error", (_label, value) => {
    expect(() => parseAgentResultEnvelope(value)).toThrow("Agent result protocol error");
  });

  it("enforces textual and collection bounds", () => {
    const needsInput = {
      status: "needs_input",
      questions: [{ id: "project", prompt: "x".repeat(4_001) }],
      reason: "x".repeat(4_001),
      suggested_assumptions: Array.from({ length: 11 }, () => "assumption"),
    };
    expect(() => parseAgentResultEnvelope(JSON.stringify(needsInput))).toThrow("Agent result protocol error");

    needsInput.questions[0]!.prompt = "Which project?";
    needsInput.reason = "Project is required.";
    needsInput.suggested_assumptions = ["x".repeat(2_001)];
    expect(() => parseAgentResultEnvelope(JSON.stringify(needsInput))).toThrow("Agent result protocol error");
  });

  it("persists only bounded Cursor provider metadata fields", () => {
    expect(parseAgentResult({
      status: "completed",
      output: "draft",
      artifacts: [],
      providerMetadata: { cliVersion: "Cursor Agent 1.0.0", model: "cursor-large" },
    })).toMatchObject({
      providerMetadata: { cliVersion: "Cursor Agent 1.0.0", model: "cursor-large" },
    });
    expect(() => parseAgentResult({
      status: "completed",
      output: "draft",
      artifacts: [],
      providerMetadata: { cliVersion: "1", model: "m", token: "secret" },
    })).toThrow();
    expect(() => parseAgentResult({
      status: "completed",
      output: "draft",
      artifacts: [],
      providerMetadata: { cliVersion: "v".repeat(101), model: "m".repeat(201) },
    })).toThrow();
  });

  it("redacts provider metadata before persistence", () => {
    expect(redactAgentResult({
      status: "completed",
      output: "draft",
      artifacts: [],
      providerMetadata: { cliVersion: "build secret", model: "secret" },
    }, ["secret"])).toMatchObject({
      providerMetadata: { cliVersion: "build [REDACTED]", model: "[REDACTED]" },
    });
  });

});

describe("FakeAdapter", () => {
  it("returns scripted results in queue order before its deterministic fallback", async () => {
    const adapter = new FakeAdapter([
      {
        status: "needs_input",
        questions: [{ id: "project", prompt: "Which project?" }],
        reason: "The project changes the scope.",
        suggestedAssumptions: ["Assume AgentOS"],
      },
      { status: "failed", output: "", error: "Unavailable", transient: true },
    ]);
    const request = {
      prompt: "research",
      cwd: process.cwd(),
      homeDirectory: process.cwd(),
      onProcessStarted: () => {},
      onProcessFinished: () => {},
    };
    const signal = new AbortController().signal;

    expect(await adapter.start(request, signal)).toMatchObject({ status: "needs_input" });
    expect(await adapter.start(request, signal)).toMatchObject({ status: "failed" });
    expect(await adapter.start(request, signal)).toMatchObject({
      status: "completed",
      output: "Fake agent completed: research",
    });
  });
});
