export const STATE_LABELS = {
  inbox: "Inbox",
  ready: "Ready",
  running: "Running",
  needs_review: "Needs review",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
  completed: "Completed",
};

const STATE_ACTIONS = {
  inbox: [
    { kind: "transition", state: "ready", label: "Queue work" },
    { kind: "cancel", state: "cancelled", label: "Cancel" },
  ],
  ready: [{ kind: "cancel", state: "cancelled", label: "Cancel" }],
  running: [{ kind: "cancel", state: "cancelled", label: "Cancel run" }],
  needs_review: [],
  blocked: [
    { kind: "transition", state: "ready", label: "Retry" },
    { kind: "transition", state: "failed", label: "Mark failed" },
    { kind: "cancel", state: "cancelled", label: "Cancel" },
  ],
  failed: [
    { kind: "transition", state: "ready", label: "Retry" },
    { kind: "cancel", state: "cancelled", label: "Cancel" },
  ],
  cancelled: [],
  completed: [],
};

function relativeAge(value, nowMs) {
  const elapsed = nowMs - new Date(value).valueOf();
  if (!Number.isFinite(elapsed)) return "unknown";
  const minutes = Math.max(0, Math.floor(elapsed / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function artifactHref(id) {
  return typeof id === "string" && id ? `/api/artifacts/${encodeURIComponent(id)}` : undefined;
}

export function cardViewModel(item, events, nowMs = Date.now()) {
  const attemptCount = events.filter((event) => event.type === "run.claimed").length;
  return {
    id: item.id,
    title: item.title,
    source: item.source,
    state: item.state,
    stateLabel: STATE_LABELS[item.state] ?? item.state,
    age: relativeAge(item.updated_at, nowMs),
    attemptCount,
    attemptLabel: attemptCount ? `Run ${attemptCount}` : "Not run",
  };
}

export function detailViewModel(detail) {
  const reviews = Array.isArray(detail.reviews) ? detail.reviews : [];
  const runs = Array.isArray(detail.runs) ? detail.runs : [];
  const artifacts = (Array.isArray(detail.artifacts) ? detail.artifacts : []).map((artifact) => ({
    ...artifact,
    label: typeof artifact.metadata?.label === "string" ? artifact.metadata.label : artifact.path,
    href: artifactHref(artifact.id),
  }));
  const actions = [...(STATE_ACTIONS[detail.state] ?? [])];
  for (const review of reviews) {
    if (review.status !== "pending") continue;
    actions.push(
      {
        kind: "review",
        decision: "approve",
        reviewId: review.id,
        payloadHash: review.payloadHash,
        label: `Approve ${review.action}`,
      },
      {
        kind: "review",
        decision: "reject",
        reviewId: review.id,
        payloadHash: review.payloadHash,
        label: "Reject",
      },
    );
  }
  const outputs = runs
    .filter((run) => run.output !== undefined)
    .map((run) => ({
      runId: run.id,
      attemptNumber: run.attemptNumber,
      text: run.output === "" ? "(empty output)" : run.output,
    }));

  return {
    sections: {
      runs: "Runs",
      outputs: "Output",
      reviews: "Reviews",
      artifacts: "Artifacts",
    },
    runs,
    outputs,
    reviews,
    artifacts,
    actions,
    empty: {
      runs: runs.length === 0 ? "No runs recorded." : undefined,
      outputs: outputs.length === 0 ? "No run output yet." : undefined,
      reviews: reviews.length === 0 ? "No reviews requested." : undefined,
      artifacts: artifacts.length === 0 ? "No artifacts recorded." : undefined,
    },
  };
}

export function handleDetailKeydown(event, drawerOpen, closeDetail) {
  if (event.key !== "Escape" || !drawerOpen) return;
  event.preventDefault();
  closeDetail();
}
