export const STATE_LABELS = {
  inbox: "Inbox",
  ready: "Ready",
  running: "Running",
  needs_input: "Needs input",
  needs_review: "Needs review",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
  completed: "Completed",
};

export const ACTIVE_STATES = ["inbox", "ready", "running", "needs_input", "needs_review"];
export const HISTORY_STATES = ["blocked", "failed", "completed", "cancelled"];

const QUEUE_STATES = {
  attention: new Set(["inbox", "needs_input", "needs_review", "blocked", "failed"]),
  needs_review: new Set(["needs_review"]),
  running: new Set(["running"]),
  blocked: new Set(["blocked", "failed"]),
};

const ATTENTION_REASONS = {
  inbox: "Needs triage",
  needs_input: "Input requested",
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

const REMOTE_LIFECYCLE_LABELS = {
  pending_dispatch: "Queued for remote dispatch",
  queued: "Remote queued",
  running: "Remote running",
  waiting_for_human: "Waiting for human",
  completed: "Remote completed",
  failed: "Remote failed",
  cancelled: "Remote cancelled",
};

const NOTIFICATION_LABELS = {
  input_requested: "Input requested",
  approval_requested: "Approval requested",
  job_failed: "Remote job failed",
  job_cancelled: "Remote job cancelled",
  job_completed: "Remote job completed",
};

const STATE_ACTIONS = {
  inbox: [
    { kind: "transition", state: "ready", label: "Queue work" },
    { kind: "cancel", state: "cancelled", label: "Cancel" },
  ],
  ready: [{ kind: "cancel", state: "cancelled", label: "Cancel" }],
  running: [{ kind: "cancel", state: "cancelled", label: "Cancel run" }],
  needs_input: [],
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

function artifactViewModel(artifact) {
  return {
    ...artifact,
    label: artifact.kind === "obsidian.markdown"
      && typeof artifact.metadata?.vault_relative_path === "string"
      ? artifact.metadata.vault_relative_path
      : typeof artifact.metadata?.label === "string"
        ? artifact.metadata.label
        : artifact.path,
    href: artifactHref(artifact.id),
  };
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

const PERSISTED_RAIL_STATUS = {
  passed: "complete",
  skipped: "complete",
  running: "current",
  retrying: "current",
  waiting_for_human: "current",
  failed: "failed",
  cancelled: "failed",
  pending: "upcoming",
};

function stageLabel(stageKey) {
  const words = stageKey.replaceAll("_", " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function persistedExecutionRail(detail) {
  const runs = Array.isArray(detail.runs) ? detail.runs : [];
  const run = [...runs].reverse().find((entry) => Array.isArray(entry.stages) && entry.stages.length > 0);
  if (!run) return undefined;
  const stages = run.stages
    .filter((stage) => (
      stage
      && typeof stage.stageKey === "string"
      && stage.stageKey.trim() !== ""
      && Number.isInteger(stage.position)
      && stage.position >= 0
      && Object.hasOwn(PERSISTED_RAIL_STATUS, stage.status)
    ))
    .sort((left, right) => left.position - right.position)
    .map((stage) => ({
      id: stage.stageKey,
      label: stageLabel(stage.stageKey),
      status: PERSISTED_RAIL_STATUS[stage.status],
    }));
  return stages.length > 0 ? stages : undefined;
}

export function executionRailViewModel(detail, events) {
  const persisted = persistedExecutionRail(detail);
  if (persisted) return persisted;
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
      status: detail.state === "running" || detail.state === "needs_input" ? "current" : ran || terminalAfterRun ? "complete" : "upcoming",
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
  const humanGates = Array.isArray(detail.humanGates) ? detail.humanGates : [];
  const pendingInput = [...humanGates].reverse().find((gate) => gate.status === "pending");
  const runs = Array.isArray(detail.runs) ? detail.runs : [];
  const artifacts = (Array.isArray(detail.artifacts) ? detail.artifacts : []).map(artifactViewModel);
  const remoteJobs = (Array.isArray(detail.remoteJobs) ? detail.remoteJobs : []).map((job) => ({
    ...job,
    lifecycleLabel: job.stale === true
      ? "Remote heartbeat stale"
      : REMOTE_LIFECYCLE_LABELS[job.status] ?? String(job.status ?? "Remote status unknown"),
    terminal: ["completed", "failed", "cancelled"].includes(job.status),
  }));
  const notifications = (Array.isArray(detail.notifications) ? detail.notifications : []).map((notification) => ({
    ...notification,
    label: NOTIFICATION_LABELS[notification.kind] ?? String(notification.kind ?? "Attention required"),
  }));
  const agentInvocations = (Array.isArray(detail.agentInvocations) ? detail.agentInvocations : []).map((invocation) => ({
    id: invocation.id,
    role: invocation.role,
    profileId: invocation.profileId,
    profileVersion: invocation.profileVersion,
    profileLabel: `${invocation.profileId}@${invocation.profileVersion}`,
    providerFamily: invocation.providerFamily,
    ...(typeof invocation.modelId === "string" ? { modelId: invocation.modelId } : {}),
    status: invocation.resultStatus ?? invocation.status,
    startedAt: invocation.startedAt,
    ...(typeof invocation.endedAt === "string" ? { endedAt: invocation.endedAt } : {}),
  }));
  const pendingPlanReview = reviews.find((review) => review.status === "pending" && review.action === "agent.plan");
  const pendingPlanAction = pendingPlanReview && {
    reviewId: pendingPlanReview.id,
    payloadHash: pendingPlanReview.payloadHash,
  };
  const planning = detail.planning && typeof detail.planning === "object"
    ? {
      ...detail.planning,
      planArtifacts: (Array.isArray(detail.planning.planArtifacts)
        ? detail.planning.planArtifacts
        : artifacts.filter((artifact) => artifact.kind === "agent.plan")
      ).map(artifactViewModel),
      pendingPlanAction,
    }
    : undefined;
  const actions = [...(STATE_ACTIONS[detail.state] ?? [])];
  if (
    !pendingInput
    && detail.state === "needs_review"
    && reviews.some((review) => (
      review.status === "pending"
      && (review.action === "agent.plan" || review.action === "agent.output")
    ))
  ) {
    actions.push({ kind: "cancel", state: "cancelled", label: "Cancel run" });
  }
  if (pendingInput) {
    actions.push(
      {
        kind: "input",
        decision: "respond",
        gateId: pendingInput.id,
        requestHash: pendingInput.requestHash,
        label: "Respond and continue",
      },
      {
        kind: "input",
        decision: "cancel",
        gateId: pendingInput.id,
        requestHash: pendingInput.requestHash,
        label: "Cancel",
      },
    );
  }
  for (const review of pendingInput ? [] : reviews) {
    if (review.status !== "pending") continue;
    if (review.action === "agent.plan") {
      actions.push(
        {
          kind: "review",
          decision: "approve",
          reviewId: review.id,
          payloadHash: review.payloadHash,
          label: "Approve plan",
        },
        {
          kind: "review",
          decision: "request-changes",
          reviewId: review.id,
          payloadHash: review.payloadHash,
          label: "Request changes",
          requiresRevisionNotes: true,
        },
      );
    } else {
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
      agentInvocations: "Agent invocations",
      remoteJobs: "Remote jobs",
      notifications: "Attention",
    },
    runs,
    outputs,
    reviews,
    artifacts,
    agentInvocations,
    remoteJobs,
    notifications,
    planning,
    pendingPlanAction,
    actions,
    pendingInput,
    empty: {
      runs: runs.length === 0 ? "No runs recorded." : undefined,
      outputs: outputs.length === 0 ? "No run output yet." : undefined,
      reviews: reviews.length === 0 ? "No reviews requested." : undefined,
      artifacts: artifacts.length === 0 ? "No artifacts recorded." : undefined,
      agentInvocations: agentInvocations.length === 0 ? "No agent invocations recorded." : undefined,
      remoteJobs: remoteJobs.length === 0 ? "No remote jobs recorded." : undefined,
      notifications: notifications.length === 0 ? "No active attention notifications." : undefined,
    },
  };
}

export function handleDetailKeydown(event, drawerOpen, closeDetail) {
  if (event.key !== "Escape" || !drawerOpen) return;
  event.preventDefault();
  closeDetail();
}
