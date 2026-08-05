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

export const ACTIVE_STATES = ["inbox", "ready", "running", "needs_review"];
export const HISTORY_STATES = ["blocked", "failed", "completed", "cancelled"];

const QUEUE_STATES = {
  attention: new Set(["inbox", "needs_review", "blocked", "failed"]),
  needs_review: new Set(["needs_review"]),
  running: new Set(["running"]),
  blocked: new Set(["blocked", "failed"]),
};

const ATTENTION_REASONS = {
  inbox: "Needs triage",
  needs_review: "Review required",
  blocked: "Blocked",
  failed: "Run failed",
};

const EVENT_LABELS = {
  "work.ingested": "Work captured",
  "work.transitioned": "State changed",
  "run.claimed": "Run started",
  "run.finished": "Run finished",
  "run.failed": "Run failed",
  "run.recovered": "Run recovered",
  "run.recovery_blocked": "Recovery blocked",
  "review.requested": "Review requested",
  "review.decided": "Review decided",
  "artifact.created": "Artifact created",
  "article.context_selected": "Article context selected",
  "article.manifest_validated": "Publication validated",
  "obsidian.publish_started": "Obsidian publication started",
  "obsidian.file_published": "Obsidian file published",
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

function eventLabel(type) {
  if (EVENT_LABELS[type]) return EVENT_LABELS[type];
  const label = String(type ?? "Activity").replaceAll(".", " ").replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function cardViewModel(item, events, nowMs = Date.now()) {
  const attemptCount = events.filter((event) => event.type === "run.claimed").length;
  const latestRun = [...events].reverse().find((event) => event.type === "run.claimed");
  const latestEvent = events.at(-1);
  return {
    id: item.id,
    title: item.title,
    source: item.source,
    workflow: String(item.workflow ?? "general").replaceAll("_", " "),
    state: item.state,
    stateLabel: STATE_LABELS[item.state] ?? item.state,
    age: relativeAge(item.updated_at, nowMs),
    attemptCount,
    attemptLabel: attemptCount ? `Run ${attemptCount}` : "Not run",
    engine: typeof latestRun?.data?.engine === "string" ? latestRun.data.engine : undefined,
    latestEvent: latestEvent ? eventLabel(latestEvent.type) : "No activity yet",
    attentionReason: ATTENTION_REASONS[item.state],
  };
}

export function queueItems(items, eventsByItem, filter = "attention", nowMs = Date.now()) {
  const allowed = QUEUE_STATES[filter];
  return items
    .filter((item) => !allowed || allowed.has(item.state))
    .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at))
    .map((item) => cardViewModel(item, eventsByItem.get(item.id) ?? [], nowMs));
}

export function executionRailViewModel(detail, events) {
  const eventTypes = new Set(events.map((event) => event.type));
  const ran = eventTypes.has("run.claimed") || detail.state === "running";
  const reviewRequested = eventTypes.has("review.requested") || detail.state === "needs_review";
  const terminalAfterRun = ["needs_review", "blocked", "failed", "cancelled", "completed"].includes(detail.state);
  const stages = [
    { id: "captured", label: "Captured", status: "complete" },
    {
      id: "planned",
      label: "Planned",
      status: detail.state === "inbox" || detail.state === "ready" ? "current" : "complete",
    },
    {
      id: "running",
      label: "Running",
      status: detail.state === "running" ? "current" : ran || terminalAfterRun ? "complete" : "upcoming",
    },
    {
      id: "review",
      label: "Human review",
      status: detail.state === "needs_review" ? "current" : reviewRequested ? "complete" : "upcoming",
    },
    {
      id: "published",
      label: "Published",
      status: detail.state === "completed" ? "complete" : "upcoming",
    },
  ];
  return stages;
}

export function detailViewModel(detail) {
  const reviews = Array.isArray(detail.reviews) ? detail.reviews : [];
  const runs = Array.isArray(detail.runs) ? detail.runs : [];
  const artifacts = (Array.isArray(detail.artifacts) ? detail.artifacts : []).map((artifact) => ({
    ...artifact,
    label: artifact.kind === "obsidian.markdown"
      && typeof artifact.metadata?.vault_relative_path === "string"
      ? artifact.metadata.vault_relative_path
      : typeof artifact.metadata?.label === "string"
        ? artifact.metadata.label
        : artifact.path,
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
