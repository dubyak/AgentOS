export interface IntakePolicyEnvelope {
  source: string;
  workflow: string;
  project?: string;
}

export function shouldAutoReady(envelope: IntakePolicyEnvelope): boolean {
  return envelope.source === "openclaw_article"
    && envelope.workflow === "article"
    && envelope.project === "personal-knowledge";
}
