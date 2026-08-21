import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureRuntime } from "../src/config.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe("runtime configuration", () => {
  it("creates private AgentOS-owned Cursor roots", () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-cursor-runtime-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const runtime = ensureRuntime({ runtimeDirectory: root, secret: "test-secret" });
    expect(runtime.cursorConfigDirectory).toBe(join(root, "providers", "cursor", "config"));
    expect(runtime.cursorDataDirectory).toBe(join(root, "providers", "cursor", "data"));
    expect(statSync(runtime.cursorConfigDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(runtime.cursorDataDirectory).mode & 0o777).toBe(0o700);
  });

  it("refuses a Cursor root symlink without mutating its target", () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-cursor-runtime-"));
    const target = mkdtempSync(join(tmpdir(), "agentos-cursor-target-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => rmSync(target, { recursive: true, force: true }));
    const configDirectory = join(root, "providers", "cursor", "config");
    mkdirSync(join(root, "providers", "cursor"), { recursive: true });
    chmodSync(target, 0o755);
    symlinkSync(target, configDirectory);

    expect(() => ensureRuntime({ runtimeDirectory: root, secret: "test-secret" })).toThrow(/Cursor runtime directory must not be a symlink/);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });
});
