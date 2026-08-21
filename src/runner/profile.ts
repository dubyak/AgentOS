import { createHash } from "node:crypto";

import { z } from "zod";

import { CLASSIFICATIONS, classificationSchema, type Classification } from "../core/schema.js";

const semanticVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const safeIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const sensitiveValue = /(?:\b(?:api[_-]?key|token|secret|password|credential)\b|\b(?:bearer|sk)-|\b(?:xox[baprs]-|ghp_|github_pat_|AKIA|ya29\.)|[?&](?:key|token|secret)=)/i;

const approvedRemoteProfile = {
  id: "cursor_cloud_fixture",
  version: "1.0.0",
  adapter: "cursor_fixture",
  providerFamily: "cursor",
  authMode: "fixture",
  executionLocation: "remote",
  capabilities: ["planning", "coding", "execution", "background", "remote"],
  classifications: ["internal"],
  fixtureOnly: true,
} as const;

const identifierSchema = z.string().trim().regex(safeIdentifier).refine(
  (value) => !sensitiveValue.test(value),
  { message: "Persisted profile fields cannot contain sensitive data" },
);

export const agentProfileSchema = z.object({
  id: identifierSchema,
  version: z.string().max(100).regex(semanticVersion),
  adapter: identifierSchema,
  providerFamily: identifierSchema,
  authMode: z.enum(["none", "subscription", "fixture"]),
  executionLocation: z.enum(["local", "remote"]),
  capabilities: z.array(identifierSchema).min(1).max(100),
  classifications: z.array(classificationSchema).min(1).max(CLASSIFICATIONS.length),
  modelId: identifierSchema.optional(),
  fixtureOnly: z.boolean(),
}).strict().superRefine((profile, context) => {
  for (const [key, values] of [
    ["capabilities", profile.capabilities],
    ["classifications", profile.classifications],
  ] as const) {
    if (new Set(values).size !== values.length) {
      context.addIssue({
        code: "custom",
        message: `Duplicate ${key}`,
        path: [key],
      });
    }
  }
  if (["fake", "cursor_fixture", "openrouter_fixture"].includes(profile.adapter) && !profile.fixtureOnly) {
    context.addIssue({
      code: "custom",
      message: "Fixture adapters require fixtureOnly",
      path: ["fixtureOnly"],
    });
  }
  if (profile.executionLocation === "remote" && !profile.fixtureOnly) {
    context.addIssue({
      code: "custom",
      message: "Remote profiles require fixtureOnly",
      path: ["fixtureOnly"],
    });
  }
  if (
    profile.executionLocation === "remote"
    && (
      profile.id !== approvedRemoteProfile.id
      || profile.version !== approvedRemoteProfile.version
      || profile.adapter !== approvedRemoteProfile.adapter
      || profile.providerFamily !== approvedRemoteProfile.providerFamily
      || profile.authMode !== approvedRemoteProfile.authMode
      || profile.modelId !== undefined
      || profile.fixtureOnly !== approvedRemoteProfile.fixtureOnly
      || profile.capabilities.length !== approvedRemoteProfile.capabilities.length
      || profile.capabilities.some((capability, index) => capability !== approvedRemoteProfile.capabilities[index])
      || profile.classifications.length !== approvedRemoteProfile.classifications.length
      || profile.classifications.some((classification, index) => classification !== approvedRemoteProfile.classifications[index])
    )
  ) {
    context.addIssue({
      code: "custom",
      message: "Remote execution is restricted to the cursor_cloud_fixture profile",
      path: ["id"],
    });
  }
});

export interface AgentProfile {
  readonly id: string;
  readonly version: string;
  readonly adapter: string;
  readonly providerFamily: string;
  readonly authMode: "none" | "subscription" | "fixture";
  readonly executionLocation: "local" | "remote";
  readonly capabilities: readonly string[];
  readonly classifications: readonly Classification[];
  readonly modelId?: string;
  readonly fixtureOnly: boolean;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export function parseAgentProfile(input: unknown): AgentProfile {
  return deepFreeze(agentProfileSchema.parse(input)) as AgentProfile;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, nested]) => [key, canonicalize(nested)]));
  }
  return value;
}

export function canonicalProfileBytes(profile: AgentProfile): string {
  return JSON.stringify(canonicalize(profile));
}

export function profileHash(profile: AgentProfile): string {
  return createHash("sha256").update(canonicalProfileBytes(profile), "utf8").digest("hex");
}

const allClassifications = [...CLASSIFICATIONS];

export const AGENT_PROFILES: readonly AgentProfile[] = deepFreeze([
  parseAgentProfile({
    id: "fake",
    version: "1.0.0",
    adapter: "fake",
    providerFamily: "test",
    authMode: "none",
    executionLocation: "local",
    capabilities: ["testing", "planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
    classifications: allClassifications,
    fixtureOnly: true,
  }),
  parseAgentProfile({
    id: "codex_local",
    version: "1.0.0",
    adapter: "codex_cli",
    providerFamily: "openai",
    authMode: "subscription",
    executionLocation: "local",
    capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
    classifications: allClassifications,
    fixtureOnly: false,
  }),
  parseAgentProfile({
    id: "claude_local",
    version: "1.0.0",
    adapter: "claude_code_cli",
    providerFamily: "anthropic",
    authMode: "subscription",
    executionLocation: "local",
    capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
    classifications: allClassifications,
    fixtureOnly: false,
  }),
  parseAgentProfile({
    id: "cursor_local",
    version: "1.0.0",
    adapter: "cursor_agent_cli",
    providerFamily: "cursor",
    authMode: "subscription",
    executionLocation: "local",
    capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read", "slack_draft", "meeting_followup", "presentation", "strategy", "article_writing", "obsidian_manifest"],
    classifications: allClassifications,
    fixtureOnly: false,
  }),
  parseAgentProfile({
    id: "cursor_fixture",
    version: "1.0.0",
    adapter: "cursor_fixture",
    providerFamily: "cursor",
    authMode: "fixture",
    executionLocation: "local",
    capabilities: ["planning", "coding", "execution"],
    classifications: allClassifications,
    fixtureOnly: true,
  }),
  parseAgentProfile({
    ...approvedRemoteProfile,
  }),
  parseAgentProfile({
    id: "openrouter_fixture",
    version: "1.0.0",
    adapter: "openrouter_fixture",
    providerFamily: "openrouter",
    authMode: "fixture",
    executionLocation: "local",
    capabilities: ["planning", "synthesis", "coding", "execution", "research", "public_web_read"],
    classifications: allClassifications,
    fixtureOnly: true,
  }),
]);
