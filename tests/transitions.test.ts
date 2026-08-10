import { describe, expect, it } from "vitest";

import { assertTransition } from "../src/core/transitions.js";

describe("assertTransition", () => {
  it("rejects a transition out of a completed work item", () => {
    expect(() => assertTransition("completed", "running")).toThrow("Invalid transition");
  });

  it("allows an inbox work item to become ready", () => {
    expect(assertTransition("inbox", "ready")).toBeUndefined();
  });

  it("allows a running item to wait for input and a response to requeue it", () => {
    expect(assertTransition("running", "needs_input")).toBeUndefined();
    expect(assertTransition("needs_input", "ready")).toBeUndefined();
    expect(assertTransition("needs_input", "cancelled")).toBeUndefined();
  });
});
