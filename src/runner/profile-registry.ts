import { z } from "zod";

import { classificationSchema, type Classification } from "../core/schema.js";
import { AGENT_PROFILES, parseAgentProfile, profileHash, type AgentProfile } from "./profile.js";

const capabilitySchema = z.string().trim().min(1);

export const profileAvailabilitySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready") }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string().trim().min(1) }).strict(),
]);
export const profileAvailabilitySnapshotSchema = z.record(z.string(), profileAvailabilitySchema);

export const profileSelectionRequestSchema = z.object({
  role: z.string().trim().min(1),
  requiredCapabilities: z.array(capabilitySchema).min(1).superRefine((capabilities, context) => {
    if (new Set(capabilities).size !== capabilities.length) {
      context.addIssue({ code: "custom", message: "Duplicate required capabilities" });
    }
  }),
  classification: classificationSchema,
  requestedEngine: z.string().trim().min(1).optional(),
}).strict();

export type ProfileAvailability = Readonly<z.infer<typeof profileAvailabilitySchema>>;
export type ProfileAvailabilitySnapshot = Readonly<Record<string, ProfileAvailability>>;
export type ProfileSelectionRequest = Readonly<{
  role: string;
  requiredCapabilities: readonly string[];
  classification: Classification;
  requestedEngine?: string;
}>;

export interface ResolvedAgentProfile {
  readonly profile: AgentProfile;
  readonly profileHash: string;
}

export type ProfileSelectionErrorCode =
  | "unknown_requested_engine"
  | "requested_engine_unavailable"
  | "requested_engine_incompatible"
  | "no_matching_profile";

export class ProfileSelectionError extends Error {
  readonly code: ProfileSelectionErrorCode;

  constructor(code: ProfileSelectionErrorCode, message: string) {
    super(message);
    this.name = "ProfileSelectionError";
    this.code = code;
  }
}

const aliases: Readonly<Record<string, string>> = {
  fake: "fake",
  codex: "codex_local",
  claude: "claude_local",
};

function matches(profile: AgentProfile, request: ProfileSelectionRequest): boolean {
  const capabilities = new Set(profile.capabilities);
  return profile.classifications.includes(request.classification)
    && request.requiredCapabilities.every((capability) => capabilities.has(capability));
}

function availabilityFor(profileId: string, availability: ProfileAvailabilitySnapshot): ProfileAvailability {
  return availability[profileId] ?? { status: "unavailable", reason: "no availability status" };
}

export class ProfileRegistry {
  readonly profiles: readonly AgentProfile[];

  constructor(profiles: readonly AgentProfile[]) {
    const parsed = profiles.map(parseAgentProfile);
    const ids = new Set(parsed.map((profile) => profile.id));
    if (ids.size !== parsed.length) throw new Error("Duplicate profile id");
    this.profiles = Object.freeze(parsed);
  }

  resolve(request: ProfileSelectionRequest, availability: ProfileAvailabilitySnapshot): ResolvedAgentProfile {
    const parsedRequest = profileSelectionRequestSchema.parse(request) as ProfileSelectionRequest;
    const parsedAvailability = profileAvailabilitySnapshotSchema.parse(availability) as ProfileAvailabilitySnapshot;
    if (parsedRequest.requestedEngine) {
      const profileId = aliases[parsedRequest.requestedEngine] ?? parsedRequest.requestedEngine;
      const profile = this.profiles.find((candidate) => candidate.id === profileId);
      if (!profile) {
        throw new ProfileSelectionError("unknown_requested_engine", `Requested profile ${profileId} is not registered`);
      }
      const status = availabilityFor(profile.id, parsedAvailability);
      if (status.status !== "ready") {
        throw new ProfileSelectionError("requested_engine_unavailable", `Requested profile ${profile.id} is unavailable: ${status.reason}`);
      }
      if (!matches(profile, parsedRequest)) {
        throw new ProfileSelectionError("requested_engine_incompatible", `Requested profile ${profile.id} does not match the selection request`);
      }
      return Object.freeze({ profile, profileHash: profileHash(profile) });
    }

    const profile = this.profiles.find((candidate) => {
      const status = availabilityFor(candidate.id, parsedAvailability);
      return !candidate.fixtureOnly && status.status === "ready" && matches(candidate, parsedRequest);
    });
    if (!profile) {
      throw new ProfileSelectionError("no_matching_profile", "No ready production profile matches the selection request");
    }
    return Object.freeze({ profile, profileHash: profileHash(profile) });
  }
}

export const defaultProfileRegistry = new ProfileRegistry(AGENT_PROFILES);
