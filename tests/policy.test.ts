import { describe, expect, it } from "vitest";

import { decideSideEffect } from "../src/core/side-effect-policy.js";

describe("decideSideEffect", () => {
  it("automatically approves creating an issue on the personal Jira board", () => {
    expect(decideSideEffect({ kind: "jira.create", project: "WKBRD" })).toEqual({
      approval: "automatic",
    });
  });

  it("requires review for a Jira issue on another project", () => {
    expect(decideSideEffect({ kind: "jira.create", project: "SHARED" })).toEqual({
      approval: "review",
    });
  });

  it("requires review for an unrecognized side effect", () => {
    expect(decideSideEffect({ kind: "external.unknown" })).toEqual({ approval: "review" });
  });
});
