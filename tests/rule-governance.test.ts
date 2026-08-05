import { describe, expect, it } from "vitest";

import { validateRuleProposal } from "../src/core/rule-governance.js";

const validProposal = {
  triggering_case: "A personal-board Jira issue was safe to create automatically.",
  regressions: ["Other Jira projects still require review."],
  held_out_checks: ["A Slack post remains subject to review."],
  version: "1.0.0",
  evidence: "Observed successful personal-board issue creation.",
  rollback: "Remove the policy rule and require review.",
};

describe("validateRuleProposal", () => {
  it("rejects a proposal without a triggering case", () => {
    expect(() => validateRuleProposal({ ...validProposal, triggering_case: "" })).toThrow();
  });

  it("rejects a proposal with a non-semantic version", () => {
    expect(() => validateRuleProposal({ ...validProposal, version: "1" })).toThrow();
  });

  it("rejects a semantic version with a zero-padded prerelease number", () => {
    expect(() => validateRuleProposal({ ...validProposal, version: "1.0.0-01" })).toThrow();
  });

  it("rejects a proposal with an empty regression set", () => {
    expect(() => validateRuleProposal({ ...validProposal, regressions: [] })).toThrow();
  });

  it("rejects a proposal with an empty held-out check set", () => {
    expect(() => validateRuleProposal({ ...validProposal, held_out_checks: [] })).toThrow();
  });

  it("rejects a proposal without evidence", () => {
    const { evidence: _evidence, ...proposal } = validProposal;

    expect(() => validateRuleProposal(proposal)).toThrow();
  });

  it("rejects a proposal without a rollback", () => {
    const { rollback: _rollback, ...proposal } = validProposal;

    expect(() => validateRuleProposal(proposal)).toThrow();
  });

  it("accepts a proposal with complete governance metadata", () => {
    expect(validateRuleProposal(validProposal)).toEqual(validProposal);
  });
});
