import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseIntakeEnvelope } from "../src/core/schema.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function readFixture(name: "slack" | "meeting") {
  return parseIntakeEnvelope(
    JSON.parse(readFileSync(new URL(`./fixtures/intake/${name}.json`, import.meta.url), "utf8")),
  );
}

function createRepository() {
  const directory = mkdtempSync(join(tmpdir(), "agentos-routine-fixture-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  cleanups.push(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return new AgentRepository(database);
}

describe("routine intake fixtures", () => {
  it("deduplicates an overlapping Slack message by channel ID and message timestamp", () => {
    const envelope = readFixture("slack");
    const repository = createRepository();

    const first = repository.ingest(envelope);
    const duplicate = repository.ingest(envelope);

    expect(envelope.source).toBe("slack");
    expect(envelope.source_event_id).toBe("C0123456789:1712345.000100");
    expect(duplicate.id).toBe(first.id);
    expect(repository.listWorkItems()).toHaveLength(1);
  });

  it("keeps equal Slack timestamps from different channels as distinct source events", () => {
    const envelope = readFixture("slack");
    const repository = createRepository();

    repository.ingest(envelope);
    repository.ingest({
      ...envelope,
      source_event_id: "C099OTHER:1712345.000100",
      payload: {
        channel_id: "C099OTHER",
        message_ts: "1712345.000100",
        sender_user_id: "U012EXAMPLE",
        text: "Will, please draft the launch update by Friday.",
      },
    });

    expect(repository.listWorkItems()).toHaveLength(2);
  });

  it("deduplicates an overlapping meeting by its Calendar event ID", () => {
    const envelope = readFixture("meeting");
    const repository = createRepository();

    const first = repository.ingest(envelope);
    const duplicate = repository.ingest(envelope);

    expect(envelope.source).toBe("google_meet");
    expect(envelope.source_event_id).toBe("calendar-event-7f3c9a");
    expect(duplicate.id).toBe(first.id);
    expect(repository.listWorkItems()).toHaveLength(1);
  });

  it("keeps meeting content canonical in Drive rather than the intake payload", () => {
    const envelope = readFixture("meeting");

    expect(envelope.payload).toEqual({
      calendar_event_id: "calendar-event-7f3c9a",
      notes_document_id: "1GeminiNotesDocumentId",
      notes_document_url: "https://docs.google.com/document/d/1GeminiNotesDocumentId/edit",
      ended_at: "2026-08-04T15:30:00Z",
    });
  });
});

describe("routine installer", () => {
  function createLayout() {
    const root = mkdtempSync(join(tmpdir(), "agentos-routine-installer-"));
    const target = join(root, "skills");
    const commandDirectory = join(root, "bin");
    mkdirSync(target);
    mkdirSync(commandDirectory);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return { root, target, commandDirectory };
  }

  function runInstaller(target: string, commandDirectory: string, apply = false) {
    return spawnSync(
      "scripts/install-routines.sh",
      [
        "--target",
        target,
        "--command-dir",
        commandDirectory,
        ...(apply ? ["--apply"] : []),
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );
  }

  it("runs directly and prints every destination without copying during a dry run", () => {
    const { target, commandDirectory } = createLayout();

    const result = runInstaller(target, commandDirectory);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(target, "slack-intake", "SKILL.md"));
    expect(result.stdout).toContain(join(target, "meeting-intake", "SKILL.md"));
    expect(result.stdout).toContain(join(commandDirectory, "agentos"));
    expect(existsSync(join(target, "slack-intake"))).toBe(false);
    expect(existsSync(join(target, "meeting-intake"))).toBe(false);
    expect(existsSync(join(commandDirectory, "agentos"))).toBe(false);
  });

  it("copies both routine templates and installs an executable command only with --apply", () => {
    const { target, commandDirectory } = createLayout();

    const result = runInstaller(target, commandDirectory, true);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(target, "slack-intake", "SKILL.md"), "utf8")).toContain(
      "name: slack-intake",
    );
    expect(readFileSync(join(target, "meeting-intake", "SKILL.md"), "utf8")).toContain(
      "name: meeting-intake",
    );
    expect(() => accessSync(join(commandDirectory, "agentos"), constants.X_OK)).not.toThrow();
  });

  it("preflights all destinations and leaves an existing task untouched", () => {
    const { target, commandDirectory } = createLayout();
    const existing = join(target, "slack-intake");
    mkdirSync(existing);
    writeFileSync(join(existing, "marker.txt"), "keep me\n");

    const result = runInstaller(target, commandDirectory, true);

    expect(result.status).not.toBe(0);
    expect(readFileSync(join(existing, "marker.txt"), "utf8")).toBe("keep me\n");
    expect(existsSync(join(target, "meeting-intake"))).toBe(false);
    expect(existsSync(join(commandDirectory, "agentos"))).toBe(false);
  });

  it("runs the installed agentos command from the documented apply layout", () => {
    const { root, target, commandDirectory } = createLayout();
    const install = runInstaller(target, commandDirectory, true);
    expect(install.status, install.stderr).toBe(0);

    const result = spawnSync(
      join(commandDirectory, "agentos"),
      ["ingest", "--json", "-"],
      {
        cwd: root,
        env: { ...process.env, AGENTOS_DATA_DIR: join(root, "runtime") },
        input: JSON.stringify({
          source: "manual",
          source_event_id: "installed-command-smoke",
          title: "Verify installed AgentOS command",
          workflow: "general",
          payload: {},
        }),
        encoding: "utf8",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
