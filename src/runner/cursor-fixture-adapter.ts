import { setTimeout as delay } from "node:timers/promises";

import type {
  AdapterAvailability,
  AgentAdapter,
  AgentRequest,
  AgentResult,
  RemoteAgentAdapter,
  RemoteExecutionObservation,
  RemoteExecutionRequest,
} from "./adapter.js";
import { parseRemoteExecutionObservation, parseRemoteExecutionRequest } from "./adapter.js";
import { parseAgentResultEnvelope } from "./result-contract.js";

type RemoteTranscriptSource = Readonly<Record<string, readonly unknown[]>>;

export interface CursorFixtureOptions {
  readonly availability?: AdapterAvailability;
  readonly availabilityDelayMs?: number;
  readonly submitDelayMs?: number;
}

interface RemoteFixtureJob {
  requestBytes?: string;
  readonly transcript: readonly unknown[];
  nextCursor: number;
  rehydrated?: boolean;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function canonicalRequestBytes(request: RemoteExecutionRequest): string {
  return JSON.stringify(request);
}

const shippedCursorFixtureAdapters = new WeakSet<object>();
const immutableEntrypoints = ["availability", "submitRemote", "pollRemote", "cancelRemote"] as const;

function parseFixtureOptions(input: CursorFixtureOptions): Required<CursorFixtureOptions> {
  if (
    input === null
    || typeof input !== "object"
    || Array.isArray(input)
    || Object.keys(input).some((key) => !["availability", "availabilityDelayMs", "submitDelayMs"].includes(key))
  ) {
    throw new Error("Cursor fixture adapter options are invalid");
  }
  const availability = input.availability ?? { status: "ready" };
  if (
    availability === null
    || typeof availability !== "object"
    || Array.isArray(availability)
    || (availability.status === "ready" && Object.keys(availability).length !== 1)
    || (
      availability.status === "unavailable"
      && (
        typeof availability.reason !== "string"
        || availability.reason.trim().length === 0
        || Object.keys(availability).some((key) => !["status", "reason"].includes(key))
      )
    )
    || !["ready", "unavailable"].includes(availability.status)
  ) {
    throw new Error("Cursor fixture adapter availability is invalid");
  }
  const availabilityDelayMs = input.availabilityDelayMs ?? 0;
  const submitDelayMs = input.submitDelayMs ?? 0;
  if (
    !Number.isSafeInteger(availabilityDelayMs)
    || availabilityDelayMs < 0
    || !Number.isSafeInteger(submitDelayMs)
    || submitDelayMs < 0
  ) {
    throw new Error("Cursor fixture adapter delays must be non-negative integers");
  }
  return deepFreeze({ availability: { ...availability }, availabilityDelayMs, submitDelayMs });
}

export class CursorFixtureAdapter implements RemoteAgentAdapter {
  readonly id = "cursor_fixture";
  readonly name = "cursor_fixture";
  readonly #serializedEnvelopes: readonly string[];
  readonly #remoteTranscripts: RemoteTranscriptSource;
  readonly #options: Required<CursorFixtureOptions>;
  readonly #remoteJobsByKey = new Map<string, RemoteFixtureJob>();
  readonly #remoteJobsById = new Map<string, RemoteFixtureJob>();
  readonly #cancellations = new Map<string, { remoteJobId: string; observation: RemoteExecutionObservation }>();
  #nextEnvelope = 0;

