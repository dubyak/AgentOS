import { describe, expect, it } from "vitest";

import { AGENT_PROFILES, parseAgentProfile } from "../src/runner/profile.js";
import {
  ProfileRegistry,
  ProfileSelectionError,
  defaultProfileRegistry,
  type ProfileAvailabilitySnapshot,
} from "../src/runner/profile-registry.js";

const ready: ProfileAvailabilitySnapshot = {
  fake: { status: "ready" },
  codex_local: { status: "ready" },
  claude_local: { status: "ready" },
  cursor_local: { status: "ready" },
  cursor_fixture: { status: "ready" },
  cursor_cloud_fixture: { status: "ready" },
  openrouter_fixture: { status: "ready" },
};

describe("profile registry", () => {
  it("resolves legacy aliases as strict profile preferences", () => {
    expect(defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["testing"], classification: "internal", requestedEngine: "fake" }, ready).profile.id).toBe("fake");
    expect(defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal", requestedEngine: "codex" }, ready).profile.id).toBe("codex_local");
    expect(defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal", requestedEngine: "claude" }, ready).profile.id).toBe("claude_local");
    expect(defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal", requestedEngine: "cursor" }, ready).profile.id).toBe("cursor_local");
  });

  it("selects the first ready production profile that matches all capabilities and classification", () => {
    const resolved = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["planning", "coding"],
      classification: "confidential",
    }, ready);

    expect(resolved.profile.id).toBe("codex_local");
  });

  it("excludes unavailable profiles", () => {
    const availability: ProfileAvailabilitySnapshot = {
      ...ready,
      codex_local: { status: "unavailable", reason: "Codex is not installed" },
    };

    expect(defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal" }, availability).profile.id).toBe("claude_local");
  });

  it("fails explicitly when a requested profile is unavailable", () => {
    const availability: ProfileAvailabilitySnapshot = {
      ...ready,
      codex_local: { status: "unavailable", reason: "Codex is not installed" },
    };

    expect(() => defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal", requestedEngine: "codex" }, availability)).toThrow(
      new ProfileSelectionError("requested_engine_unavailable", "Requested profile codex_local is unavailable: Codex is not installed"),
    );
  });

  it("rejects malformed availability snapshots for requested profiles", () => {
    const request = { role: "executor", requiredCapabilities: ["coding"], classification: "internal", requestedEngine: "codex" } as const;

    expect(() => defaultProfileRegistry.resolve(request, {
      ...ready,
      codex_local: { status: "unknown" },
    } as unknown as ProfileAvailabilitySnapshot)).toThrow();
    expect(() => defaultProfileRegistry.resolve(request, {
      ...ready,
      codex_local: { status: "ready", reason: "unexpected" },
    } as unknown as ProfileAvailabilitySnapshot)).toThrow();
  });

  it("fails explicitly when a requested profile is incompatible", () => {
    expect(() => defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["testing"], classification: "internal", requestedEngine: "codex" }, ready)).toThrow(
      new ProfileSelectionError("requested_engine_incompatible", "Requested profile codex_local does not match the selection request"),
    );
  });

  it("never selects fake or fixture profiles by default", () => {
    const fixtureOnly = {
      fake: { status: "ready" as const },
      cursor_fixture: { status: "ready" as const },
      cursor_cloud_fixture: { status: "ready" as const },
      openrouter_fixture: { status: "ready" as const },
    };

    expect(() => defaultProfileRegistry.resolve({ role: "executor", requiredCapabilities: ["testing"], classification: "internal" }, fixtureOnly)).toThrow(
      new ProfileSelectionError("no_matching_profile", "No ready production profile matches the selection request"),
    );
  });

  it("selects cursor_cloud_fixture only for internal remote execution", () => {
    const resolved = defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution", "background"],
      classification: "internal",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } });

    expect(resolved.profile.executionLocation).toBe("remote");
    expect(() => defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution"],
      classification: "internal",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } })).toThrow(new ProfileSelectionError(
      "requested_engine_incompatible",
      "Requested profile cursor_cloud_fixture does not match the selection request",
    ));
    expect(() => defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["execution", "background"],
      classification: "confidential",
      requestedEngine: "cursor_cloud_fixture",
    }, { cursor_cloud_fixture: { status: "ready" } })).toThrow(new ProfileSelectionError(
      "requested_engine_incompatible",
      "Requested profile cursor_cloud_fixture does not match the selection request",
    ));
  });

  it("declares Research capabilities without making Cursor compatible with public-web execution", () => {
    const capabilitiesByProfile = Object.fromEntries(AGENT_PROFILES.map((profile) => [
      profile.id,
      profile.capabilities,
    ]));

    for (const profileId of ["fake", "codex_local", "claude_local", "openrouter_fixture"]) {
      expect(capabilitiesByProfile[profileId]).toEqual(expect.arrayContaining([
        "research",
        "public_web_read",
      ]));
    }
    expect(capabilitiesByProfile.cursor_fixture).not.toContain("public_web_read");
    expect(() => defaultProfileRegistry.resolve({
      role: "executor",
      requiredCapabilities: ["research", "public_web_read"],
      classification: "internal",
      requestedEngine: "cursor_fixture",
    }, ready)).toThrow(new ProfileSelectionError(
      "requested_engine_incompatible",
      "Requested profile cursor_fixture does not match the selection request",
    ));
  });

  it("uses registration order deterministically after filtering", () => {
    const alpha = parseAgentProfile({
      id: "alpha",
      version: "1.0.0",
      adapter: "test_adapter",
      providerFamily: "test",
      authMode: "none",
      executionLocation: "local",
      capabilities: ["coding"],
      classifications: ["internal"],
      fixtureOnly: false,
    });
    const beta = parseAgentProfile({ ...alpha, id: "beta" });
    const registry = new ProfileRegistry([beta, alpha]);

    expect(registry.resolve({ role: "executor", requiredCapabilities: ["coding"], classification: "internal" }, {
      alpha: { status: "ready" },
      beta: { status: "ready" },
    }).profile.id).toBe("beta");
  });
});
