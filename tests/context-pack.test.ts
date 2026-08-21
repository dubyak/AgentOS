import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { WorkItem } from "../src/core/schema.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository, type HumanGateRecord } from "../src/db/repository.js";
import {
  buildInvocationContext,
  type InvocationContextInput,
} from "../src/runner/context-pack.js";
import {
  collectInvocationWorkspaceArtifacts,
  prepareInvocationPackage,
  verifyInvocationPackage,
} from "../src/runner/invocation-package.js";

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function researchItem(instructions = "Compare this harness"): WorkItem {
  return {
    id: "work-item-1",
    source: "test",
    source_event_id: "research-context",
    title: "Compare agent harnesses",
    workflow: "research",
    payload: { instructions },
    requested_engine: "fake",
    classification: "internal",
    project: "AgentOS",
    state: "running",
    created_at: "2026-08-09T12:00:00.000Z",
    updated_at: "2026-08-09T12:05:00.000Z",
  };
}

function answeredGate(
  round: number,
  overrides: Partial<HumanGateRecord> = {},
): HumanGateRecord {
  return {
    id: `gate-${round}`,
    workItemId: "work-item-1",
    runId: "run-1",
    stageKey: "execute",
    kind: "input",
    status: "responded",
    round,
    limitSnapshot: 3,
    requestHash: `sha256:${String(round).padStart(64, "0")}`,
    request: {
      questions: [{ id: "project", prompt: "Which harness?" }],
      reason: "The target changes the comparison.",
      suggestedAssumptions: [],
    },
    response: { response: "AgentOS" },
    requestedAt: "2026-08-09T12:01:00.000Z",
    resolvedAt: "2026-08-09T12:02:00.000Z",
    ...overrides,
  };
}

function contextInput(overrides: Partial<InvocationContextInput> = {}): InvocationContextInput {
  return {
    workItem: researchItem(),
    humanGates: [answeredGate(1)],
    currentObjective: "Continue the interrupted execution stage.",
    ...overrides,
  };
}

