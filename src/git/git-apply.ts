import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import type {
  AgentRepository,
  ArtifactRecord,
  GitApplyDatabaseSnapshot,
  ReviewRecord,
} from "../db/repository.js";
import { workflowPackForDefinition } from "../workflows/pack.js";
import { parseWorkflowPackResultArtifact } from "../workflows/pack-result.js";
import { CodingWorktree } from "./coding-worktree.js";
import {
  GitCommandRunner,
  type GitCommandBufferResult,
  type GitCommandOptions,
  type GitCommandResult,
} from "./command.js";
import type { GitApplyPayload, RepositoryCatalogEntry } from "./contracts.js";
import { RepositoryInspector } from "./repository-inspector.js";

const evidenceMetadataSchema = z.object({
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
}).passthrough();

const resultMetadataSchema = evidenceMetadataSchema.extend({
  output_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  run_id: z.string(),
  execution_invocation_id: z.string(),
  pack_contract_sha256: z.string(),
  result_contract_version: z.string(),
  result_contract_sha256: z.string(),
});

const indexLockProofSchema = z.object({
  version: z.literal(1),
  review_id: z.string(),
  payload_hash: z.string(),
  claim_token_sha256: z.string(),
  repository_identity: z.string(),
  target_branch: z.string(),
  base_commit: z.string(),
  result_commit: z.string(),
  index_sha256: z.string(),
});

const checkpointPhaseSchema = z.object({
  version: z.literal(1),
  review_id: z.string(),
  payload_hash: z.string(),
  phase: z.enum(["refreshed", "materialized", "installed"]),
  index_sha256: z.string(),
});

const referenceTransactionHook = `#!/bin/sh
expected_old=$(git config --get agentos.expectedOld) || exit 1
expected_new=$(git config --get agentos.expectedNew) || exit 1
expected_ref=$(git config --get agentos.expectedRef) || exit 1
marker=$(git config --get agentos.marker) || exit 1
while IFS=' ' read -r old new ref; do
  case "$ref" in
    refs/heads/*)
      if [ "$old" != "$expected_old" ] || [ "$new" != "$expected_new" ] || [ "$ref" != "$expected_ref" ]; then
        echo "AgentOS rejected an unexpected branch transaction" >&2
        exit 1
      fi
      [ "$1" != committed ] || printf 'accepted\n' > "$marker"
      ;;
  esac
done
`;

function sha256(value: Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function readPhysical(path: string): { bytes: Buffer; mode: number } {
  let descriptor: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("Git apply file is not physical");
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const status = fstatSync(descriptor);
    if (!status.isFile()) throw new Error("Git apply file is not physical");
    return { bytes: readFileSync(descriptor), mode: status.mode & 0o777 };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readImmutable(path: string): Buffer {
  const file = readPhysical(path);
  if (file.mode !== 0o400) throw new Error("Git apply artifact is not immutable");
  return file.bytes;
}

function nullFields(output: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < output.length; index += 1) {
    if (output[index] !== 0) continue;
    if (index > start) fields.push(output.subarray(start, index));
    start = index + 1;
  }
  if (start < output.length) fields.push(output.subarray(start));
  return fields;
}

class HooklessGitCommandRunner extends GitCommandRunner {
  constructor(private readonly delegate: GitCommandRunner) {
    super();
  }

  override run(
    cwd: string,
    args: readonly string[],
    options: GitCommandOptions = {},
  ): Promise<GitCommandResult> {
    return this.delegate.run(cwd, [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args,
    ], this.safeOptions(options));
  }

  override runBuffer(
    cwd: string,
    args: readonly string[],
    options: GitCommandOptions = {},
  ): Promise<GitCommandBufferResult> {
    return this.delegate.runBuffer(
      cwd,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      this.safeOptions(options),
    );
  }

  private safeOptions(options: GitCommandOptions): GitCommandOptions {
    const env = { ...(options.env ?? process.env) };
    delete env.GIT_EXTERNAL_DIFF;
    delete env.GIT_DIFF_OPTS;
    return { ...options, env };
  }
}

function hooklessGit(git: GitCommandRunner): GitCommandRunner {
  return git instanceof HooklessGitCommandRunner ? git : new HooklessGitCommandRunner(git);
}

export interface GitApplyBindingValidationInput {
  reviewId: string;
  payloadHash: string;
  claimToken: string;
  mutationStarted: boolean;
  primary: "base" | "result" | "checkpoint";
}

export interface ValidatedGitApplyBinding {
  review: ReviewRecord & { runId: string };
  payload: GitApplyPayload;
  registered: RepositoryCatalogEntry;
  databaseSnapshot: GitApplyDatabaseSnapshot;
}

function indexLockProof(
  validated: ValidatedGitApplyBinding,
  claimToken: string,
  indexBytes: Buffer,
) {
  return {
    version: 1 as const,
    review_id: validated.review.id,
    payload_hash: validated.review.payloadHash,
    claim_token_sha256: sha256(Buffer.from(claimToken)),
    repository_identity: validated.payload.repository_identity,
    target_branch: validated.payload.target_branch,
    base_commit: validated.payload.base_commit,
    result_commit: validated.payload.result_commit,
    index_sha256: sha256(indexBytes),
  };
}

function checkpointPhase(
  validated: ValidatedGitApplyBinding,
  phase: "refreshed" | "materialized" | "installed",
  indexBytes: Buffer,
) {
  return {
    version: 1 as const,
    review_id: validated.review.id,
    payload_hash: validated.review.payloadHash,
    phase,
    index_sha256: sha256(indexBytes),
  };
}

function writeImmutableJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx", mode: 0o400 });
}

