import type {
  AdapterAvailability,
  AgentRequest,
  AgentResult,
  ProfileAwareAgentAdapter,
} from "./adapter.js";
import { parseAgentResultEnvelope } from "./result-contract.js";

export class OpenRouterFixtureAdapter implements ProfileAwareAgentAdapter {
  readonly id = "openrouter_fixture";
  readonly name = "openrouter_fixture";
  private readonly serializedEnvelopes: readonly string[];
  private nextEnvelope = 0;

  constructor(serializedEnvelopes: readonly string[]) {
    if (!Array.isArray(serializedEnvelopes) || serializedEnvelopes.some((value) => typeof value !== "string")) {
      throw new Error("OpenRouter fixture adapter accepts scripted serialized envelopes only");
    }
    this.serializedEnvelopes = Object.freeze([...serializedEnvelopes]);
  }

  async availability(): Promise<AdapterAvailability> {
    return { status: "ready" };
  }

  async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    const serialized = this.serializedEnvelopes[this.nextEnvelope];
    if (serialized === undefined) {
      return { status: "failed", output: "", error: "Fixture envelope is unavailable", transient: false };
    }
    this.nextEnvelope += 1;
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
}