describe("buildInvocationContext", () => {
  it("builds the exact persisted continuation prompt", () => {
    expect(buildInvocationContext(contextInput())).toBe(`# AgentOS invocation context
## Work item
Title: Compare agent harnesses
Workflow: research
Classification: internal
Selected project: AgentOS
## Original instructions
Compare this harness
## Human interaction history
### Clarification 1
Reason: The target changes the comparison.
Question project: Which harness?
Response: AgentOS
## Current objective
Continue the interrupted execution stage.
## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"<final output>","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("produces identical UTF-8 bytes for identical persisted input", () => {
    const input = contextInput();

    const first = Buffer.from(buildInvocationContext(input));
    const second = Buffer.from(buildInvocationContext(input));

    expect(second.equals(first)).toBe(true);
  });

  it("orders every answered clarification by numeric round", () => {
    const prompt = buildInvocationContext(contextInput({
      humanGates: [
        answeredGate(10, {
          request: {
            questions: [{ id: "tenth", prompt: "Tenth question?" }],
            reason: "Tenth reason.",
            suggestedAssumptions: [],
          },
          response: { response: "Tenth response" },
        }),
        answeredGate(2, {
          request: {
            questions: [{ id: "second", prompt: "Second question?" }],
            reason: "Second reason.",
            suggestedAssumptions: [],
          },
          response: { response: "Second response" },
        }),
        answeredGate(1),
      ],
    }));

    expect(prompt.indexOf("### Clarification 1")).toBeLessThan(prompt.indexOf("### Clarification 2"));
    expect(prompt.indexOf("### Clarification 2")).toBeLessThan(prompt.indexOf("### Clarification 10"));
    expect(prompt).toContain("Question tenth: Tenth question?\nResponse: Tenth response");
  });

  it("always includes the required result contract when there is no gate history", () => {
    const prompt = buildInvocationContext(contextInput({ humanGates: [] }));

    expect(prompt).toContain(`## Required result envelope
Return exactly one JSON object and no surrounding prose.
For completion: {"status":"completed","output":"<final output>","artifacts":[]}
For blocking input: {"status":"needs_input","questions":[{"id":"<id>","prompt":"<question>"}],"reason":"<why input is required>","suggested_assumptions":[]}
For failure: {"status":"failed","error":"<error>","retryable":false}`);
  });

  it("does not serialize raw Research project files or sources as original instructions", () => {
    const prompt = buildInvocationContext(contextInput({
      workItem: {
        ...researchItem(),
        payload: {
          project_files: [{ path: "notes.md", content: "intake-only-project-bytes" }],
          sources: [{
            url: "https://intake-only.example/source",
            title: "Intake-only source",
            excerpt: "intake-only-excerpt-bytes",
          }],
        },
      },
    }));

    expect(prompt).toContain("## Original instructions\nNo additional instructions were supplied.");
    expect(prompt).not.toContain("project_files");
    expect(prompt).not.toContain("intake-only-project-bytes");
    expect(prompt).not.toContain("https://intake-only.example/source");
    expect(prompt).not.toContain("intake-only-excerpt-bytes");
  });

  it("does not restore values already redacted at the repository boundary", () => {
    const database = openDatabase(":memory:");
    try {
      const repository = new AgentRepository(database, {
        sensitiveValues: ["installation-secret"],
      });
      const redactedInput = repository.sanitizeForPersistence(contextInput({
        workItem: {
          ...researchItem("installation-secret"),
          title: "installation-secret",
          project: "installation-secret",
        },
        humanGates: [answeredGate(1, {
          request: {
            questions: [{ id: "project", prompt: "Which installation-secret?" }],
            reason: "installation-secret",
            suggestedAssumptions: [],
          },
          response: { response: "installation-secret" },
        })],
      })) as unknown as InvocationContextInput;

      const prompt = buildInvocationContext(redactedInput);

      expect(prompt).not.toContain("installation-secret");
      expect(prompt).toContain("[REDACTED]");
    } finally {
      database.close();
    }
  });

  it("rejects required context above the 160000-byte hard limit", () => {
    const input = contextInput({
      workItem: researchItem("x".repeat(160_000)),
    });

    expect(() => buildInvocationContext(input)).toThrow(
      "Invocation context exceeds 160000 bytes",
    );
  });

  it("redacts sensitive values before deterministic context is assembled", () => {
    const prompt = buildInvocationContext(contextInput({
      workItem: researchItem("installation-secret"),
      humanGates: [answeredGate(1, {
        response: { response: "installation-secret" },
      })],
      sensitiveValues: ["installation-secret"],
    }));

    expect(prompt).not.toContain("installation-secret");
    expect(prompt).toContain("[REDACTED]");
  });
});

describe("Cursor invocation packages", () => {
  it("persists an immutable manifest with exact prompt and skill provenance", () => {
    const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invocation-package-"));
    try {
      const prepared = prepareInvocationPackage({
        runDirectory,
        invocationId: "invocation-1",
        prompt: "bounded prompt",
        workflowId: "strategy",
        workflowVersion: "1.0.0",
        packContractSha256: "a".repeat(64),
        resultContractSha256: "b".repeat(64),
        selectedSkills: [{
          id: "strategy",
          version: "1.0.0",
          instructions: "Produce a strategy memo.",
        }],
        selectedPreferences: [],
        approvalConstraints: ["review before external action"],
      });

      expect(prepared.manifest).toMatchObject({
        manifest_version: 1,
        invocation_id: "invocation-1",
        prompt: "bounded prompt",
        prompt_sha256: sha256("bounded prompt"),
        pack_contract_sha256: "a".repeat(64),
        result_contract_sha256: "b".repeat(64),
        preference_hashes: [],
        skill_hashes: [{
          id: "strategy",
          version: "1.0.0",
          sha256: sha256("Produce a strategy memo."),
          asset_hashes: [],
        }],
      });
      const stored = readFileSync(prepared.manifestPath);
      expect(sha256(stored)).toBe(prepared.manifestSha256);
      expect(stored.byteLength).toBe(prepared.storedBytes);
      expect(statSync(prepared.manifestPath).mode & 0o777).toBe(0o400);
    } finally {
      rmSync(runDirectory, { recursive: true, force: true });
    }
  });

  it("copies only valid UTF-8 workspace output into read-only run artifacts", () => {
    const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invocation-artifacts-"));
    try {
      const prepared = prepareInvocationPackage({
        runDirectory,
        invocationId: "invocation-1",
        prompt: "bounded prompt",
        workflowId: "general",
        workflowVersion: "1.1.0",
        selectedSkills: [],
        selectedPreferences: [],
      });
      const output = "Reviewable output.\n";
      writeFileSync(join(prepared.workspacePath, "result.md"), output);

      const artifacts = collectInvocationWorkspaceArtifacts({
        runDirectory,
        invocationId: "invocation-1",
        workspacePath: prepared.workspacePath,
        sanitizeForPersistence: (value) => value,
      });

      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        kind: "agent.workspace_file",
        metadata: {
          invocation_id: "invocation-1",
          relative_path: "result.md",
          bytes: Buffer.byteLength(output),
          sha256: sha256(output),
        },
      });
      expect(readFileSync(artifacts[0]!.path, "utf8")).toBe(output);
      expect(statSync(artifacts[0]!.path).mode & 0o777).toBe(0o400);
    } finally {
      rmSync(runDirectory, { recursive: true, force: true });
    }
  });

  it.each([
    ["symlinks", (workspace: string, outside: string) => symlinkSync(outside, join(workspace, "result.md"))],
    ["special files", (workspace: string) => execFileSync("mkfifo", [join(workspace, "result.txt")])],
    ["oversized files", (workspace: string) => writeFileSync(join(workspace, "result.txt"), Buffer.alloc(1_048_577, 0x61))],
    ["invalid UTF-8", (workspace: string) => writeFileSync(join(workspace, "result.txt"), Buffer.from([0xc3, 0x28]))],
    ["credential-like content", (workspace: string) => writeFileSync(join(workspace, "result.txt"), "token=ghp_workspace_secret")],
  ] as const)("rejects %s instead of persisting workspace output", (_label, arrange) => {
    const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invalid-invocation-artifact-"));
    const outside = join(runDirectory, "outside.md");
    try {
      writeFileSync(outside, "outside");
      const prepared = prepareInvocationPackage({
        runDirectory,
        invocationId: "invocation-1",
        prompt: "bounded prompt",
        workflowId: "general",
        workflowVersion: "1.1.0",
        selectedSkills: [],
        selectedPreferences: [],
      });
      arrange(prepared.workspacePath, outside);

      expect(() => collectInvocationWorkspaceArtifacts({
        runDirectory,
        invocationId: "invocation-1",
        workspacePath: prepared.workspacePath,
        sanitizeForPersistence: (value) => {
          if (typeof value === "string" && value.includes("ghp_")) return "[REDACTED]";
          return value;
        },
      })).toThrow();
    } finally {
      rmSync(runDirectory, { recursive: true, force: true });
    }
  });

  it("rejects a workspace root that escapes through a symlink", () => {
    const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invocation-root-escape-"));
    try {
      const workspace = join(runDirectory, "physical-workspace");
      mkdirSync(workspace);
      writeFileSync(join(workspace, "result.md"), "output");
      const escaped = join(runDirectory, "escaped-workspace");
      symlinkSync(workspace, escaped);

      expect(() => collectInvocationWorkspaceArtifacts({
        runDirectory,
        invocationId: "invocation-1",
        workspacePath: escaped,
        sanitizeForPersistence: (value) => value,
      })).toThrow("does not match its invocation");
    } finally {
      rmSync(runDirectory, { recursive: true, force: true });
    }
  });

  it.each(["outside", "wrong-invocation"] as const)(
    "rejects a normal physical %s workspace instead of collecting it",
    (kind) => {
      const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invocation-wrong-root-"));
      try {
        const prepared = prepareInvocationPackage({
          runDirectory,
          invocationId: "invocation-1",
          prompt: "bounded prompt",
          workflowId: "general",
          workflowVersion: "1.1.0",
          selectedSkills: [],
          selectedPreferences: [],
        });
        const wrongWorkspace = kind === "outside"
          ? join(runDirectory, "ordinary-workspace")
          : prepareInvocationPackage({
              runDirectory,
              invocationId: "invocation-2",
              prompt: "another prompt",
              workflowId: "general",
              workflowVersion: "1.1.0",
              selectedSkills: [],
              selectedPreferences: [],
            }).workspacePath;
        if (kind === "outside") mkdirSync(wrongWorkspace);
        writeFileSync(join(wrongWorkspace, "result.md"), "output");

        expect(() => collectInvocationWorkspaceArtifacts({
          runDirectory,
          invocationId: "invocation-1",
          workspacePath: wrongWorkspace,
          sanitizeForPersistence: (value) => value,
        })).toThrow("does not match its invocation");
        expect(() => verifyInvocationPackage(prepared)).not.toThrow();
      } finally {
        rmSync(runDirectory, { recursive: true, force: true });
      }
    },
  );

  it("rejects aggregate output above four MiB before copying any artifact", () => {
    const runDirectory = mkdtempSync(join(tmpdir(), "agentos-invocation-total-limit-"));
    try {
      const prepared = prepareInvocationPackage({
        runDirectory,
        invocationId: "invocation-1",
        prompt: "bounded prompt",
        workflowId: "general",
        workflowVersion: "1.1.0",
        selectedSkills: [],
        selectedPreferences: [],
      });
      for (let index = 0; index < 5; index += 1) {
        writeFileSync(join(prepared.workspacePath, `result-${index}.txt`), Buffer.alloc(900_000, 0x61));
      }

      expect(() => collectInvocationWorkspaceArtifacts({
        runDirectory,
        invocationId: "invocation-1",
        workspacePath: prepared.workspacePath,
        sanitizeForPersistence: (value) => value,
      })).toThrow("aggregate");
    } finally {
      chmodSync(runDirectory, 0o700);
      rmSync(runDirectory, { recursive: true, force: true });
    }
  });
});
