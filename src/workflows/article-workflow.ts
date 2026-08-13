import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";

import { z } from "zod";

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
  parseArticleAgentOutputForContract,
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
  resultContractVersion?: string;
  resultContractFingerprint?: string;
}

export interface CompletedArticleWorkflow {
  state: "completed" | "blocked" | "failed" | "cancelled";
  output: string;
  errorSummary?: string;
  exitCode?: number;
  provenance?: {
    readonly invocationId: string;
    readonly rawArtifactId: string;
    readonly rawOutputSha256: string;
    readonly manifestArtifactId: string;
    readonly manifestSha256: string;
  };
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
  const existing = readImmutable(path);
  if (existing !== content) {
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

const providerPromptSnapshotSchema = z.strictObject({
  workflow_pack_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  prompt: z.string(),
});

const providerPromptCommitmentSchema = z.strictObject({
  invocation_id: z.string().min(1),
  workflow_pack_contract_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export class ArticleWorkflow {
  constructor(private readonly options: {
    vaultRoot: string;
    wikiRoot: string;
    contextMaxBytes: number;
    sanitizeForPersistence?: (value: unknown) => unknown;
  }) {}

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
          resultContractVersion: preparation.resultContractVersion,
          resultContractFingerprint: preparation.resultContractFingerprint,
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
          resultContractVersion: preparation.resultContractVersion,
          resultContractFingerprint: preparation.resultContractFingerprint,
          sanitizeForPersistence: this.options.sanitizeForPersistence,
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
        ...(preparation.workflowPackContractHash === undefined ? {} : {
          workflow_pack_contract_sha256: preparation.workflowPackContractHash,
          result_contract_version: preparation.resultContractVersion,
          result_contract_sha256: preparation.resultContractFingerprint,
        }),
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
        prompt,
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
    invocationId: string,
  ): void {
    const hash = createHash("sha256").update(prompt, "utf8").digest("hex");
    const contextDirectory = join(runDirectory, "article-context");
    const directory = join(contextDirectory, "provider-prompts");
    const invocationDirectory = join(contextDirectory, "provider-prompt-invocations");
    try {
      const commitmentPath = join(invocationDirectory, `${invocationId}.json`);
      const commitment = providerPromptCommitmentSchema.parse(JSON.parse(readImmutable(commitmentPath)));
      const snapshot = providerPromptSnapshotSchema.parse(JSON.parse(
        readImmutable(join(directory, `${hash}.json`)),
      ));
      if (
        commitment.invocation_id !== invocationId
        || commitment.workflow_pack_contract_sha256 !== workflowPackContractHash
        || commitment.prompt_sha256 !== hash
        || snapshot.workflow_pack_contract_sha256 !== workflowPackContractHash
        || snapshot.prompt_sha256 !== hash
        || snapshot.prompt !== prompt
      ) {
        throw new Error("missing provider prompt snapshot");
      }
    } catch {
      throw new ArticleWorkflowBlockedError(
        "Article provider prompt snapshot is missing or does not match the recovered prompt",
      );
    }
  }

  validateFrozenProviderPrompt(
    runDirectory: string,
    workflowPackContractHash: string,
    invocationId: string,
  ): void {
    const contextDirectory = join(runDirectory, "article-context");
    try {
      const commitment = providerPromptCommitmentSchema.parse(JSON.parse(readImmutable(
        join(contextDirectory, "provider-prompt-invocations", `${invocationId}.json`),
      )));
      const snapshot = providerPromptSnapshotSchema.parse(JSON.parse(readImmutable(
        join(contextDirectory, "provider-prompts", `${commitment.prompt_sha256}.json`),
      )));
      const promptHash = createHash("sha256").update(snapshot.prompt, "utf8").digest("hex");
      if (
        commitment.invocation_id !== invocationId
        || commitment.workflow_pack_contract_sha256 !== workflowPackContractHash
        || snapshot.workflow_pack_contract_sha256 !== workflowPackContractHash
        || commitment.prompt_sha256 !== snapshot.prompt_sha256
        || promptHash !== snapshot.prompt_sha256
      ) {
        throw new Error("missing provider prompt snapshot");
      }
    } catch {
      throw new ArticleWorkflowBlockedError(
        "Article provider prompt snapshot is missing or does not match the recovered prompt",
      );
    }
  }

  complete(
    item: WorkItem,
    runDirectory: string,
    prepared: PreparedArticleWorkflow,
    result: AgentResult,
    signal: AbortSignal,
    recorder: ArticleWorkflowRecorder,
    options: {
      recover?: boolean;
      runId?: string;
      executionInvocationId?: string;
      workflowPackContractHash?: string;
      resultContractVersion?: string;
      resultContractFingerprint?: string;
    } = {},
  ): CompletedArticleWorkflow {
    if (result.status === "needs_input") {
      return {
        state: "blocked",
        output: "",
        errorSummary: result.reason,
      };
    }
    const sanitizedOutput = this.options.sanitizeForPersistence?.(result.output) ?? result.output;
    if (typeof sanitizedOutput !== "string") {
      return { state: "failed", output: "", errorSummary: "Redacted Article output must remain text" };
    }
    const safeResult = { ...result, output: sanitizedOutput } as Exclude<
      AgentResult,
      { status: "needs_input" }
    >;
    if (safeResult.status === "cancelled" || signal.aborted) {
      return {
        state: "cancelled",
        output: safeResult.output,
        errorSummary: providerError(safeResult),
        exitCode: safeResult.exitCode,
      };
    }
    if (options.recover && safeResult.status !== "completed") {
      return {
        state: safeResult.status === "unsupported" ? "blocked" : "failed",
        output: safeResult.output,
        errorSummary: providerError(safeResult),
        exitCode: safeResult.exitCode,
      };
    }
    try {
      const rawOutputPath = join(runDirectory, "final.txt");
      const rawOutputSha256 = createHash("sha256").update(safeResult.output, "utf8").digest("hex");
      writeImmutable(rawOutputPath, safeResult.output, options.recover);
      const rawArtifact = recorder.artifact({
        kind: "agent.final_text",
        path: rawOutputPath,
        metadata: {
          label: "Raw provider output",
          media_type: "text/plain",
          result_status: safeResult.status,
          exit_code: safeResult.exitCode ?? null,
          sha256: rawOutputSha256,
          output_sha256: rawOutputSha256,
          bytes: Buffer.byteLength(safeResult.output, "utf8"),
          ...(options.runId === undefined ? {} : { run_id: options.runId }),
          ...(options.executionInvocationId === undefined
            ? {}
            : { execution_invocation_id: options.executionInvocationId }),
          ...(options.workflowPackContractHash === undefined ? {} : {
            workflow_pack_contract_sha256: options.workflowPackContractHash,
            result_contract_version: options.resultContractVersion,
            result_contract_sha256: options.resultContractFingerprint,
          }),
        },
      });

      if (safeResult.status !== "completed") {
        return {
          state: safeResult.status === "unsupported" ? "blocked" : "failed",
          output: safeResult.output,
          errorSummary: providerError(safeResult),
          exitCode: safeResult.exitCode,
        };
      }

      let parsed;
      try {
        parsed = options.resultContractVersion === undefined
          ? parseArticleAgentOutput(safeResult.output, item.source_event_id, requiredSourcePath(item))
          : parseArticleAgentOutputForContract(
              options.resultContractVersion,
              options.resultContractFingerprint ?? "",
              safeResult.output,
              item.source_event_id,
              requiredSourcePath(item),
            );
      } catch (error) {
        return {
          state: "blocked",
          output: safeResult.output,
          errorSummary: errorMessage(error),
          exitCode: safeResult.exitCode,
        };
      }

      const manifestPath = join(runDirectory, "article-publication-manifest.json");
      const manifestContent = `${JSON.stringify(parsed.manifest, null, 2)}\n`;
      const manifestSha256 = createHash("sha256").update(manifestContent, "utf8").digest("hex");
      writeImmutable(
        manifestPath,
        manifestContent,
        options.recover,
      );
      const manifestArtifact = recorder.artifact({
        kind: "article.publication_manifest",
        path: manifestPath,
        metadata: {
          label: "Publication manifest",
          media_type: "application/json",
          source_event_id: parsed.manifest.source_event_id,
          bytes: Buffer.byteLength(manifestContent, "utf8"),
          sha256: manifestSha256,
          raw_artifact_id: rawArtifact.id,
          raw_output_sha256: rawOutputSha256,
          ...(options.runId === undefined ? {} : { run_id: options.runId }),
          ...(options.executionInvocationId === undefined
            ? {}
            : { execution_invocation_id: options.executionInvocationId }),
          ...(options.workflowPackContractHash === undefined ? {} : {
            workflow_pack_contract_sha256: options.workflowPackContractHash,
            result_contract_version: options.resultContractVersion,
            result_contract_sha256: options.resultContractFingerprint,
          }),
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
          exitCode: safeResult.exitCode,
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
                  publication_manifest_sha256: manifestSha256,
                  ...(options.runId === undefined ? {} : { run_id: options.runId }),
                  ...(options.executionInvocationId === undefined
                    ? {}
                    : { execution_invocation_id: options.executionInvocationId }),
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
            exitCode: safeResult.exitCode,
          };
        }
        if (error instanceof ArticlePublicationBlockedError) {
          return {
            state: "blocked",
            output: parsed.prose,
            errorSummary: error.message,
            exitCode: safeResult.exitCode,
          };
        }
        return {
          state: "failed",
          output: parsed.prose,
          errorSummary: errorMessage(error),
          exitCode: safeResult.exitCode,
        };
      }

      return {
        state: "completed",
        output: parsed.prose,
        errorSummary: providerError(safeResult),
        exitCode: safeResult.exitCode,
        ...(options.executionInvocationId === undefined
          ? {}
          : {
              provenance: {
                invocationId: options.executionInvocationId,
                rawArtifactId: rawArtifact.id,
                rawOutputSha256,
                manifestArtifactId: manifestArtifact.id,
                manifestSha256,
              },
            }),
      };
    } catch (error) {
      return {
        state: "failed",
        output: safeResult.output,
        errorSummary: errorMessage(error),
        exitCode: safeResult.exitCode,
      };
    }
  }
}
