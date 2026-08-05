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

  it("automatically approves only personal-knowledge article publication", () => {
    expect(decideSideEffect({
      kind: "obsidian.publish",
      project: "personal-knowledge",
      workflow: "article",
    })).toEqual({ approval: "automatic" });

    expect(decideSideEffect({
      kind: "obsidian.publish",
      project: "shared-knowledge",
      workflow: "article",
    })).toEqual({ approval: "review" });
    expect(decideSideEffect({
      kind: "obsidian.publish",
      project: "personal-knowledge",
      workflow: "general",
    })).toEqual({ approval: "review" });
    expect(decideSideEffect({
      kind: "filesystem.write",
      project: "personal-knowledge",
      workflow: "article",
    })).toEqual({ approval: "review" });
  });

  it("requires review for an unrecognized side effect", () => {
    expect(decideSideEffect({ kind: "external.unknown" })).toEqual({ approval: "review" });
  });
});
