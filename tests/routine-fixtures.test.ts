import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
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

describe("OpenClaw article handoff", () => {
  function createOpenClawLayout() {
    const root = mkdtempSync(join(tmpdir(), "agentos-openclaw-installer-"));
    const target = join(root, "skills");
    mkdirSync(target);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return { root, target };
  }

  function runOpenClawInstaller(target: string, apply = false, extra: string[] = []) {
    return spawnSync(
      "scripts/install-openclaw-routine.sh",
      ["--target", target, ...(apply ? ["--apply"] : []), ...extra],
      { cwd: process.cwd(), encoding: "utf8" },
    );
  }

  it("defines a capture-only phone-channel skill with explicit natural-language intent", () => {
    const skill = readFileSync("routines/openclaw-article/SKILL.md", "utf8");

    expect(skill).toContain("name: agentos-article");
    expect(skill).toMatch(/existing OpenClaw phone channel/i);
    expect(skill).toMatch(/save this article|process this article/i);
    expect(skill).toMatch(/bare URL.*insufficient/i);
    expect(skill).toMatch(/readable.*Markdown/i);
    expect(skill).toContain('"capture_channel": "openclaw"');
    expect(skill).toContain('"requested_engine": "codex"');
    expect(skill.match(/agentos capture-article --json -/g)).toHaveLength(1);
    expect(skill).toMatch(/exactly once/i);
    expect(skill).toMatch(/stdin/i);
    expect(skill).toMatch(/never.*argv/i);
  });

  it("stops after submission and retries only the identical uncertain payload", () => {
    const skill = readFileSync("routines/openclaw-article/SKILL.md", "utf8");

    expect(skill).toMatch(/retry the identical (JSON )?payload/i);
    expect(skill).toMatch(/uncertain submission/i);
    expect(skill).toMatch(/capture fails[\s\S]*originating OpenClaw conversation/i);
    expect(skill).toMatch(/do not submit.*partial/i);
    expect(skill).toMatch(/do not write.*wiki[\s\S]*source[\s\S]*concept[\s\S]*index[\s\S]*log/i);
    expect(skill).toMatch(/do not post to Slack/i);
    expect(skill).toMatch(/do not create Jira/i);
    expect(skill).toMatch(/do not advance AgentOS state/i);
  });

  it("previews the one skill destination without copying", () => {
    const { target } = createOpenClawLayout();

    const result = runOpenClawInstaller(target);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `${join(process.cwd(), "routines", "openclaw-article", "SKILL.md")} -> ${join(target, "agentos-article", "SKILL.md")}`,
    );
    expect(existsSync(join(target, "agentos-article"))).toBe(false);
  });

  it("applies only the OpenClaw skill and preserves executable installer behavior", () => {
    const { target } = createOpenClawLayout();
    const configPath = join(target, "openclaw.json");
    writeFileSync(configPath, "keep-config\n");

    const result = runOpenClawInstaller(target, true);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(target, "agentos-article", "SKILL.md"), "utf8")).toBe(
      readFileSync("routines/openclaw-article/SKILL.md", "utf8"),
    );
    expect(readFileSync(configPath, "utf8")).toBe("keep-config\n");
    expect(readdirSync(target).sort()).toEqual(["agentos-article", "openclaw.json"]);
    expect(() => accessSync("scripts/install-openclaw-routine.sh", constants.X_OK)).not.toThrow();
  });

  it("requires an existing real target directory and exact arguments", () => {
    const { root, target } = createOpenClawLayout();
    const missing = join(root, "missing");
    const file = join(root, "file-target");
    const linked = join(root, "linked-target");
    writeFileSync(file, "not a directory\n");
    symlinkSync(target, linked, "dir");

    for (const result of [
      runOpenClawInstaller(missing),
      runOpenClawInstaller(file),
      runOpenClawInstaller(linked),
      runOpenClawInstaller(target, false, ["--unknown"]),
    ]) {
      expect(result.status).not.toBe(0);
    }
  });

  it("rejects a trailing-slash symlink target in dry-run and apply modes", () => {
    for (const apply of [false, true]) {
      const { root, target } = createOpenClawLayout();
      const linked = join(root, apply ? "apply-linked-target" : "dry-linked-target");
      symlinkSync(target, linked, "dir");

      const result = runOpenClawInstaller(`${linked}/`, apply);

      expect(result.status, result.stderr).not.toBe(0);
      expect(existsSync(join(target, "agentos-article"))).toBe(false);
    }
  });

  it("refuses existing file, directory, and symlink destinations without overwriting", () => {
    for (const kind of ["file", "directory", "symlink"] as const) {
      const { root, target } = createOpenClawLayout();
      const destination = join(target, "agentos-article");
      const marker = join(root, `${kind}-marker`);
      writeFileSync(marker, "keep me\n");
      if (kind === "file") writeFileSync(destination, "keep me\n");
      if (kind === "directory") {
        mkdirSync(destination);
        writeFileSync(join(destination, "marker.txt"), "keep me\n");
      }
      if (kind === "symlink") symlinkSync(marker, destination, "file");

      const result = runOpenClawInstaller(target, true);

      expect(result.status, kind).not.toBe(0);
      if (kind === "file") expect(readFileSync(destination, "utf8")).toBe("keep me\n");
      if (kind === "directory") {
        expect(readFileSync(join(destination, "marker.txt"), "utf8")).toBe("keep me\n");
      }
      if (kind === "symlink") expect(readFileSync(marker, "utf8")).toBe("keep me\n");
    }
  });
});
