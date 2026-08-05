import type { Classification, Workflow } from "./schema.js";

export type SideEffectAction = {
  kind: string;
  project?: string;
  workflow?: Workflow;
  classification?: Classification;
};

export type SideEffectDecision = {
  approval: "automatic" | "review";
};

export function decideSideEffect(action: SideEffectAction): SideEffectDecision {
  if (action.kind === "jira.create" && action.project === "WKBRD") {
    return { approval: "automatic" };
  }

  if (
    action.kind === "obsidian.publish"
    && action.project === "personal-knowledge"
    && action.workflow === "article"
  ) {
    return { approval: "automatic" };
  }

  return { approval: "review" };
}
