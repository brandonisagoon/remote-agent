import { z } from "zod";

import { IssueOpeningStateSchema, type IssueOpeningState } from "../generated/schemas/enums/IssueOpeningState.schema";
import { IssueOpeningResultSchema } from "../generated/schemas/variants/result/IssueOpening.result";

// ============================================
// Enums
// ============================================

export { IssueOpeningStateSchema };
export type { IssueOpeningState };

// ============================================
// Response Schemas
// ============================================

export const IssueOpeningStepSchema = z.object({
  step: z.string().min(1),
  message: z.string(),
});
export type IssueOpeningStep = z.infer<typeof IssueOpeningStepSchema>;

const { id, repositoryId, issueIdentifier, state, action, error } = IssueOpeningResultSchema.shape;

/** The last time an issue was opened. Its process stays on the server. */
export const IssueOpeningResponseSchema = z.object({
  id,
  repositoryId,
  issueIdentifier,
  state,
  action,
  steps: z.array(IssueOpeningStepSchema),
  error,
  startedAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type IssueOpeningResponse = z.infer<typeof IssueOpeningResponseSchema>;
