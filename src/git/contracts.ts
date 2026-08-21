import { z } from "zod";

const repositoryIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const branchSchema = z.string().min(1).max(200).regex(
  /^[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  "Unsafe branch name",
);
const testCommandSchema = z.array(z.string().min(1).max(1_000)).min(1).max(100).superRefine(
  (command, context) => {
    if (command[0] !== undefined && !/^[A-Za-z0-9_./+-]+$/.test(command[0])) {
      context.addIssue({ code: "custom", message: "Test command executable contains unsafe characters", path: [0] });
    }
  },
);

export const registerRepositoryInputSchema = z.strictObject({
  id: repositoryIdSchema,
  canonicalPath: z.string().min(1),
  allowedBaseBranches: z.array(branchSchema).min(1).max(20),
  targetBranch: branchSchema,
  testCommands: z.array(testCommandSchema).max(20),
});

export const repositoryCatalogEntrySchema = z.strictObject({
  ...registerRepositoryInputSchema.shape,
  repositoryIdentity: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const codingWorkspaceRecordSchema = z.strictObject({
  runId: z.string().min(1),
  workItemId: z.string().min(1),
  repositoryId: z.string().min(1),
  repositoryIdentity: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  baseRef: z.string().min(1),
  baseCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
  targetBranch: z.string().min(1),
  branchName: z.string().min(1),
  worktreePath: z.string().min(1),
  status: z.enum(["prepared", "review_pending", "applied", "blocked", "abandoned"]),
  resultCommit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  diffSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  testEvidenceSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).superRefine((record, context) => {
  if (
    ["review_pending", "applied"].includes(record.status)
    && (record.resultCommit === undefined
      || record.diffSha256 === undefined
      || record.testEvidenceSha256 === undefined)
  ) {
    context.addIssue({ code: "custom", message: "Reviewed coding workspace requires complete evidence" });
  }
});

export type RegisterRepositoryInput = z.infer<typeof registerRepositoryInputSchema>;
export type RepositoryCatalogEntry = z.infer<typeof repositoryCatalogEntrySchema>;
export type CodingWorkspaceRecord = z.infer<typeof codingWorkspaceRecordSchema>;

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const rawSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const gitApplyPayloadSchema = z.strictObject({
  repository_id: repositoryIdSchema,
  repository_identity: prefixedSha256Schema,
  base_ref: branchSchema,
  base_commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  result_commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  target_branch: branchSchema,
  worktree_path: z.string().min(1),
  diff_sha256: prefixedSha256Schema,
  test_evidence_sha256: prefixedSha256Schema,
  invocation_id: z.string().min(1),
  pack_contract_sha256: rawSha256Schema,
  workflow_pack_result: z.strictObject({
    invocation_id: z.string().min(1),
    output_sha256: rawSha256Schema,
    pack_contract_sha256: rawSha256Schema,
    result_contract_version: z.string().min(1),
    result_contract_sha256: rawSha256Schema,
  }),
});

export type GitApplyPayload = z.infer<typeof gitApplyPayloadSchema>;
