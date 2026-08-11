import type {
  AdapterAvailability,
  AgentRequest,
  AgentResult,
  ProfileAwareAgentAdapter,
} from "./adapter.js";

export class FakeAdapter implements ProfileAwareAgentAdapter {
  readonly id = "fake";
  readonly name = "fake";
  private nextScriptedResult = 0;

  constructor(private readonly scriptedResults: readonly AgentResult[] = []) {}

  async availability(): Promise<AdapterAvailability> {
    return { status: "ready" };
  }

  async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    const scripted = this.scriptedResults[this.nextScriptedResult];
    if (scripted !== undefined) {
      this.nextScriptedResult += 1;
      return scripted;
    }
    return {
      status: "completed",
      output: `Fake agent completed: ${request.prompt}`,
      artifacts: [],
      exitCode: 0,
    };
  }
}
