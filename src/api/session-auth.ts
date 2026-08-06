import { randomBytes } from "node:crypto";

export const SESSION_COOKIE_NAME = "agentos_session";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const PAIRING_TTL_MS = 60_000;

export interface PairingToken {
  pairingToken: string;
  expiresAt: number;
}

export class BrowserSessionRegistry {
  readonly #sessions = new Set<string>();
  readonly #pairings = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  issueSession(): string {
    const sessionId = randomBytes(32).toString("hex");
    this.#sessions.add(sessionId);
    return sessionId;
  }

  hasSession(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.#sessions.has(sessionId);
  }

  revokeSession(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.#sessions.delete(sessionId);
  }

  issuePairing(): PairingToken {
    this.#prunePairings();
    const pairingToken = randomBytes(32).toString("hex");
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.#pairings.set(pairingToken, expiresAt);
    return { pairingToken, expiresAt };
  }

  exchangePairing(pairingToken: string): string | undefined {
    const expiresAt = this.#pairings.get(pairingToken);
    this.#pairings.delete(pairingToken);
    if (expiresAt === undefined || expiresAt <= this.now()) return undefined;
    return this.issueSession();
  }

  #prunePairings(): void {
    const currentTime = this.now();
    for (const [token, expiresAt] of this.#pairings) {
      if (expiresAt <= currentTime) this.#pairings.delete(token);
    }
  }
}

export function issueSessionCookie(sessionId: string): string {
  if (!TOKEN_PATTERN.test(sessionId)) throw new Error("Invalid browser session identifier");
  return `${SESSION_COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Strict`;
}

export function expireSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function readSessionId(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const field of cookieHeader.split(";")) {
    const [name, value] = field.trim().split("=", 2);
    if (name === SESSION_COOKIE_NAME && value !== undefined && TOKEN_PATTERN.test(value)) return value;
  }
  return undefined;
}
