import type { AgentAdapter, AgentRequest, AgentResult } from "./adapter.js";

export class FakeAdapter implements AgentAdapter {
  readonly name = "fake";

  async start(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
    if (signal.aborted) return { status: "cancelled", output: "" };
    return { status: "completed", output: `Fake agent completed: ${request.prompt}`, exitCode: 0 };
  }
}
