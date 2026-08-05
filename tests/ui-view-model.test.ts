import { describe, expect, it, vi } from "vitest";

// @ts-expect-error Browser JavaScript is intentionally shipped without a TypeScript build step.
import { cardViewModel, detailViewModel, handleDetailKeydown } from "../src/ui/view-model.js";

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
      { type: "work.ingested" },
      { type: "run.claimed" },
      { type: "run.claimed" },
    ], Date.parse("2026-08-04T12:10:00.000Z"));

    expect(view).toEqual({
      id: "work-1",
      title: "Recover the launch draft",
      source: "slack",
      state: "needs_review",
      stateLabel: "Needs review",
      age: "5m",
      attemptCount: 2,
      attemptLabel: "Run 2",
    });
  });

  it("renders persisted output, review payload/status, and artifact data", () => {
    const view = detailViewModel(detail);

    expect(view.sections).toEqual({
      runs: "Runs",
      outputs: "Output",
      reviews: "Reviews",
      artifacts: "Artifacts",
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

  it("provides explicit empty states for runs, output, reviews, and artifacts", () => {
    const view = detailViewModel({ ...item, runs: [], reviews: [], artifacts: [] });

    expect(view.empty).toEqual({
      runs: "No runs recorded.",
      outputs: "No run output yet.",
      reviews: "No reviews requested.",
      artifacts: "No artifacts recorded.",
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
