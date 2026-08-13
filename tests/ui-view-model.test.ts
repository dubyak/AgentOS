import { describe, expect, it, vi } from "vitest";

// @ts-expect-error Browser JavaScript is intentionally shipped without a TypeScript build step.
import * as viewModels from "../src/ui/view-model.js";

const { cardViewModel, detailViewModel, handleDetailKeydown } = viewModels;

const item = {
  id: "work-1",
  source: "slack",
  source_event_id: "1712345.000100",
  title: "Recover the launch draft",
  workflow: "slack_task",
  payload: { text: "Draft the launch update" },
  state: "needs_review",
  created_at: "2026-08-04T12:00:00.000Z",
  updated_at: "2026-08-04T12:05:00.000Z",
};

const detail = {
  ...item,
  runs: [{
    id: "run-1",
    workItemId: item.id,
    status: "completed",
    engine: "codex",
    attemptNumber: 1,
    startedAt: "2026-08-04T12:01:00.000Z",
    endedAt: "2026-08-04T12:05:00.000Z",
    output: "Persisted launch draft",
    createdAt: "2026-08-04T12:01:00.000Z",
    updatedAt: "2026-08-04T12:05:00.000Z",
  }],
  reviews: [{
    id: "review-1",
    workItemId: item.id,
    runId: "run-1",
    action: "jira.create_issue",
    payloadHash: "sha256:review",
    payload: { project: "PERSONAL", summary: "Publish launch draft" },
    status: "pending",
    requestedAt: "2026-08-04T12:05:00.000Z",
  }],
  artifacts: [{
    id: "artifact-1",
    workItemId: item.id,
    runId: "run-1",
    kind: "markdown",
    path: "/tmp/launch-draft.md",
    metadata: { label: "Launch draft" },
    createdAt: "2026-08-04T12:05:00.000Z",
  }],
};

