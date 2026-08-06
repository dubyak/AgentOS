import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildServer } from "../src/api/server.js";
import { openDatabase } from "../src/db/database.js";
import { AgentRepository } from "../src/db/repository.js";

const cleanups: Array<() => void | Promise<void>> = [];
const canonicalHost = { host: "127.0.0.1:4310" };
const bootstrapHeaders = {
  ...canonicalHost,
  authorization: "Bearer runtime-secret-must-not-ship",
  referer: "http://127.0.0.1:4310/",
  "sec-fetch-site": "same-origin",
};

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createUiServer(options: { now?: () => number; csrfTtlMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agentos-ui-"));
  const database = openDatabase(join(directory, "agentos.sqlite"));
  let server: ReturnType<typeof buildServer> | undefined;
  cleanups.push(async () => {
    await server?.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server = buildServer({
    repository: new AgentRepository(database),
    runtimeDirectory: directory,
    secret: "runtime-secret-must-not-ship",
    csrfToken: "csrf-token",
    csrfTtlMs: options.csrfTtlMs,
    now: options.now,
    allowedOrigins: ["http://127.0.0.1:4310"],
  });
  return server;
}

describe("operational Kanban UI", () => {
  it("serves the canonical state lanes and an accessible new-work form without secrets", async () => {
    const server = createUiServer();
    const response = await server.inject({ method: "GET", url: "/", headers: canonicalHost });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    for (const label of [
      "Inbox",
      "Ready",
      "Running",
      "Needs review",
      "Blocked",
      "Failed",
      "Cancelled",
      "Completed",
    ]) {
      expect(response.body).toContain(`>${label}<`);
    }
    expect(response.body).toContain('<form id="new-work-form"');
    expect(response.body).toContain('<label for="work-title">');
    expect(response.body).toContain('<label for="work-source">');
    expect(response.body).toContain('<form id="session-login-form"');
    expect(response.body).toContain('id="session-username" name="username" type="text" autocomplete="username" value="agentos-local" readonly');
    expect(response.body).toContain('id="session-secret" name="password" type="password" autocomplete="current-password"');
    expect(response.body).toContain('id="session-logout"');
    expect(response.body).not.toContain('autocomplete="off"');
    expect(response.body).not.toContain("runtime-secret-must-not-ship");
    expect(response.body).not.toContain("csrf-token");
  });

  it("serves browser assets with their correct MIME types", async () => {
    const server = createUiServer();
    const [script, stylesheet] = await Promise.all([
      server.inject({ method: "GET", url: "/app.js", headers: canonicalHost }),
      server.inject({ method: "GET", url: "/styles.css", headers: canonicalHost }),
    ]);

    expect(script.statusCode).toBe(200);
    expect(script.headers["content-type"]).toContain("javascript");
    expect(stylesheet.statusCode).toBe(200);
    expect(stylesheet.headers["content-type"]).toContain("text/css");
    expect(stylesheet.body).toContain(":focus-visible");
    expect(stylesheet.body).toContain("@media (max-width: 760px)");
    expect(stylesheet.body).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("bootstraps CSRF for a same-origin browser GET without exposing the install secret", async () => {
    const server = createUiServer();
    const response = await server.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: bootstrapHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      csrfToken: expect.any(String),
      expiresAt: expect.any(Number),
    });
    expect(response.json().csrfToken).not.toBe("csrf-token");
    expect(response.body).not.toContain("runtime-secret-must-not-ship");
  });

  it("rejects expired CSRF tokens and refreshes them with a bounded TTL", async () => {
    let now = 1_000;
    const server = createUiServer({ now: () => now, csrfTtlMs: 2_000 });
    const first = await server.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: bootstrapHeaders,
    });
    const firstBody = first.json();
    expect(firstBody.expiresAt).toBe(3_000);

    now = 3_000;
    const expired = await server.inject({
      method: "POST",
      url: "/api/work-items",
      headers: {
        authorization: "Bearer runtime-secret-must-not-ship",
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        "x-agentos-csrf": firstBody.csrfToken,
      },
      payload: {
        source: "manual",
        source_event_id: "expired-token",
        title: "Expired token must fail",
        workflow: "general",
        payload: {},
      },
    });
    expect(expired.statusCode).toBe(403);
    expect(expired.json()).toEqual({ error: "Invalid or expired CSRF token" });

    const refreshed = await server.inject({
      method: "GET",
      url: "/api/bootstrap",
      headers: bootstrapHeaders,
    });
    expect(refreshed.json().expiresAt).toBe(5_000);
    expect(refreshed.json().csrfToken).not.toBe(firstBody.csrfToken);
  });

  it("rejects CSRF TTLs outside the bounded server range", () => {
    expect(() => createUiServer({ csrfTtlMs: 15 * 60_000 + 1 })).toThrow(
      "CSRF TTL must be between 1 and 900000 milliseconds",
    );
  });
});
