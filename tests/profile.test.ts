import { describe, expect, it } from "vitest";

import { CLASSIFICATIONS } from "../src/core/schema.js";
import {
  AGENT_PROFILES,
  canonicalProfileBytes,
  parseAgentProfile,
  profileHash,
} from "../src/runner/profile.js";

const validProfile = {
  id: "test_profile",
  version: "1.2.3",
  adapter: "fake",
  providerFamily: "test",
  authMode: "none",
  executionLocation: "local",
  capabilities: ["testing"],
  classifications: ["internal"],
  fixtureOnly: true,
};

describe("agent profiles", () => {
  it("rejects unknown persisted fields", () => {
    expect(() => parseAgentProfile({ ...validProfile, credentials: "secret" })).toThrow();
  });

  it("rejects invalid semantic versions", () => {
    expect(() => parseAgentProfile({ ...validProfile, version: "v1.2" })).toThrow();
  });

  it("rejects empty or duplicate capabilities", () => {
    expect(() => parseAgentProfile({ ...validProfile, capabilities: [""] })).toThrow();
    expect(() => parseAgentProfile({ ...validProfile, capabilities: ["testing", "testing"] })).toThrow();
  });

  it("rejects unsupported classifications", () => {
    expect(() => parseAgentProfile({ ...validProfile, classifications: ["partner"] })).toThrow();
  });

  it("rejects credential metadata and secret-shaped model identifiers", () => {
    expect(() => parseAgentProfile({ ...validProfile, authMetadata: { token: "secret" } })).toThrow();
    expect(() => parseAgentProfile({ ...validProfile, modelId: "sk-live-secret" })).toThrow();
    expect(() => parseAgentProfile({
      ...validProfile,
      capabilities: ["ghp_0123456789abcdef"],
    })).toThrow();
  });

  it("rejects flag-like and unbounded persisted identifiers", () => {
    expect(() => parseAgentProfile({ ...validProfile, modelId: "--danger" })).toThrow();
    expect(() => parseAgentProfile({ ...validProfile, providerFamily: "x".repeat(201) })).toThrow();
  });

  it("keeps fake, Cursor, and OpenRouter profiles fixture-only", () => {
    expect(() => parseAgentProfile({ ...validProfile, fixtureOnly: false })).toThrow();
    expect(() => parseAgentProfile({ ...validProfile, adapter: "cursor_fixture", providerFamily: "cursor", fixtureOnly: false })).toThrow();
    expect(() => parseAgentProfile({ ...validProfile, adapter: "openrouter_fixture", providerFamily: "openrouter", fixtureOnly: false })).toThrow();
  });

  it("deeply freezes parsed profiles", () => {
    const profile = parseAgentProfile(validProfile);

    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.capabilities)).toBe(true);
    expect(Object.isFrozen(profile.classifications)).toBe(true);
  });

  it("accepts the approved fixture-only remote profile", () => {
    const profile = parseAgentProfile(AGENT_PROFILES.find(({ id }) => id === "cursor_cloud_fixture"));

    expect(profile.executionLocation).toBe("remote");
  });

  it("rejects custom fixture-only remote profiles", () => {
    expect(() => parseAgentProfile({
      ...validProfile,
      id: "remote_fixture",
      adapter: "cursor_fixture",
      providerFamily: "cursor",
      authMode: "fixture",
      executionLocation: "remote",
      capabilities: ["execution", "background", "remote"],
    })).toThrow(/cursor_cloud_fixture/i);
  });

  it("rejects subscription-backed remote profiles", () => {
    expect(() => parseAgentProfile({
      ...validProfile,
      id: "remote_codex",
      adapter: "codex_cli",
      providerFamily: "openai",
      authMode: "subscription",
      executionLocation: "remote",
      capabilities: ["execution", "background", "remote"],
      fixtureOnly: false,
    })).toThrow(/remote profiles require fixtureOnly/i);
  });

  it("produces stable canonical bytes and sha256 hashes", () => {
    const profile = parseAgentProfile({ ...validProfile, modelId: "fixture-model" });

    expect(canonicalProfileBytes(profile)).toBe(
      '{"adapter":"fake","authMode":"none","capabilities":["testing"],"classifications":["internal"],"executionLocation":"local","fixtureOnly":true,"id":"test_profile","modelId":"fixture-model","providerFamily":"test","version":"1.2.3"}',
    );
    expect(profileHash(profile)).toBe("1d08508ce52363b9b9ee3ff1270067a194994268eafb3e27c8f3365e36ef5880");
  });

  it("registers only credential-free built-in profile definitions", () => {
    expect(AGENT_PROFILES.map((profile) => profile.id)).toEqual([
      "fake",
      "codex_local",
      "claude_local",
      "cursor_local",
      "cursor_fixture",
      "cursor_cloud_fixture",
      "openrouter_fixture",
    ]);
    expect(AGENT_PROFILES.find((profile) => profile.id === "codex_local")).toMatchObject({
      authMode: "subscription",
      executionLocation: "local",
      fixtureOnly: false,
    });
    expect(AGENT_PROFILES.find((profile) => profile.id === "cursor_cloud_fixture")).toMatchObject({
      adapter: "cursor_fixture",
      capabilities: expect.arrayContaining(["execution", "background", "remote"]),
      classifications: ["internal"],
      executionLocation: "remote",
      fixtureOnly: true,
    });
  });

  it("registers Cursor as a production subscription profile for every local capability", () => {
    expect(AGENT_PROFILES.find(({ id }) => id === "cursor_local")).toEqual({
      id: "cursor_local",
      version: "1.0.0",
      adapter: "cursor_agent_cli",
      providerFamily: "cursor",
      authMode: "subscription",
      executionLocation: "local",
      capabilities: AGENT_PROFILES.find(({ id }) => id === "codex_local")!.capabilities,
      classifications: CLASSIFICATIONS,
      fixtureOnly: false,
    });
  });
});