describe("Kanban UI view models", () => {
  it("renders card provenance and actual run-attempt progress", () => {
    const view = cardViewModel(item, [
      { type: "work.ingested", data: {}, createdAt: "2026-08-04T12:00:00.000Z" },
      { type: "run.claimed", data: { engine: "codex" }, createdAt: "2026-08-04T12:01:00.000Z" },
      { type: "run.claimed", data: { engine: "claude" }, createdAt: "2026-08-04T12:03:00.000Z" },
      { type: "review.requested", data: {}, createdAt: "2026-08-04T12:05:00.000Z" },
    ], Date.parse("2026-08-04T12:10:00.000Z"));

    expect(view).toEqual({
      id: "work-1",
      title: "Recover the launch draft",
      source: "slack",
      workflow: "slack task",
      state: "needs_review",
      stateLabel: "Needs review",
      age: "5m",
      attemptCount: 2,
      attemptLabel: "Run 2",
      engine: "claude",
      latestEvent: "Review requested",
      attentionReason: "Review required",
    });
  });

  it("builds actionable queue views instead of mixing terminal work into attention", () => {
    expect(viewModels.queueItems).toBeTypeOf("function");
    if (typeof viewModels.queueItems !== "function") return;
    const states = ["inbox", "ready", "running", "needs_review", "blocked", "failed", "cancelled", "completed"];
    const items = states.map((state, index) => ({
      ...item,
      id: `work-${index}`,
      title: state,
      state,
      updated_at: `2026-08-04T12:0${index}:00.000Z`,
    }));
    const events = new Map(items.map((workItem) => [workItem.id, []]));

    expect(viewModels.queueItems(items, events, "attention").map((entry: { state: string }) => entry.state)).toEqual([
      "failed", "blocked", "needs_review", "inbox",
    ]);
    expect(viewModels.queueItems(items, events, "blocked").map((entry: { state: string }) => entry.state)).toEqual([
      "failed", "blocked",
    ]);
    expect(viewModels.queueItems(items, events, "running").map((entry: { state: string }) => entry.state)).toEqual(["running"]);
  });

  it("keeps input requests active and visible in attention", () => {
    const inputItem = { ...item, state: "needs_input" };
    const events = new Map([[inputItem.id, []]]);

    expect(viewModels.ACTIVE_STATES).toContain("needs_input");
    expect(cardViewModel(inputItem, []).attentionReason).toBe("Input requested");
    expect(viewModels.queueItems([inputItem], events, "attention")).toEqual([
      expect.objectContaining({ state: "needs_input", attentionReason: "Input requested" }),
    ]);
  });

  it("translates a review-bound run into a five-stage execution rail", () => {
    expect(viewModels.executionRailViewModel).toBeTypeOf("function");
    if (typeof viewModels.executionRailViewModel !== "function") return;

    expect(viewModels.executionRailViewModel(detail, [
      { type: "work.ingested" },
      { type: "work.transitioned", data: { to: "ready" } },
      { type: "run.claimed", data: { engine: "codex" } },
      { type: "run.finished", data: { state: "needs_review" } },
      { type: "review.requested" },
    ])).toEqual([
      { id: "captured", label: "Captured", status: "complete" },
      { id: "planned", label: "Planned", status: "complete" },
      { id: "running", label: "Running", status: "complete" },
      { id: "review", label: "Human review", status: "current" },
      { id: "published", label: "Published", status: "upcoming" },
    ]);
  });

  it("renders the latest persisted run stages in position order", () => {
    expect(viewModels.executionRailViewModel({
      ...detail,
      runs: [
        detail.runs[0],
        {
          ...detail.runs[0],
          id: "run-2",
          attemptNumber: 2,
          stages: [
            { stageKey: "review", position: 2, status: "pending" },
            { stageKey: "prepare", position: 0, status: "passed" },
            { stageKey: "execute", position: 1, status: "retrying" },
          ],
        },
      ],
    }, [])).toEqual([
      { id: "prepare", label: "Prepare", status: "complete" },
      { id: "execute", label: "Execute", status: "current" },
      { id: "review", label: "Review", status: "upcoming" },
    ]);
  });

  it.each([
    ["passed", "complete"],
    ["skipped", "complete"],
    ["running", "current"],
    ["retrying", "current"],
    ["waiting_for_human", "current"],
    ["failed", "failed"],
    ["cancelled", "failed"],
    ["pending", "upcoming"],
  ] as const)("maps persisted %s stages to %s", (persistedStatus, railStatus) => {
    const stagedDetail = {
      ...detail,
      runs: [{
        ...detail.runs[0],
        stages: [{ stageKey: "meeting_followup", position: 0, status: persistedStatus }],
      }],
    };

    expect(viewModels.executionRailViewModel(stagedDetail, [])).toEqual([{
      id: "meeting_followup",
      label: "Meeting followup",
      status: railStatus,
    }]);
  });

  it("renders persisted output, review payload/status, and artifact data", () => {
    const view = detailViewModel(detail);

    expect(view.sections).toEqual({
      runs: "Runs",
      outputs: "Output",
      reviews: "Reviews",
      artifacts: "Artifacts",
      agentInvocations: "Agent invocations",
      remoteJobs: "Remote jobs",
      notifications: "Attention",
    });
    expect(view.runs).toEqual([expect.objectContaining({ id: "run-1", output: "Persisted launch draft" })]);
    expect(view.outputs).toEqual([{ runId: "run-1", attemptNumber: 1, text: "Persisted launch draft" }]);
    expect(view.reviews).toEqual([expect.objectContaining({
      id: "review-1",
      status: "pending",
      payload: { project: "PERSONAL", summary: "Publish launch draft" },
    })]);
    expect(view.artifacts).toEqual([expect.objectContaining({
      id: "artifact-1",
      label: "Launch draft",
      href: "/api/artifacts/artifact-1",
    })]);
  });

  it("distinguishes planner and executor invocation provenance", () => {
    const view = detailViewModel({
      ...detail,
      agentInvocations: [
        {
          id: "invocation-planner",
          role: "planner",
          profileId: "claude_local",
          profileVersion: "1.0.0",
          providerFamily: "anthropic",
          status: "finished",
          resultStatus: "completed",
          startedAt: "2026-08-11T12:00:00.000Z",
          endedAt: "2026-08-11T12:00:01.000Z",
        },
        {
          id: "invocation-executor",
          role: "executor",
          profileId: "codex_local",
          profileVersion: "1.0.0",
          providerFamily: "openai",
          modelId: "gpt-5.6",
          status: "running",
          startedAt: "2026-08-11T12:00:02.000Z",
        },
      ],
    });

    expect(view.sections.agentInvocations).toBe("Agent invocations");
    expect(view.agentInvocations).toEqual([
      {
        id: "invocation-planner",
        role: "planner",
        profileId: "claude_local",
        profileVersion: "1.0.0",
        profileLabel: "claude_local@1.0.0",
        providerFamily: "anthropic",
        status: "completed",
        startedAt: "2026-08-11T12:00:00.000Z",
        endedAt: "2026-08-11T12:00:01.000Z",
      },
      {
        id: "invocation-executor",
        role: "executor",
        profileId: "codex_local",
        profileVersion: "1.0.0",
        profileLabel: "codex_local@1.0.0",
        providerFamily: "openai",
        modelId: "gpt-5.6",
        status: "running",
        startedAt: "2026-08-11T12:00:02.000Z",
      },
    ]);
    expect(detailViewModel(detail).agentInvocations).toEqual([]);
    expect(detailViewModel(detail).empty.agentInvocations).toBe("No agent invocations recorded.");
  });

  it("labels remote lifecycle, stale heartbeat, failure, and durable attention summaries", () => {
    const view = detailViewModel({
      ...detail,
      remoteJobs: [
        {
          id: "remote-queued",
          status: "pending_dispatch",
          stale: false,
          retryCount: 0,
          updatedAt: "2026-08-13T12:00:00.000Z",
        },
        {
          id: "remote-stale",
          status: "running",
          stale: true,
          retryCount: 2,
          heartbeatAt: "2026-08-13T12:01:00.000Z",
          updatedAt: "2026-08-13T12:02:00.000Z",
        },
        {
          id: "remote-waiting",
          status: "waiting_for_human",
          stale: false,
          retryCount: 0,
          updatedAt: "2026-08-13T12:03:00.000Z",
        },
        {
          id: "remote-failed",
          status: "failed",
          stale: false,
          retryCount: 3,
          failureReason: "Fixture unavailable",
          terminalAt: "2026-08-13T12:04:00.000Z",
          updatedAt: "2026-08-13T12:04:00.000Z",
        },
      ],
      notifications: [{
        id: "notification-1",
        kind: "approval_requested",
        status: "pending",
        attemptCount: 0,
        createdAt: "2026-08-13T12:03:00.000Z",
        updatedAt: "2026-08-13T12:03:00.000Z",
      }],
    });

    expect(view.sections).toMatchObject({ remoteJobs: "Remote jobs", notifications: "Attention" });
    expect(view.remoteJobs.map((job: { lifecycleLabel: string }) => job.lifecycleLabel)).toEqual([
      "Queued for remote dispatch",
      "Remote heartbeat stale",
      "Waiting for human",
      "Remote failed",
    ]);
    expect(view.remoteJobs.at(-1)).toMatchObject({ failureReason: "Fixture unavailable", terminal: true });
    expect(view.notifications).toEqual([expect.objectContaining({ label: "Approval requested" })]);
  });

  it("labels completed article publication activity and Obsidian artifact links", () => {
    const article = {
      ...detail,
      workflow: "article",
      state: "completed",
      reviews: [],
      artifacts: [{
        id: "artifact-article",
        kind: "obsidian.markdown",
        path: "/private/run/published/wiki/sources/article.md",
        metadata: { vault_relative_path: "wiki/sources/article.md", sha256: "a".repeat(64) },
      }],
    };
    const events = [
      { type: "run.claimed" },
      { type: "article.context_selected" },
      { type: "article.manifest_validated" },
      { type: "obsidian.publish_started" },
      { type: "obsidian.file_published" },
      { type: "run.finished" },
    ];

    expect(viewModels.HISTORY_STATES).toContain("completed");
    expect(viewModels.executionRailViewModel(article, events).at(-1)).toEqual({
      id: "published",
      label: "Published",
      status: "complete",
    });
    expect(cardViewModel(article, events).latestEvent).toBe("Run finished");
    expect(cardViewModel(article, events.slice(0, -1)).latestEvent).toBe("Obsidian file published");
    expect(detailViewModel(article).artifacts[0]).toMatchObject({
      label: "wiki/sources/article.md",
      href: "/api/artifacts/artifact-article",
    });
  });

  it("provides explicit empty states for runs, output, reviews, and artifacts", () => {
    const view = detailViewModel({ ...item, runs: [], reviews: [], artifacts: [] });

    expect(view.empty).toEqual({
      runs: "No runs recorded.",
      outputs: "No run output yet.",
      reviews: "No reviews requested.",
      artifacts: "No artifacts recorded.",
      agentInvocations: "No agent invocations recorded.",
      remoteJobs: "No remote jobs recorded.",
      notifications: "No active attention notifications.",
    });
  });

  it("exposes only state-valid and pending-review actions", () => {
    expect(detailViewModel(detail).actions).toEqual([
      {
        kind: "review",
        decision: "approve",
        reviewId: "review-1",
        payloadHash: "sha256:review",
        label: "Approve jira.create_issue",
      },
      {
        kind: "review",
        decision: "reject",
        reviewId: "review-1",
        payloadHash: "sha256:review",
        label: "Reject",
      },
    ]);
    expect(detailViewModel({ ...detail, state: "completed", reviews: [{ ...detail.reviews[0], status: "approved" }] }).actions).toEqual([]);
    expect(detailViewModel({ ...detail, state: "ready", reviews: [] }).actions).toEqual([
      { kind: "cancel", state: "cancelled", label: "Cancel" },
    ]);
  });

  it("projects a pending plan as one intermediate approval with revision controls", () => {
    const plan = detailViewModel({
      ...detail,
      reviews: [{
        ...detail.reviews[0],
        action: "agent.plan",
        payload: { artifact_id: "artifact-1", artifact_sha256: "a".repeat(64) },
      }],
      planning: {
        selectedMode: "plan",
        resolvedMode: "plan",
        yolo: false,
        policy: { workflow: "general@2.0.0", planGate: "required" },
        planArtifacts: [{ ...detail.artifacts[0], kind: "agent.plan" }],
        pendingPlanAction: {
          reviewId: "review-1",
          payloadHash: "sha256:review",
        },
      },
    });

    expect(plan.planning).toMatchObject({
      selectedMode: "plan",
      resolvedMode: "plan",
      yolo: false,
      policy: { workflow: "general@2.0.0", planGate: "required" },
      planArtifacts: [{ id: "artifact-1", label: "Launch draft" }],
    });
    expect(plan.actions).toEqual([
      { kind: "cancel", state: "cancelled", label: "Cancel run" },
      {
        kind: "review",
        decision: "approve",
        reviewId: "review-1",
        payloadHash: "sha256:review",
        label: "Approve plan",
      },
      {
        kind: "review",
        decision: "request-changes",
        reviewId: "review-1",
        payloadHash: "sha256:review",
        label: "Request changes",
        requiresRevisionNotes: true,
      },
    ]);
  });

  it("projects one pending input response action and no output approval", () => {
    const requestHash = `sha256:${"a".repeat(64)}`;
    const view = detailViewModel({
      ...detail,
      state: "needs_input",
      reviews: [{ ...detail.reviews[0], action: "agent.output" }],
      humanGates: [{
        id: "gate-1",
        status: "pending",
        requestHash,
        request: {
          reason: "The repository name is ambiguous.",
          questions: [{ id: "name", prompt: "Which product name should I use?" }],
          suggestedAssumptions: ["Use the package name."],
        },
      }],
    });

    expect(view.pendingInput).toEqual(expect.objectContaining({ id: "gate-1", requestHash }));
    expect(view.actions.filter((action: { label: string }) => action.label === "Respond and continue")).toHaveLength(1);
    expect(view.actions).toContainEqual({
      kind: "input",
      decision: "respond",
      gateId: "gate-1",
      requestHash,
      label: "Respond and continue",
    });
    expect(view.actions).toContainEqual({
      kind: "input",
      decision: "cancel",
      gateId: "gate-1",
      requestHash,
      label: "Cancel",
    });
    expect(view.actions.some((action: { label: string }) => action.label === "Approve agent.output")).toBe(false);
  });

  it("closes an open detail drawer only for the Escape key", () => {
    const close = vi.fn();
    const preventDefault = vi.fn();

    handleDetailKeydown({ key: "Enter", preventDefault }, true, close);
    handleDetailKeydown({ key: "Escape", preventDefault }, false, close);
    handleDetailKeydown({ key: "Escape", preventDefault }, true, close);

    expect(close).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});