function proofMatches(
  proof: z.infer<typeof indexLockProofSchema>,
  validated: ValidatedGitApplyBinding,
  claimToken: string,
): boolean {
  const expected = indexLockProof(validated, claimToken, Buffer.alloc(0));
  return proof.version === expected.version
    && proof.review_id === expected.review_id
    && proof.payload_hash === expected.payload_hash
    && proof.claim_token_sha256 === expected.claim_token_sha256
    && proof.repository_identity === expected.repository_identity
    && proof.target_branch === expected.target_branch
    && proof.base_commit === expected.base_commit
    && proof.result_commit === expected.result_commit;
}

function removeCheckpoint(proofPath: string): void {
  for (const suffix of [".refreshed", ".materialized", ".installed", ""]) {
    rmSync(`${proofPath}${suffix}`, { force: true });
  }
}

async function gitIndexPath(git: GitCommandRunner, repositoryPath: string): Promise<string> {
  return (await git.run(repositoryPath, [
    "rev-parse", "--path-format=absolute", "--git-path", "index",
  ])).stdout.trim();
}

async function treeForIndex(
  git: GitCommandRunner,
  repositoryPath: string,
  indexBytes: Buffer,
): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "agentos-git-index-check-"));
  const index = join(directory, "index");
  try {
    writeFileSync(index, indexBytes, { flag: "wx", mode: 0o600 });
    return (await git.run(repositoryPath, ["write-tree"], {
      env: { ...process.env, GIT_INDEX_FILE: index },
    })).stdout.trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function synchronizePrimaryCheckout(
  git: GitCommandRunner,
  validated: ValidatedGitApplyBinding,
  indexPath: string,
  indexLock: string,
  proofPath: string,
  claimToken: string,
): Promise<void> {
  const repositoryPath = validated.registered.canonicalPath;
  const proof = indexLockProofSchema.parse(JSON.parse(readImmutable(proofPath).toString("utf8")));
  if (!proofMatches(proof, validated, claimToken)) {
    throw new Error("Git apply recovery index lock proof changed");
  }
  const [branch, head, target, baseTree, resultTree, untracked] = await Promise.all([
    git.run(repositoryPath, ["symbolic-ref", "--short", "HEAD"]),
    git.run(repositoryPath, ["rev-parse", "HEAD"]),
    git.run(repositoryPath, ["rev-parse", `refs/heads/${validated.payload.target_branch}`]),
    git.run(repositoryPath, ["rev-parse", `${validated.payload.base_commit}^{tree}`]),
    git.run(repositoryPath, ["rev-parse", `${validated.payload.result_commit}^{tree}`]),
    git.run(repositoryPath, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  if (
    branch.stdout.trim() !== validated.payload.target_branch
    || head.stdout.trim() !== validated.payload.result_commit
    || target.stdout.trim() !== validated.payload.result_commit
    || untracked.stdout.length !== 0
  ) {
    throw new Error("Git apply primary checkout changed before synchronization");
  }

  const indexBytes = readPhysical(indexPath).bytes;
  const indexTree = await treeForIndex(git, repositoryPath, indexBytes);
  const lockBytes = existsSync(indexLock) ? readPhysical(indexLock).bytes : undefined;
  const lockTree = lockBytes === undefined
    ? undefined
    : await treeForIndex(git, repositoryPath, lockBytes);
  const [baseWorktree, resultWorktree] = await Promise.all([
    git.run(repositoryPath, [
      "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
      "--name-only", validated.payload.base_commit, "--",
    ]),
    git.run(repositoryPath, [
      "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
      "--name-only", validated.payload.result_commit, "--",
    ]),
  ]);
  const phase = (name: "refreshed" | "materialized" | "installed", bytes: Buffer) => {
    const path = `${proofPath}.${name}`;
    const expected = checkpointPhase(validated, name, bytes);
    if (!existsSync(path)) {
      writeImmutableJson(path, expected);
      return;
    }
    const actual = checkpointPhaseSchema.parse(JSON.parse(readImmutable(path).toString("utf8")));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`Git apply ${name} checkpoint changed`);
    }
  };
  const assertTargetStillCheckedOut = async () => {
    const [currentBranch, currentHead, currentTarget] = await Promise.all([
      git.run(repositoryPath, ["symbolic-ref", "--short", "HEAD"]),
      git.run(repositoryPath, ["rev-parse", "HEAD"]),
      git.run(repositoryPath, ["rev-parse", `refs/heads/${validated.payload.target_branch}`]),
    ]);
    if (
      currentBranch.stdout.trim() !== validated.payload.target_branch
      || currentHead.stdout.trim() !== validated.payload.result_commit
      || currentTarget.stdout.trim() !== validated.payload.result_commit
    ) {
      throw new Error("Git apply primary checkout changed before index installation");
    }
  };

  if (
    indexTree === resultTree.stdout.trim()
    && resultWorktree.stdout.length === 0
    && lockBytes === undefined
  ) {
    const materializedPath = `${proofPath}.materialized`;
    if (!existsSync(materializedPath)) throw new Error("Git apply materialized checkpoint is missing");
    const materialized = checkpointPhaseSchema.parse(
      JSON.parse(readImmutable(materializedPath).toString("utf8")),
    );
    const expectedMaterialized = checkpointPhase(validated, "materialized", indexBytes);
    if (JSON.stringify(materialized) !== JSON.stringify(expectedMaterialized)) {
      throw new Error("Git apply materialized checkpoint changed");
    }
    phase("installed", indexBytes);
    return;
  }

  if (
    indexTree === baseTree.stdout.trim()
    && sha256(indexBytes) === proof.index_sha256
    && lockTree === resultTree.stdout.trim()
    && resultWorktree.stdout.length === 0
    && lockBytes !== undefined
  ) {
    phase("materialized", lockBytes);
    await assertTargetStillCheckedOut();
    renameSync(indexLock, indexPath);
    phase("installed", readPhysical(indexPath).bytes);
    return;
  }

  if (
    indexTree !== baseTree.stdout.trim()
    || sha256(indexBytes) !== proof.index_sha256
    || lockTree !== baseTree.stdout.trim()
    || baseWorktree.stdout.length !== 0
    || lockBytes === undefined
  ) {
    throw new Error("Git apply interrupted checkout state changed");
  }
  const env = { ...process.env, GIT_INDEX_FILE: indexLock, GIT_WORK_TREE: repositoryPath };
  const refreshedPath = `${proofPath}.refreshed`;
  if (existsSync(refreshedPath)) {
    phase("refreshed", lockBytes);
  } else {
    await git.run(repositoryPath, ["update-index", "--refresh"], { env });
    phase("refreshed", readPhysical(indexLock).bytes);
  }
  await git.run(repositoryPath, [
    "read-tree", "-m", "-u", validated.payload.base_commit, validated.payload.result_commit,
  ], { env });
  phase("materialized", readPhysical(indexLock).bytes);
  await assertTargetStillCheckedOut();
  renameSync(indexLock, indexPath);
  phase("installed", readPhysical(indexPath).bytes);
}

export class GitApplyBindingValidator {
  private readonly inspector: RepositoryInspector;
  private readonly git: GitCommandRunner;

  constructor(
    private readonly repository: AgentRepository,
    git = new GitCommandRunner(),
  ) {
    this.git = hooklessGit(git);
    this.inspector = new RepositoryInspector(this.git);
  }

  async validate(input: GitApplyBindingValidationInput): Promise<ValidatedGitApplyBinding> {
    const { review, payload, databaseSnapshot } = this.repository.requireGitApplyRecoveryClaim(
      input.reviewId,
      input.payloadHash,
      input.claimToken,
      input.mutationStarted,
    );
    const runId = review.runId;
    const workspace = this.repository.getCodingWorkspaceByRun(runId);
    if (
      workspace === undefined
      || workspace.workItemId !== review.workItemId
      || workspace.repositoryId !== payload.repository_id
      || workspace.repositoryIdentity !== payload.repository_identity
      || workspace.baseRef !== payload.base_ref
      || workspace.baseCommit !== payload.base_commit
      || workspace.resultCommit !== payload.result_commit
      || workspace.targetBranch !== payload.target_branch
      || workspace.worktreePath !== payload.worktree_path
      || workspace.diffSha256 !== payload.diff_sha256
      || workspace.testEvidenceSha256 !== payload.test_evidence_sha256
      || workspace.status !== "review_pending"
      || workspace.branchName !== `agentos/${runId}`
    ) {
      throw new Error("Git apply payload does not match the coding workspace");
    }
    const registered = this.repository.getRegisteredRepository(payload.repository_id);
    if (
      registered === undefined
      || registered.repositoryIdentity !== payload.repository_identity
      || registered.targetBranch !== payload.target_branch
    ) {
      throw new Error("Git apply repository catalog binding changed");
    }
    await this.inspector.assertCurrent(registered);
    const worktreeStatus = lstatSync(payload.worktree_path);
    if (
      !worktreeStatus.isDirectory()
      || worktreeStatus.isSymbolicLink()
      || realpathSync(payload.worktree_path) !== payload.worktree_path
    ) {
      throw new Error("Git apply worktree path changed");
    }
    await this.assertNoSubmodules(
      registered.canonicalPath,
      payload.worktree_path,
      payload.base_commit,
      payload.result_commit,
    );
    await this.assertNoExternalFilters(registered.canonicalPath, payload.base_commit, payload.result_commit);

    const run = this.repository.listRuns(review.workItemId).find(({ id }) => id === runId);
    const reviewStage = this.repository.listRunStages(runId).find(({ stageKey }) => stageKey === "review");
    const pack = run === undefined ? undefined : workflowPackForDefinition(run.workflowId, run.workflowVersion);
    if (
      run?.workItemId !== review.workItemId
      || run === undefined
      || reviewStage?.status !== (run.yolo ? "skipped" : "waiting_for_human")
      || pack?.workflowId !== "coding"
      || pack.definitionVersion !== "4.0.0"
      || payload.pack_contract_sha256 !== pack.contractHash
      || payload.workflow_pack_result.pack_contract_sha256 !== pack.contractHash
      || payload.workflow_pack_result.result_contract_version !== pack.resultContractVersion
      || payload.workflow_pack_result.result_contract_sha256 !== pack.resultContractFingerprint
      || payload.invocation_id !== payload.workflow_pack_result.invocation_id
    ) {
      throw new Error("Git apply workflow pack contract changed");
    }
    const invocation = this.repository.listAgentInvocations(review.workItemId, runId)
      .find(({ id }) => id === payload.invocation_id);
    if (
      invocation?.stageKey !== "execute"
      || invocation.role !== "executor"
      || invocation.status !== "finished"
      || invocation.resultStatus !== "completed"
      || invocation.result?.status !== "completed"
      || createHash("sha256").update(invocation.result.output).digest("hex")
        !== payload.workflow_pack_result.output_sha256
    ) {
      throw new Error("Git apply invocation binding changed");
    }

    const artifacts = this.repository.listArtifacts(review.workItemId)
      .filter(({ runId: artifactRunId }) => artifactRunId === runId);
    const diff = this.readEvidence(
      artifacts,
      "git.diff",
      join(dirname(payload.worktree_path), "git.diff"),
      payload.diff_sha256,
    );
    this.readEvidence(
      artifacts,
      "git.tests",
      join(dirname(payload.worktree_path), "git.tests"),
      payload.test_evidence_sha256,
    );
    const resultArtifact = this.onlyArtifact(artifacts, pack.resultArtifactKind);
    const resultMetadata = resultMetadataSchema.parse(resultArtifact.metadata);
    const resultBytes = readImmutable(resultArtifact.path);
    if (
      realpathSync(resultArtifact.path) !== join(dirname(payload.worktree_path), "workflow-pack-result.json")
      || resultBytes.length !== resultMetadata.bytes
      || createHash("sha256").update(resultBytes).digest("hex") !== resultMetadata.sha256
      || resultMetadata.run_id !== runId
      || resultMetadata.execution_invocation_id !== invocation.id
      || resultMetadata.output_sha256 !== payload.workflow_pack_result.output_sha256
      || resultMetadata.pack_contract_sha256 !== pack.contractHash
      || resultMetadata.result_contract_version !== pack.resultContractVersion
      || resultMetadata.result_contract_sha256 !== pack.resultContractFingerprint
    ) {
      throw new Error("Git apply result artifact binding changed");
    }
    const result = parseWorkflowPackResultArtifact(pack, JSON.parse(resultBytes.toString("utf8")));
    if (
      result.run_id !== runId
      || result.invocation_id !== invocation.id
      || result.output_sha256 !== payload.workflow_pack_result.output_sha256
      || JSON.stringify(result.output) !== JSON.stringify(JSON.parse(invocation.result.output))
    ) {
      throw new Error("Git apply result artifact changed");
    }

    const [parents, subject] = await Promise.all([
      this.git.run(registered.canonicalPath, ["rev-list", "--parents", "-n", "1", payload.result_commit]),
      this.git.run(registered.canonicalPath, ["show", "-s", "--format=%s", payload.result_commit]),
    ]);
    const parentParts = parents.stdout.trim().split(/\s+/);
    if (
      parentParts.length !== 2
      || parentParts[0] !== payload.result_commit
      || parentParts[1] !== payload.base_commit
    ) {
      throw new Error("Git apply result commit is not a direct child of the reviewed base");
    }
    if (subject.stdout.trim() !== `AgentOS result for ${review.workItemId}`) {
      throw new Error("Git apply result commit was not created by AgentOS");
    }
    const currentDiff = await this.git.runBuffer(registered.canonicalPath, [
      "diff", "--no-ext-diff", "--no-textconv", "--binary",
      "--ignore-submodules=none", `${payload.base_commit}..${payload.result_commit}`, "--",
    ]);
    if (!currentDiff.stdout.equals(diff) || sha256(currentDiff.stdout) !== payload.diff_sha256) {
      throw new Error("Git apply reviewed diff changed");
    }

    const [worktrees, worktreeRoot, worktreeBranch, worktreeHead, worktreeChanges] = await Promise.all([
      this.git.run(registered.canonicalPath, ["worktree", "list", "--porcelain"]),
      this.git.run(payload.worktree_path, ["rev-parse", "--show-toplevel"]),
      this.git.run(payload.worktree_path, ["symbolic-ref", "--short", "HEAD"]),
      this.git.run(payload.worktree_path, ["rev-parse", "HEAD"]),
      this.git.run(payload.worktree_path, [
        "status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none",
      ]),
    ]);
    if (!worktrees.stdout.split("\n").includes(`worktree ${payload.worktree_path}`)) {
      throw new Error("Git apply worktree is not registered");
    }
    if (
      realpathSync(worktreeRoot.stdout.trim()) !== payload.worktree_path
      || worktreeBranch.stdout.trim() !== workspace.branchName
      || worktreeHead.stdout.trim() !== payload.result_commit
      || worktreeChanges.stdout.length !== 0
    ) {
      throw new Error("Git apply worktree identity changed");
    }
    await this.assertPrimary(registered.canonicalPath, payload, input.primary);
    return { review, payload, registered, databaseSnapshot };
  }

  private async assertNoSubmodules(
    repositoryPath: string,
    worktreePath: string,
    baseCommit: string,
    resultCommit: string,
  ): Promise<void> {
    const outputs = await Promise.all([
      this.git.runBuffer(repositoryPath, ["ls-files", "--stage", "-z", "--"]),
      this.git.runBuffer(worktreePath, ["ls-files", "--stage", "-z", "--"]),
      this.git.runBuffer(repositoryPath, ["ls-tree", "-r", "-z", baseCommit, "--"]),
      this.git.runBuffer(repositoryPath, ["ls-tree", "-r", "-z", resultCommit, "--"]),
    ]);
    for (const { stdout } of outputs) {
      for (const entry of nullFields(stdout)) {
        if (!/^[0-7]{6} /.test(entry.toString("ascii"))) {
          throw new Error("Git apply repository mode evidence is invalid");
        }
        if (entry.subarray(0, 7).equals(Buffer.from("160000 "))) {
          throw new Error("Git apply does not support repositories with submodules");
        }
      }
    }
  }

  private async assertPrimary(
    repositoryPath: string,
    payload: GitApplyPayload,
    primary: "base" | "result" | "checkpoint",
  ): Promise<void> {
    if (primary === "checkpoint") {
      const [branch, head, target] = await Promise.all([
        this.git.run(repositoryPath, ["symbolic-ref", "--short", "HEAD"]),
        this.git.run(repositoryPath, ["rev-parse", "HEAD"]),
        this.git.run(repositoryPath, ["rev-parse", `refs/heads/${payload.target_branch}`]),
      ]);
      if (
        branch.stdout.trim() !== payload.target_branch
        || head.stdout.trim() !== payload.result_commit
        || target.stdout.trim() !== payload.result_commit
      ) {
        throw new Error("Git apply interrupted checkout state changed");
      }
      return;
    }
    const status = await this.git.run(repositoryPath, [
      "status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none",
    ]);
    if (status.stdout.length !== 0) throw new Error("Git apply primary checkout is dirty");
    const [branch, head, target] = await Promise.all([
      this.git.run(repositoryPath, ["symbolic-ref", "--short", "HEAD"]),
      this.git.run(repositoryPath, ["rev-parse", "HEAD"]),
      this.git.run(repositoryPath, ["rev-parse", `refs/heads/${payload.target_branch}`]),
    ]);
    if (branch.stdout.trim() !== payload.target_branch) throw new Error("Git apply primary branch changed");
    const expected = primary === "base" ? payload.base_commit : payload.result_commit;
    if (head.stdout.trim() !== expected || target.stdout.trim() !== expected) {
      throw new Error(`Git apply ${primary} commit changed`);
    }
  }

  private async assertNoExternalFilters(
    repositoryPath: string,
    baseCommit: string,
    resultCommit: string,
  ): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "agentos-git-filter-check-"));
    const env = { ...process.env, GIT_INDEX_FILE: join(root, "index") };
    try {
      for (const commit of [baseCommit, resultCommit]) {
        await this.git.run(repositoryPath, ["read-tree", commit], { env });
        const paths = (await this.git.runBuffer(repositoryPath, ["ls-files", "--cached", "-z", "--"], { env })).stdout;
        if (paths.length === 0) continue;
        const output = (await this.git.runBuffer(
          repositoryPath,
          ["check-attr", "--cached", "-z", "--stdin", "filter"],
          { env, stdin: paths },
        )).stdout;
        const pathFields = nullFields(paths);
        const attributeFields = nullFields(output);
        if (attributeFields.length !== pathFields.length * 3) {
          throw new Error("Git apply filter attribute evidence is invalid");
        }
        for (let index = 0; index < pathFields.length; index += 1) {
          const offset = index * 3;
          if (
            !attributeFields[offset]!.equals(pathFields[index]!)
            || attributeFields[offset + 1]!.toString("ascii") !== "filter"
          ) {
            throw new Error("Git apply filter attribute evidence is invalid");
          }
          const value = attributeFields[offset + 2]!.toString("ascii");
          if (value !== "unspecified" && value !== "unset") {
            throw new Error("Repository paths use an external Git filter");
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  private readEvidence(
    artifacts: readonly ArtifactRecord[],
    kind: string,
    expectedPath: string,
    expectedHash: string,
  ): Buffer {
    const artifact = this.onlyArtifact(artifacts, kind);
    const metadata = evidenceMetadataSchema.parse(artifact.metadata);
    const content = readImmutable(artifact.path);
    if (
      artifact.path !== expectedPath
      || metadata.bytes !== content.length
      || metadata.sha256 !== expectedHash
      || sha256(content) !== expectedHash
    ) {
      throw new Error(`Git apply ${kind} evidence changed`);
    }
    return content;
  }

  private onlyArtifact(artifacts: readonly ArtifactRecord[], kind: string): ArtifactRecord {
    const matches = artifacts.filter((artifact) => artifact.kind === kind);
    if (matches.length !== 1) throw new Error(`Git apply requires exactly one ${kind} artifact`);
    return matches[0]!;
  }
}

export class GitApplyAction {
  private readonly validator: GitApplyBindingValidator;
  private readonly recovery: GitApplyRecovery;
  private readonly git: GitCommandRunner;

  constructor(
    private readonly repository: AgentRepository,
    private readonly codingWorktree: Pick<CodingWorktree, "retireApplied">,
    git = new GitCommandRunner(),
  ) {
    this.git = hooklessGit(git);
    this.validator = new GitApplyBindingValidator(repository, this.git);
    this.recovery = new GitApplyRecovery(repository, this.git);
  }

  async approve(reviewId: string, payloadHash: string, decidedBy: string): Promise<ReviewRecord> {
    let review: ReviewRecord | undefined;
    let claimToken: string | undefined;
    let mutationStarted = false;
    let validated: ValidatedGitApplyBinding | undefined;
    try {
      review = this.repository.getReview(reviewId);
      if (review === undefined) throw new Error(`Review not found: ${reviewId}`);
      const claimed = this.repository.claimGitApplyReview(reviewId, payloadHash, review.binding);
      review = claimed.review;
      claimToken = claimed.claim.token;
      try {
        validated = await this.validator.validate({
          reviewId,
          payloadHash,
          claimToken,
          mutationStarted: false,
          primary: "base",
        });
      } catch (error) {
        throw new Error(`Git apply precondition failed: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
      this.repository.markGitApplyMutationStarted(
        reviewId,
        payloadHash,
        claimToken,
        validated.databaseSnapshot,
      );
      mutationStarted = true;
      await this.mergeReviewedCommit(validated, claimToken);
      try {
        validated = await this.validator.validate({
          reviewId,
          payloadHash,
          claimToken,
          mutationStarted: true,
          primary: "result",
        });
      } catch (error) {
        throw new Error(`Git apply post-merge verification failed: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
      const approved = this.repository.settleGitApplyReview(
        reviewId,
        payloadHash,
        claimToken,
        validated.databaseSnapshot,
        decidedBy,
        validated.review.binding,
      );
      try {
        await this.recovery.complete(validated, claimToken);
      } catch (error) {
        this.repository.recordWorkerFailure("git.apply.checkpoint_cleanup", error, {
          workItemId: review.workItemId,
          runId: review.runId,
        });
      }
      try {
        await this.codingWorktree.retireApplied({ runId: review.runId! });
      } catch (error) {
        this.repository.recordWorkerFailure("git.apply.retire", error, {
          workItemId: review.workItemId,
          runId: review.runId,
        });
      }
      return approved;
    } catch (error) {
      if (claimToken !== undefined && !mutationStarted) {
        try {
          const databaseSnapshot = validated?.databaseSnapshot
            ?? this.repository.requireGitApplyRecoveryClaim(
              reviewId,
              payloadHash,
              claimToken,
              false,
            ).databaseSnapshot;
          this.repository.releaseGitApplyMutationClaim(
            reviewId,
            payloadHash,
            claimToken,
            databaseSnapshot,
          );
        } catch (releaseError) {
          this.repository.recordWorkerFailure("git.apply.claim_release", releaseError, {
            workItemId: review?.workItemId,
            runId: review?.runId,
          });
        }
      }
      this.repository.recordWorkerFailure("git.apply", error, {
        workItemId: review?.workItemId,
        runId: review?.runId,
      });
      throw error;
    }
  }

  private async mergeReviewedCommit(validated: ValidatedGitApplyBinding, claimToken: string): Promise<void> {
    const hookDirectory = mkdtempSync(join(tmpdir(), "agentos-git-apply-hook-"));
    const hookPath = join(hookDirectory, "reference-transaction");
    const markerPath = join(hookDirectory, "accepted");
    const temporaryIndex = join(hookDirectory, "index");
    const temporaryWorkTree = join(hookDirectory, "worktree");
    let indexLock: string | undefined;
    let indexLockProofPath: string | undefined;
    let refAdvanced = false;
    let targetKnownAtBase = false;
    try {
      chmodSync(hookDirectory, 0o700);
      mkdirSync(temporaryWorkTree, { mode: 0o700 });
      writeFileSync(hookPath, referenceTransactionHook, { encoding: "utf8", flag: "wx", mode: 0o500 });
      const temporaryEnvironment = {
        ...process.env,
        GIT_INDEX_FILE: temporaryIndex,
        GIT_WORK_TREE: temporaryWorkTree,
      };
      await this.git.run(validated.registered.canonicalPath, [
        "read-tree", "--reset", "-u", validated.payload.base_commit,
      ], { env: temporaryEnvironment });
      const indexPath = await gitIndexPath(this.git, validated.registered.canonicalPath);
      indexLock = `${indexPath}.lock`;
      copyFileSync(indexPath, indexLock, constants.COPYFILE_EXCL);
      indexLockProofPath = `${indexLock}.agentos-proof`;
      writeImmutableJson(indexLockProofPath, indexLockProof(validated, claimToken, readPhysical(indexLock).bytes));
      await this.git.run(validated.registered.canonicalPath, [
        "-c", `core.hooksPath=${hookDirectory}`,
        "-c", `agentos.expectedOld=${validated.payload.base_commit}`,
        "-c", `agentos.expectedNew=${validated.payload.result_commit}`,
        "-c", `agentos.expectedRef=refs/heads/${validated.payload.target_branch}`,
        "-c", `agentos.marker=${markerPath}`,
        "merge", "--ff-only", validated.payload.result_commit,
      ], { env: temporaryEnvironment });
      if (!existsSync(markerPath) || readFileSync(markerPath, "utf8") !== "accepted\n") {
        throw new Error("Git apply target transaction was not observed");
      }
      refAdvanced = true;
      await synchronizePrimaryCheckout(
        this.git,
        validated,
        indexPath,
        indexLock,
        indexLockProofPath,
        claimToken,
      );
    } finally {
      if (!refAdvanced) {
        try {
          const target = (await this.git.run(validated.registered.canonicalPath, [
            "rev-parse", `refs/heads/${validated.payload.target_branch}`,
          ])).stdout.trim();
          refAdvanced = target === validated.payload.result_commit;
          targetKnownAtBase = target === validated.payload.base_commit;
        } catch {}
      }
      if (!refAdvanced && targetKnownAtBase && indexLockProofPath !== undefined) {
        removeCheckpoint(indexLockProofPath);
        if (indexLock !== undefined) rmSync(indexLock, { force: true });
      }
      rmSync(hookDirectory, { recursive: true, force: true });
    }
  }
}

export class GitApplyRecovery {
  private readonly validator: GitApplyBindingValidator;
  private readonly git: GitCommandRunner;

  constructor(
    repository: AgentRepository,
    git = new GitCommandRunner(),
  ) {
    this.git = hooklessGit(git);
    this.validator = new GitApplyBindingValidator(repository, this.git);
  }

  async repair(input: {
    reviewId: string;
    payloadHash: string;
    claimToken: string;
  }): Promise<ValidatedGitApplyBinding> {
    const validated = await this.validator.validate({
      ...input,
      mutationStarted: true,
      primary: "checkpoint",
    });
    const indexPath = await gitIndexPath(this.git, validated.registered.canonicalPath);
    const indexLock = `${indexPath}.lock`;
    const proofPath = `${indexLock}.agentos-proof`;
    const proof = indexLockProofSchema.parse(JSON.parse(readImmutable(proofPath).toString("utf8")));
    if (!proofMatches(proof, validated, input.claimToken)) {
      throw new Error("Git apply recovery index lock proof changed");
    }

    await synchronizePrimaryCheckout(
      this.git,
      validated,
      indexPath,
      indexLock,
      proofPath,
      input.claimToken,
    );
    return this.validator.validate({
      ...input,
      mutationStarted: true,
      primary: "result",
    });
  }

  async complete(validated: ValidatedGitApplyBinding, claimToken: string): Promise<void> {
    const indexPath = await gitIndexPath(this.git, validated.registered.canonicalPath);
    const indexLock = `${indexPath}.lock`;
    const proofPath = `${indexLock}.agentos-proof`;
    await synchronizePrimaryCheckout(
      this.git,
      validated,
      indexPath,
      indexLock,
      proofPath,
      claimToken,
    );
    removeCheckpoint(proofPath);
  }
}
