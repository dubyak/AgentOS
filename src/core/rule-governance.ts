export type RuleProposal = {
  triggering_case: string;
  regressions: readonly unknown[];
  held_out_checks: readonly unknown[];
  version: string;
  evidence: unknown;
  rollback: unknown;
};

const SEMANTIC_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*)|(?:\d*[A-Za-z-][0-9A-Za-z-]*))(?:\.(?:(?:0|[1-9]\d*)|(?:\d*[A-Za-z-][0-9A-Za-z-]*)))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isNonemptyValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }

  if (Array.isArray(value)) {
    return value.length > 0;
  }

  if (value !== null && typeof value === "object") {
    return Object.keys(value).length > 0;
  }

  return value !== undefined && value !== null;
}

export function validateRuleProposal(proposal: unknown): RuleProposal {
  if (proposal === null || typeof proposal !== "object" || Array.isArray(proposal)) {
    throw new Error("Rule proposal must be an object");
  }

  const candidate = proposal as Record<string, unknown>;

  if (typeof candidate.triggering_case !== "string" || candidate.triggering_case.trim() === "") {
    throw new Error("Rule proposal requires a triggering_case");
  }

  if (!Array.isArray(candidate.regressions) || candidate.regressions.length === 0) {
    throw new Error("Rule proposal requires nonempty regressions");
  }

  if (!Array.isArray(candidate.held_out_checks) || candidate.held_out_checks.length === 0) {
    throw new Error("Rule proposal requires nonempty held_out_checks");
  }

  if (typeof candidate.version !== "string" || !SEMANTIC_VERSION.test(candidate.version)) {
    throw new Error("Rule proposal requires a semantic version");
  }

  if (!isNonemptyValue(candidate.evidence)) {
    throw new Error("Rule proposal requires evidence");
  }

  if (!isNonemptyValue(candidate.rollback)) {
    throw new Error("Rule proposal requires rollback metadata");
  }

  return candidate as RuleProposal;
}
