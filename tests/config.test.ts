import { mkdtempSync, rmSync, statSync } from "node:fs";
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
});
