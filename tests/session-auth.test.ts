import { describe, expect, it } from "vitest";

import {
  BrowserSessionRegistry,
  expireSessionCookie,
  issueSessionCookie,
  readSessionId,
} from "../src/api/session-auth.js";

describe("browser session authentication primitives", () => {
  it("issues process-local opaque sessions and revokes them", () => {
    const sessions = new BrowserSessionRegistry(() => 1_000);
    const sessionId = sessions.issueSession();
    expect(sessionId).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions.hasSession(sessionId)).toBe(true);
    expect(sessions.revokeSession(sessionId)).toBe(true);
    expect(sessions.hasSession(sessionId)).toBe(false);
  });

  it("expires pairings after 60 seconds and consumes a valid pairing once", () => {
    let now = 1_000;
    const sessions = new BrowserSessionRegistry(() => now);
    const first = sessions.issuePairing();
    expect(first).toEqual({
      pairingToken: expect.stringMatching(/^[0-9a-f]{64}$/),
      expiresAt: 61_000,
    });
    const sessionId = sessions.exchangePairing(first.pairingToken);
    expect(sessionId).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions.hasSession(sessionId)).toBe(true);
    expect(sessions.exchangePairing(first.pairingToken)).toBeUndefined();

    const expired = sessions.issuePairing();
    now = expired.expiresAt;
    expect(sessions.exchangePairing(expired.pairingToken)).toBeUndefined();
  });

  it("serializes only a host-only non-persistent HttpOnly cookie", () => {
    const sessionId = "a".repeat(64);
    expect(issueSessionCookie(sessionId)).toBe(
      `agentos_session=${sessionId}; Path=/; HttpOnly; SameSite=Strict`,
    );
    expect(expireSessionCookie()).toBe(
      "agentos_session=; Path=/; HttpOnly; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    expect(readSessionId(`theme=dark; agentos_session=${sessionId}; density=compact`)).toBe(sessionId);
    expect(readSessionId("agentos_session=not-hex")).toBeUndefined();
    expect(readSessionId(undefined)).toBeUndefined();
  });
});
