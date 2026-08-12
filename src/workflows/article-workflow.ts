import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";

import {
  articlePayloadSchema,
  ArticleWorkflowBlockedError,
  buildArticleContextPack,
  loadArticleContextPack,
  type ArticleContextPack,
} from "../article/context-pack.js";
import {
  articleManifestInstructions,
  parseArticleAgentOutput,
} from "../article/manifest.js";
import {
  ArticlePublicationBlockedError,
  publishArticleManifest,
  type PublishedArticleFile,
} from "../article/publisher.js";
import { decideSideEffect } from "../core/side-effect-policy.js";
import type { WorkItem } from "../core/schema.js";
import type { ArtifactRecord, CreateArtifactInput } from "../db/repository.js";
import type { AgentResult } from "../runner/adapter.js";

export interface PreparedArticleWorkflow {
  prompt: string;
  context: ArticleContextPack;
}

export interface ArticlePreparationOptions {
  snapshot: "new" | "if_present" | "required";
  continuationPrompt?: string;
  workflowPackContractHash?: string;
}

export interface CompletedArticleWorkflow {
  state: "completed" | "blocked" | "failed" | "cancelled";
  output: string;
  errorSummary?: string;
  exitCode?: number;
}

export interface ArticleWorkflowRecorder {
  assertActive(): void;
  event(type: string, data: unknown): void;
  artifact(input: CreateArtifactInput): ArtifactRecord;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerError(result: AgentResult): string | undefined {
  const error = "error" in result ? result.error : undefined;
  const diagnostics = "diagnostics" in result ? result.diagnostics : undefined;
  const message = [error, ...(diagnostics ?? [])].filter(Boolean).join("\n");
  return message || undefined;
}

function writeImmutable(path: string, content: string, recover = false): void {
  try {
    writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(path, 0o400);
    return;
  } catch (error) {
    if (!recover || !(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  if (readImmutable(path) !== content) {
    throw new Error("Recovered immutable artifact content does not match");
  }
}

function readImmutable(path: string): string {
  let descriptor: number | undefined;
  try {
    const pathStatus = lstatSync(path);
    if (pathStatus.isSymbolicLink() || !pathStatus.isFile() || (pathStatus.mode & 0o777) !== 0o400) {
      throw new Error("Recovered immutable artifact is invalid");
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) throw new Error("Recovered immutable artifact is invalid");
    return readFileSync(descriptor, "utf8");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function requireVerifiedSnapshot(file: PublishedArticleFile): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file.snapshotPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile() || (status.mode & 0o777) !== 0o400) {
      throw new Error("invalid snapshot file");
    }
    const content = readFileSync(descriptor);
    const hash = createHash("sha256").update(content).digest("hex");
    if (content.byteLength !== file.bytes || hash !== file.sha256) {
      throw new Error("snapshot content mismatch");
    }
  } catch {
    throw new Error("Published snapshot is missing or invalid");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function requiredSourcePath(item: WorkItem): string {
  const parsed = articlePayloadSchema.safeParse(item.payload);
  if (!parsed.success) throw new ArticleWorkflowBlockedError("Article work item has an invalid payload");
  return posix.join("wiki", "sources", posix.basename(parsed.data.raw_relative_path));
}

function hasPreparedContext(runDirectory: string): boolean {
  for (const path of [
    join(runDirectory, "article-context.json"),
    join(runDirectory, "article-context"),
  ]) {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return false;
}

export class ArticleWorkflow {
  constructor(private readonly options: { vaultRoot: string; wikiRoot: string; contextMaxBytes: number }) {}

  prepare(
    item: WorkItem,
    runDirectory: string,
    recorder: ArticleWorkflowRecorder,
    preparation: ArticlePreparationOptions = { snapshot: "new" },
  ): PreparedArticleWorkflow {
    const sourcePath = requiredSourcePath(item);
    const workflowInstructions = articleManifestInstructions(item.source_event_id, sourcePath);
    const loadSnapshot = preparation.snapshot === "required"
      || preparation.snapshot === "if_present" && hasPreparedContext(runDirectory);
    const context = loadSnapshot
      ? loadArticleContextPack(item, {
          runDirectory,
          workflowInstructions,
          workflowPackContractHash: preparation.workflowPackContractHash,
          wikiRoot: this.options.wikiRoot,
          maxBytes: this.options.contextMaxBytes,
        })
      : buildArticleContextPack(item, {
          vaultRoot: this.options.vaultRoot,
          wikiRoot: this.options.wikiRoot,
          runDirectory,
          maxBytes: this.options.contextMaxBytes,
          workflowInstructions,
          workflowPackContractHash: preparation.workflowPackContractHash,
        });
    const prompt = preparation.continuationPrompt === undefined
      ? context.prompt
      : `${context.prompt}\n\n${preparation.continuationPrompt}`;
    if (Buffer.byteLength(prompt, "utf8") > this.options.contextMaxBytes) {
      throw new ArticleWorkflowBlockedError(
        `Article continuation context exceeds ${this.options.contextMaxBytes} bytes`,
      );
    }
    if (loadSnapshot) return { prompt, context };
    chmodSync(context.manifestPath, 0o400);
    recorder.artifact({
      kind: "article.context",
      path: context.manifestPath,
      metadata: {
        label: "Article context",
        media_type: "application/json",
        sha256: context.manifestSha256,
        selected_paths: context.selectedPaths,
        total_bytes: context.totalBytes,
      },
    });
    recorder.event("article.context_selected", {
      selected_paths: context.selectedPaths,
      total_bytes: context.totalBytes,
    });
    return { prompt, context };
  }

  freezeProviderPrompt(
    runDirectory: string,
    prompt: string,
    workflowPackContractHash: string,
    invocationId: string,
  ): void {
    const hash = createHash("sha256").update(prompt, "utf8").digest("hex");
    const contextDirectory = join(runDirectory, "article-context");
    const directory = join(contextDirectory, "provider-prompts");
    const invocationDirectory = join(contextDirectory, "provider-prompt-invocations");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(invocationDirectory, { recursive: true, mode: 0o700 });
    writeImmutable(
      join(directory, `${hash}.json`),
      `${JSON.stringify({
        workflow_pack_contract_sha256: workflowPackContractHash,
        prompt_sha256: hash,
      }, null, 2)}\n`,
      true,
    );
    writeImmutable(
      join(invocationDirectory, `${invocationId}.json`),
      `${JSON.stringify({
        invocation_id: invocationId,
        workflow_pack_contract_sha256: workflowPackContractHash,
        prompt_sha256: hash,
      }, null, 2)}\n`,
      true,
    );
  }

  validateProviderPrompt(
    runDirectory: string,
    prompt: string,
    workflowPackContractHash: string,
  ): void {
    const hash = createHash("sha256").update(prompt, "utf8").digest("hex");
    const contextDirectory = join(runDirectory, "article-context");
    const directory = join(contextDirectory, "provider-prompts");
    const invocationDirectory = join(contextDirectory, "provider-prompt-invocations");
    const snapshotContent = `${JSON.stringify({
      workflow_pack_contract_sha256: workflowPackContractHash,
      prompt_sha256: hash,
    }, null, 2)}\n`;
    try {
      const committed = readdirSync(invocationDirectory).some((entry) => {
        if (!entry.endsWith(".json")) return false;
        try {
          const value = JSON.parse(readImmutable(join(invocationDirectory, entry))) as Record<string, unknown>;
          return value.workflow_pack_contract_sha256 === workflowPackContractHash
            && value.prompt_sha256 === hash;
        } catch {
          return false;
        }
      });
      if (!committed || readImmutable(join(directory, `${hash}.json`)) !== snapshotContent) {
        throw new Error("missing provider prompt snapshot");
      }
    } catch {
      throw new ArticleWorkflowBlockedError(
        "Article provider prompt snapshot is missing or does not match the recovered prompt",
      );
    }
  }

  hasProviderPromptSnapshot(runDirectory: string): boolean {
    for (const directory of [
      join(runDirectory, "article-context", "provider-prompts"),
      join(runDirectory, "article-context", "provider-prompt-invocations"),
    ]) {
      try {
        const status = lstatSync(directory);
        if (status.isSymbolicLink() || !status.isDirectory()) {
          throw new ArticleWorkflowBlockedError("Article provider prompt snapshot is invalid");
        }
        return true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    return false;
  }

  complete(
    item: WorkItem,
    runDirectory: string,
    prepared: PreparedArticleWorkflow,
    result: AgentResult,
    signal: AbortSignal,
    recorder: ArticleWorkflowRecorder,
    options: { recover?: boolean } = {},
  ): CompletedArticleWorkflow {
    if (result.status === "needs_input") {
      return {
        state: "blocked",
        output: "",
        errorSummary: result.reason,
      };
    }
    if (result.status === "cancelled" || signal.aborted) {
      return {
        state: "cancelled",
        output: result.output,
        errorSummary: providerError(result),
        exitCode: result.exitCode,
      };
    }
    try {
      const rawOutputPath = join(runDirectory, "final.txt");
      writeImmutable(rawOutputPath, result.output, options.recover);
      recorder.artifact({
        kind: "agent.final_text",
        path: rawOutputPath,
        metadata: {
          label: "Raw provider output",
          media_type: "text/plain",
          result_status: result.status,
          exit_code: result.exitCode ?? null,
          sha256: createHash("sha256").update(result.output, "utf8").digest("hex"),
          bytes: Buffer.byteLength(result.output, "utf8"),
        },
      });

      if (result.status !== "completed") {
        return {
          state: result.status === "unsupported" ? "blocked" : "failed",
          output: result.output,
          errorSummary: providerError(result),
          exitCode: result.exitCode,
        };
      }

      let parsed;
      try {
        parsed = parseArticleAgentOutput(
          result.output,
          item.source_event_id,
          requiredSourcePath(item),
        );
      } catch (error) {
        return {
          state: "blocked",
          output: result.output,
          errorSummary: errorMessage(error),
          exitCode: result.exitCode,
        };
      }

      const manifestPath = join(runDirectory, "article-publication-manifest.json");
      writeImmutable(
        manifestPath,
        `${JSON.stringify(parsed.manifest, null, 2)}\n`,
        options.recover,
      );
      recorder.artifact({
        kind: "article.publication_manifest",
        path: manifestPath,
        metadata: {
          label: "Publication manifest",
          media_type: "application/json",
          source_event_id: parsed.manifest.source_event_id,
        },
      });
      recorder.event("article.manifest_validated", {
        source_event_id: parsed.manifest.source_event_id,
        write_paths: parsed.manifest.writes.map((write) => write.path),
      });

      const decision = decideSideEffect({
        kind: "obsidian.publish",
        project: item.project,
        workflow: item.workflow,
      });
      if (decision.approval !== "automatic") {
        return {
          state: "blocked",
          output: parsed.prose,
          errorSummary: "Article publication requires review for this project or workflow",
          exitCode: result.exitCode,
        };
      }

      try {
        publishArticleManifest(
          parsed.manifest,
          { hashes: prepared.context.hashes },
          {
            vaultRoot: this.options.vaultRoot,
            wikiRoot: this.options.wikiRoot,
            runDirectory,
            signal,
            assertActive: () => recorder.assertActive(),
            onEvent: (type, data) => recorder.event(type, data),
            onPublished: (file: PublishedArticleFile) => {
              requireVerifiedSnapshot(file);
              recorder.artifact({
                kind: "obsidian.markdown",
                path: file.snapshotPath,
                metadata: {
                  label: file.vaultRelativePath,
                  media_type: "text/markdown",
                  vault_relative_path: file.vaultRelativePath,
                  sha256: file.sha256,
                  bytes: file.bytes,
                  outcome: file.outcome,
                },
              });
            },
          },
        );
      } catch (error) {
        if (signal.aborted) {
          return {
            state: "cancelled",
            output: parsed.prose,
            errorSummary: "Article publication was aborted",
            exitCode: result.exitCode,
          };
        }
        if (error instanceof ArticlePublicationBlockedError) {
          return {
            state: "blocked",
            output: parsed.prose,
            errorSummary: error.message,
            exitCode: result.exitCode,
          };
        }
        return {
          state: "failed",
          output: parsed.prose,
          errorSummary: errorMessage(error),
          exitCode: result.exitCode,
        };
      }

      return {
        state: "completed",
        output: parsed.prose,
        errorSummary: providerError(result),
        exitCode: result.exitCode,
      };
    } catch (error) {
      return {
        state: "failed",
        output: result.output,
        errorSummary: errorMessage(error),
        exitCode: result.exitCode,
      };
    }
  }
}