  constructor(
    serializedEnvelopes: readonly string[],
    remoteTranscripts: RemoteTranscriptSource = {},
    options: CursorFixtureOptions = {},
  ) {
    if (!Array.isArray(serializedEnvelopes) || serializedEnvelopes.some((value) => typeof value !== "string")) {
      throw new Error("Cursor fixture adapter accepts scripted serialized envelopes only");
    }
    if (
      remoteTranscripts === null
      || typeof remoteTranscripts !== "object"
      || Array.isArray(remoteTranscripts)
      || Object.values(remoteTranscripts).some((transcript) => !Array.isArray(transcript) || transcript.length === 0)
    ) {
      throw new Error("Cursor fixture adapter accepts scripted remote transcripts only");
    }
    this.#serializedEnvelopes = Object.freeze([...serializedEnvelopes]);
    this.#options = parseFixtureOptions(options);
    this.#remoteTranscripts = deepFreeze(Object.fromEntries(
      Object.entries(remoteTranscripts).map(([key, transcript]) => [key, [...transcript]]),
    ));
    for (const transcript of Object.values(this.#remoteTranscripts)) {
      const remoteJobId = this.remoteJobIdAt(transcript[0]);
      if (remoteJobId === undefined) continue;
      if (this.#remoteJobsById.has(remoteJobId)) {
        throw new Error(`Remote execution observation reuses remote job ${remoteJobId}`);
      }
      this.#remoteJobsById.set(remoteJobId, { transcript, nextCursor: 1, rehydrated: true });
    }
    for (const property of ["id", "name"] as const) {
      Object.defineProperty(this, property, {
        value: this[property],
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }
    for (const method of immutableEntrypoints) {
      Object.defineProperty(this, method, {
        value: CursorFixtureAdapter.prototype[method],
        writable: false,
        configurable: false,
      });
    }
    if (new.target === CursorFixtureAdapter) shippedCursorFixtureAdapters.add(this);
    Object.preventExtensions(this);
  }

  async availability(): Promise<AdapterAvailability> {
    if (this.#options.availabilityDelayMs > 0) await delay(this.#options.availabilityDelayMs);
    return this.#options.availability;
  }

  async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    const serialized = this.#serializedEnvelopes[this.#nextEnvelope];
    if (serialized === undefined) {
      return { status: "failed", output: "", error: "Fixture envelope is unavailable", transient: false };
    }
    this.#nextEnvelope += 1;
    try {
      const result = parseAgentResultEnvelope(serialized);
      if (
        request.maxOutputBytes !== undefined
        && Buffer.byteLength(result.status === "needs_input" ? "" : result.output) > request.maxOutputBytes
      ) {
        return { status: "failed", output: "", error: "Fixture output exceeds maxOutputBytes", transient: false };
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "failed",
        output: "",
        error: "Agent result protocol error",
        transient: false,
        diagnostics: [message],
      };
    }
  }

  async submitRemote(input: RemoteExecutionRequest): Promise<RemoteExecutionObservation> {
    if (this.#options.submitDelayMs > 0) await delay(this.#options.submitDelayMs);
    const request = parseRemoteExecutionRequest(input);
    const requestBytes = canonicalRequestBytes(request);
    const existing = this.#remoteJobsByKey.get(request.idempotencyKey);
    if (existing) {
      if (existing.requestBytes !== requestBytes) {
        throw new Error(`Remote submission idempotency key ${request.idempotencyKey} was reused with a different request`);
      }
      return this.observationAt(existing, 0);
    }
    const transcript = this.#remoteTranscripts[request.idempotencyKey];
    if (!transcript) {
      throw new Error(`Remote fixture transcript is unavailable for idempotency key ${request.idempotencyKey}`);
    }
    const first = this.parseJobObservation(transcript[0]);
    if (first.cursor !== 0) {
      throw new Error(`Remote execution observation cursor must start at 0; received ${first.cursor}`);
    }
    const job = this.#remoteJobsById.get(first.remoteJobId);
    if (job && job.transcript !== transcript) {
      throw new Error(`Remote execution observation reuses remote job ${first.remoteJobId}`);
    }
    const rehydratedJob = job ?? { transcript, nextCursor: 1 };
    rehydratedJob.requestBytes = requestBytes;
    rehydratedJob.rehydrated = false;
    this.#remoteJobsByKey.set(request.idempotencyKey, rehydratedJob);
    this.#remoteJobsById.set(first.remoteJobId, rehydratedJob);
    return first;
  }

  async pollRemote(input: { remoteJobId: string; cursor: number }): Promise<RemoteExecutionObservation> {
    const request = this.parsePollRequest(input);
    const job = this.#remoteJobsById.get(request.remoteJobId);
    if (!job) throw new Error(`Remote execution observation job ${request.remoteJobId} is unknown`);
    if (request.cursor !== job.nextCursor) {
      if (job.rehydrated && request.cursor >= 1) {
        job.nextCursor = request.cursor;
      } else {
        throw new Error(`Remote execution observation cursor ${request.cursor} is invalid; expected ${job.nextCursor}`);
      }
    }
    const observation = this.observationAt(job, request.cursor, request.remoteJobId);
    job.nextCursor += 1;
    job.rehydrated = false;
    return observation;
  }

  async cancelRemote(input: { remoteJobId: string; idempotencyKey: string }): Promise<RemoteExecutionObservation> {
    if (
      !input
      || typeof input.remoteJobId !== "string"
      || input.remoteJobId.trim().length === 0
      || typeof input.idempotencyKey !== "string"
      || input.idempotencyKey.trim().length === 0
      || Object.keys(input).some((key) => !["remoteJobId", "idempotencyKey"].includes(key))
    ) {
      throw new Error("Remote cancellation request is invalid");
    }
    const existing = this.#cancellations.get(input.idempotencyKey);
    if (existing) {
      if (existing.remoteJobId !== input.remoteJobId) {
        throw new Error(`Remote cancellation idempotency key ${input.idempotencyKey} was reused for another job`);
      }
      return existing.observation;
    }
    const job = this.#remoteJobsById.get(input.remoteJobId);
    if (!job) throw new Error(`Remote execution observation job ${input.remoteJobId} is unknown`);
    let cursor = job.nextCursor;
    if (job.rehydrated) {
      const cancellationCursor = job.transcript.findIndex((value, index) => (
        index >= job.nextCursor && this.parseJobObservation(value).status === "cancelled"
      ));
      if (cancellationCursor >= 0) cursor = cancellationCursor;
    }
    const observation = this.observationAt(job, cursor, input.remoteJobId);
    if (observation.status !== "cancelled") {
      throw new Error(`Remote execution observation at cursor ${cursor} is not cancelled`);
    }
    job.nextCursor = cursor + 1;
    job.rehydrated = false;
    this.#cancellations.set(input.idempotencyKey, { remoteJobId: input.remoteJobId, observation });
    return observation;
  }

  private parsePollRequest(input: { remoteJobId: string; cursor: number }): { remoteJobId: string; cursor: number } {
    if (
      !input
      || typeof input.remoteJobId !== "string"
      || input.remoteJobId.trim().length === 0
      || !Number.isSafeInteger(input.cursor)
      || input.cursor < 0
      || Object.keys(input).some((key) => !["remoteJobId", "cursor"].includes(key))
    ) {
      throw new Error("Remote observation poll request is invalid");
    }
    return input;
  }

  private parseJobObservation(value: unknown): RemoteExecutionObservation {
    return deepFreeze(parseRemoteExecutionObservation(value));
  }

  private remoteJobIdAt(value: unknown): string | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const remoteJobId = (value as { remoteJobId?: unknown }).remoteJobId;
    return typeof remoteJobId === "string" && remoteJobId.trim().length > 0 ? remoteJobId.trim() : undefined;
  }

  private observationAt(job: RemoteFixtureJob, cursor: number, remoteJobId?: string): RemoteExecutionObservation {
    const value = job.transcript[cursor];
    if (value === undefined) {
      throw new Error(`Remote execution observation ${cursor} is unavailable`);
    }
    const observation = this.parseJobObservation(value);
    if (observation.cursor !== cursor) {
      throw new Error(`Remote execution observation cursor ${observation.cursor} does not match requested cursor ${cursor}`);
    }
    if (remoteJobId !== undefined && observation.remoteJobId !== remoteJobId) {
      throw new Error(`Remote execution observation job ${observation.remoteJobId} does not match ${remoteJobId}`);
    }
    return observation;
  }
}

const shippedEntrypoints = Object.freeze({
  availability: CursorFixtureAdapter.prototype.availability,
  submitRemote: CursorFixtureAdapter.prototype.submitRemote,
  pollRemote: CursorFixtureAdapter.prototype.pollRemote,
  cancelRemote: CursorFixtureAdapter.prototype.cancelRemote,
});

for (const method of immutableEntrypoints) {
  Object.defineProperty(CursorFixtureAdapter.prototype, method, {
    value: shippedEntrypoints[method],
    writable: false,
    configurable: false,
  });
}
Object.freeze(CursorFixtureAdapter.prototype);

export function isShippedCursorFixtureAdapter(value: unknown): value is CursorFixtureAdapter {
  if (
    value === null
    || typeof value !== "object"
    || !shippedCursorFixtureAdapters.has(value)
    || Object.getPrototypeOf(value) !== CursorFixtureAdapter.prototype
  ) return false;
  return immutableEntrypoints.every((method) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, method);
    return descriptor?.value === shippedEntrypoints[method]
      && descriptor.writable === false
      && descriptor.configurable === false;
  });
}
