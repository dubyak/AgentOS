import type { WorkState } from "./schema.js";

const ALLOWED: Record<WorkState, readonly WorkState[]> = {
  inbox: ["ready", "cancelled"],
  ready: ["running", "cancelled"],
  running: ["needs_review", "blocked", "failed", "cancelled", "completed"],
  needs_review: ["blocked", "cancelled", "completed"],
  blocked: ["ready", "failed", "cancelled"],
  failed: ["ready", "cancelled"],
  cancelled: [],
  completed: [],
};

export function assertTransition(from: WorkState, to: WorkState): void {
  if (!ALLOWED[from].includes(to)) {
    throw new Error(`Invalid transition: ${from} -> ${to}`);
  }
}
