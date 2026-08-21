import { describe, expect, it } from "vitest";

import { redactForPersistence } from "../src/core/redaction.js";

describe("redactForPersistence", () => {
  it("redacts values assigned to sensitive keys without changing the surrounding shape", () => {
    expect(redactForPersistence({ token: "xoxb-secret", text: "ok" })).toEqual({
      token: "[REDACTED]",
      text: "ok",
    });
  });

  it("redacts token-prefixed values nested in arrays", () => {
    expect(redactForPersistence({ events: [{ detail: "xoxp-secret" }] })).toEqual({
      events: [{ detail: "[REDACTED]" }],
    });
  });

  it("redacts a token prefix occurring within a non-sensitive value", () => {
    expect(redactForPersistence({ detail: "authorization=ghp_secret" })).toEqual({
      detail: "[REDACTED]",
    });
  });

  it("retains nested non-sensitive values", () => {
    expect(redactForPersistence({ context: { message: "keep this" }, count: 2 })).toEqual({
      context: { message: "keep this" },
      count: 2,
    });
  });

  it("redacts remote request and result-shaped values recursively", () => {
    expect(redactForPersistence({
      request: { prompt: "Bearer ghp_secret", cwd: "/workspace" },
      observation: { result: { output: "xoxb-secret" } },
    })).toEqual({
      request: { prompt: "[REDACTED]", cwd: "/workspace" },
      observation: { result: { output: "[REDACTED]" } },
    });
  });

  it("redacts credential-like Cursor output, review payload, and evidence", () => {
    expect(redactForPersistence({
      output: "Bearer cursor-output-secret",
      payload: { result: "sk-cursor-payload" },
      evidence: "authorization=ghp_cursor-evidence",
    })).toEqual({
      output: "Bearer [REDACTED]",
      payload: { result: "[REDACTED]" },
      evidence: "[REDACTED]",
    });
  });
});
