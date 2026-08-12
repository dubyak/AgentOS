import { z } from "zod";

import { workflowModeSchema } from "../workflows/definition.js";

export const WORK_STATES = [
  "inbox",
  "ready",
  "running",
  "needs_input",
  "needs_review",
  "blocked",
  "failed",
  "cancelled",
  "completed",
] as const;

export const WORKFLOWS = [
  "general",
  "article",
  "presentation",
  "meeting_followup",
  "slack_task",
  "research",
  "coding",
  "strategy",
] as const;

export const CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"] as const;

export const workStateSchema = z.enum(WORK_STATES);
export const workflowSchema = z.enum(WORKFLOWS);
export const classificationSchema = z.enum(CLASSIFICATIONS);

export const intakeEnvelopeSchema = z.object({
  source: z.string().trim().min(1),
  source_event_id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  workflow: workflowSchema,
  payload: z.json(),
  source_url: z.url().optional(),
  requested_engine: z.string().trim().min(1).optional(),
  classification: classificationSchema.optional(),
  project: z.string().trim().min(1).optional(),
  metadata: z.record(z.string(), z.json()).optional(),
  mode: workflowModeSchema.optional(),
  yolo: z.boolean().optional(),
}).superRefine((envelope, context) => {
  if (envelope.mode === "plan_only" && envelope.yolo === true) {
    context.addIssue({
      code: "custom",
      message: "plan_only mode cannot be used with YOLO",
      path: ["yolo"],
    });
  }
});

export const workItemSchema = intakeEnvelopeSchema.safeExtend({
  id: z.string().min(1),
  state: workStateSchema,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

export type IntakeEnvelope = z.infer<typeof intakeEnvelopeSchema>;
export type WorkItem = z.infer<typeof workItemSchema>;
export type WorkState = z.infer<typeof workStateSchema>;
export type Workflow = z.infer<typeof workflowSchema>;
export type Classification = z.infer<typeof classificationSchema>;

export function parseIntakeEnvelope(value: unknown): IntakeEnvelope {
  return intakeEnvelopeSchema.parse(value);
}
