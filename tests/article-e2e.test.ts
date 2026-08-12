import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { articleSourceEventId, type ArticleCaptureInput } from "../src/article/capture.js";
import { ARTICLE_MANIFEST_END, ARTICLE_MANIFEST_START } from "../src/article/manifest.js";
import { ensureRuntime } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";
import { startAgentOS, type RunningAgentOS } from "../src/main.js";
import type { AgentAdapter } from "../src/runner/adapter.js";

const repositoryRoot = dirname(new URL("../package.json", import.meta.url).pathname);
const origin = "http://127.0.0.1:4310";
const installSecret = "article-e2e-install-secret";
const articleFixture = JSON.parse(
  readFileSync(new URL("./fixtures/intake/openclaw-article.json", import.meta.url), "utf8"),
) as ArticleCaptureInput;
const sourceEventId = articleSourceEventId(articleFixture);
const rawBasename = `test-article--${sourceEventId.slice("url:".length, "url:".length + 12)}.md`;
const sourcePath = `wiki/sources/${rawBasename}`;
const originalIndex = "# Index\n\nExisting knowledge.\n";
const updatedIndex = `${originalIndex}\n- [Test article](${sourcePath})\n`;
const readyFakeAdapter = {
  id: "fake" as const,
  async availability() { return { status: "ready" as const }; },
};

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function manifestAdapter(): AgentAdapter {
  return {
    ...readyFakeAdapter,
    name: "fake",
    async start() {
      return {
        status: "completed",
        artifacts: [],
        exitCode: 0,
        output: [
          "Published test article knowledge.",
          ARTICLE_MANIFEST_START,
          JSON.stringify({
            source_event_id: sourceEventId,
            summary: "Test article",
            writes: [
              {
                path: sourcePath,
                mode: "create_or_replace",
                expected_sha256: null,
                content: `# Test article\n\nRestart-safe publication is exercised by this fixture.\n\nRaw: \`../../raw/${rawBasename}\`\n`,
              },
              {
                path: "index.md",
                mode: "create_or_replace",
                expected_sha256: sha256(originalIndex),
                content: updatedIndex,
              },
            ],
            log_entry: "Published the restart-safe test article fixture.",
          }),
          ARTICLE_MANIFEST_END,
        ].join("\n"),
      };
    },
  };
}

function capture(dataDirectory: string, vaultRoot: string): string {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "capture-article", "--json", "-"],
    {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        AGENTOS_DATA_DIR: dataDirectory,
        AGENTOS_VAULT_ROOT: vaultRoot,
      },
      input: JSON.stringify(articleFixture),
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe("article pipeline end to end", () => {
  it("deduplicates capture, publishes, and preserves downloadable snapshots across restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentos-article-e2e-"));
    const runtimeDirectory = join(root, "runtime");
    const vaultRoot = join(root, "vault");
    const wikiRoot = join(vaultRoot, "Research", "karpathy-llm-wiki");
    let running: RunningAgentOS | undefined;
    let database: ReturnType<typeof openDatabase> | undefined;

    try {
      writeFile(join(wikiRoot, "AGENTS.md"), "# Wiki conventions\n\nKeep source claims cited.\n");
      writeFile(join(wikiRoot, "index.md"), originalIndex);
      writeFile(join(wikiRoot, "wiki", "overview.md"), "# Overview\n\nRestart-safe knowledge.\n");
      writeFile(join(wikiRoot, "log.md"), "# Log\n");
      writeFile(
        join(wikiRoot, "wiki", "concepts", "recovery.md"),
        "# Recovery\n\nDurable state survives process restarts.\n",
      );
      ensureRuntime({ runtimeDirectory, secret: installSecret });
      running = await startAgentOS({
        runtimeDirectory,
        secret: installSecret,
        worker: {
          adapters: [manifestAdapter()],
          article: { vaultRoot },
          pollMs: 10,
        },
      });
      database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
      let repository = new AgentRepository(database);

      const id = capture(runtimeDirectory, vaultRoot);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(capture(runtimeDirectory, vaultRoot)).toBe(id);
      expect(repository.listWorkItems()).toHaveLength(1);
      expect(repository.getWorkItem(id)?.payload).toMatchObject({
        raw_relative_path: `Research/karpathy-llm-wiki/raw/${rawBasename}`,
      });
      const cardsResponse = await fetch(`${origin}/api/work-items`, {
        headers: { authorization: `Bearer ${installSecret}` },
      });
      expect(cardsResponse.status).toBe(200);
      expect(await cardsResponse.json()).toHaveLength(1);

      await expect.poll(() => repository.getWorkItem(id)?.state, { timeout: 5_000 }).toBe("needs_review");
      const outputReview = repository.listReviews(id)[0]!;
      repository.approveReview(outputReview.id, outputReview.payloadHash);
      await expect.poll(() => repository.getWorkItem(id)?.state, { timeout: 5_000 }).toBe("completed");
      expect(readFileSync(join(wikiRoot, sourcePath), "utf8")).toContain("# Test article");
      expect(readFileSync(join(wikiRoot, "index.md"), "utf8")).toContain(sourcePath);
      expect(repository.events(id).map(({ type }) => type)).toContain("obsidian.file_published");
      expect(repository.listArtifacts(id).some(({ kind }) => kind === "obsidian.markdown")).toBe(true);
      expect(repository.listAgentInvocations(id)).toEqual([
        expect.objectContaining({
          stageKey: "execute",
          role: "executor",
          profileId: "fake",
          status: "finished",
          resultStatus: "completed",
        }),
      ]);

      await running.close();
      running = undefined;
      database.close();
      database = undefined;

      running = await startAgentOS({
        runtimeDirectory,
        secret: installSecret,
        worker: {
          adapters: [manifestAdapter()],
          article: { vaultRoot },
          pollMs: 10,
        },
      });
      database = openDatabase(join(runtimeDirectory, "agentos.sqlite"));
      repository = new AgentRepository(database);
      expect(repository.getWorkItem(id)?.state).toBe("completed");

      const detailResponse = await fetch(`${origin}/api/work-items/${id}`, {
        headers: { authorization: `Bearer ${installSecret}` },
      });
      expect(detailResponse.status).toBe(200);
      const detail = await detailResponse.json() as {
        artifacts: Array<{ id: string; kind: string; path: string }>;
      };
      const snapshots = detail.artifacts.filter(({ kind }) => kind === "obsidian.markdown");
      expect(snapshots.length).toBeGreaterThan(0);
      for (const snapshot of snapshots) {
        expect(snapshot.path).toContain(`${join(runtimeDirectory, "runs")}/`);
        const response = await fetch(`${origin}/api/artifacts/${snapshot.id}`, {
          headers: { authorization: `Bearer ${installSecret}` },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).not.toBe("");
      }
    } finally {
      database?.close();
      await running?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
