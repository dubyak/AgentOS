import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-notification-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new AgentRepository(database, { sensitiveValues: ["secret-value"] });
  const item = repository.ingest({
    source: "test", source_event_id: crypto.randomUUID(), title: "Notify", workflow: "general", payload: { instructions: "Notify" },
  });
  return { database, repository, item };
}

describe("notification outbox", () => {
  it("deduplicates, redacts, claims, retries, and settles notification delivery", () => {
    const { database, repository, item } = fixture();
    const input = {
      kind: "job_failed" as const,
      workItemId: item.id,
      dedupeKey: "job-1:failed",
      payload: { reason: "secret-value" },
    };
    const first = repository.enqueueNotification(input, new Date("2026-07-01T00:00:00.000Z"));
    const duplicate = repository.enqueueNotification(input, new Date("2026-07-01T00:00:01.000Z"));
    expect(duplicate.id).toBe(first.id);
    expect(JSON.stringify(database.prepare("SELECT * FROM notification_outbox").all())).not.toContain("secret-value");

    const claimed = repository.claimNotificationDelivery(new Date("2026-07-01T00:00:00.000Z"), 10_000)!;
    expect(claimed).toMatchObject({ id: first.id, status: "delivering", attemptCount: 1 });
    expect(repository.claimNotificationDelivery(new Date("2026-07-01T00:00:01.000Z"), 10_000)).toBeUndefined();
    const retrying = repository.settleNotificationDelivery(first.id, {
      delivered: false, error: "secret-value", nextAttemptAt: "2026-07-01T00:00:20.000Z",
    }, new Date("2026-07-01T00:00:10.000Z"));
    expect(retrying).toMatchObject({ status: "pending", nextAttemptAt: "2026-07-01T00:00:20.000Z" });

    repository.claimNotificationDelivery(new Date("2026-07-01T00:00:20.000Z"));
    const settled = repository.settleNotificationDelivery(first.id, { delivered: true }, new Date("2026-07-01T00:00:21.000Z"));
    expect(settled).toMatchObject({ status: "settled", settledAt: "2026-07-01T00:00:21.000Z" });
    expect(repository.listActiveNotifications()).toEqual([]);
  });

  it("prunes only settled notifications older than 30 days", () => {
    const { repository, item } = fixture();
    const old = repository.enqueueNotification({ kind: "job_completed", workItemId: item.id, dedupeKey: "old", payload: {} }, new Date("2026-07-01T00:00:00.000Z"));
    repository.claimNotificationDelivery(new Date("2026-07-01T00:00:00.000Z"));
    repository.settleNotificationDelivery(old.id, { delivered: true }, new Date("2026-07-01T00:00:01.000Z"));
    repository.enqueueNotification({ kind: "job_failed", workItemId: item.id, dedupeKey: "unsettled", payload: {} }, new Date("2026-07-01T00:00:00.000Z"));
    const recent = repository.enqueueNotification({ kind: "job_cancelled", workItemId: item.id, dedupeKey: "recent", payload: {} }, new Date("2026-07-31T12:00:00.000Z"));
    repository.claimNotificationDelivery(new Date("2026-07-31T12:00:00.000Z"));
    repository.claimNotificationDelivery(new Date("2026-07-31T12:00:00.000Z"));
    repository.settleNotificationDelivery(recent.id, { delivered: true }, new Date("2026-07-31T12:00:01.000Z"));

    expect(repository.pruneNotifications(new Date("2026-08-01T00:00:02.000Z"))).toBe(1);
    expect(repository.listActiveNotifications()).toHaveLength(1);
  });

  it("preserves pending and recent notifications when their parent work is deleted", () => {
    const { database, repository, item } = fixture();
    const pending = repository.enqueueNotification({
      kind: "job_failed", workItemId: item.id, dedupeKey: "parent-pending", payload: { work_item_id: item.id },
    }, new Date("2026-08-01T00:00:00.000Z"));
    const recent = repository.enqueueNotification({
      kind: "job_completed", workItemId: item.id, dedupeKey: "parent-recent", payload: { work_item_id: item.id },
    }, new Date("2026-08-01T00:00:01.000Z"));
    repository.claimNotificationDelivery(new Date("2026-08-01T00:00:00.000Z"));
    repository.claimNotificationDelivery(new Date("2026-08-01T00:00:01.000Z"));
    repository.settleNotificationDelivery(recent.id, { delivered: true }, new Date("2026-08-01T00:00:02.000Z"));

    database.prepare("DELETE FROM work_items WHERE id = ?").run(item.id);

    expect(database.prepare("SELECT id FROM notification_outbox ORDER BY created_at").all()).toEqual([
      { id: pending.id }, { id: recent.id },
    ]);
    expect(repository.listActiveNotifications()).toEqual([
      expect.objectContaining({ id: pending.id, workItemId: undefined }),
    ]);
    expect(repository.pruneNotifications(new Date("2026-08-15T00:00:00.000Z"))).toBe(0);
  });
});
