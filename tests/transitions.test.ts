import { describe, expect, it } from "vitest";

import { assertTransition } from "../src/core/transitions.js";

describe("assertTransition", () => {
  it("rejects a transition out of a completed work item", () => {
    expect(() => assertTransition("completed", "running")).toThrow("Invalid transition");
  });

  it("allows an inbox work item to become ready", () => {
    expect(assertTransition("inbox", "ready")).toBeUndefined();
  });
});
