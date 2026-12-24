import { z } from "zod";

/**
 * Parsed before event-specific schemas so replay protection also applies to
 * event types the service intentionally ignores.
 */
export const LinearWebhookEnvelopeSchema = z.object({
  type: z.string(),
  action: z.string(),
  webhookTimestamp: z.number().int(),
});

/** Present only on changes read by catch-up; Linear never sends it. */
export const LinearCatchUpSchema = z.object({
  /** `updatedAt` of the changed item when it was read. */
  observedAt: z.string(),
  /** A receipt newer than this already covers the change; null means any receipt does. */
  handledAfter: z.string().nullable(),
});

export type LinearWebhookEnvelope = z.infer<typeof LinearWebhookEnvelopeSchema>;
