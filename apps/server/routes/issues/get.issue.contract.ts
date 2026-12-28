import {
  IssueAppResponseSchema,
  IssueIdentifierSchema,
  IssueOpeningResponseSchema,
  IssueResponseSchema,
  RepositoryIdSchema,
} from "@remote-agent/shared-types";
import { z } from "zod";

export const IssueParamsSchema = z.object({
  repositoryId: RepositoryIdSchema,
  issue: IssueIdentifierSchema,
});
export type IssueParams = z.infer<typeof IssueParamsSchema>;

export const IssueDetailResponseSchema = z.object({
  issue: IssueResponseSchema,
  /** Null if the server never opened it. */
  opening: IssueOpeningResponseSchema.nullable(),
  /** The branch of the worktree it's worked on in. Null until its setup is finished. */
  worktree: z.string().nullable(),
  /** What it can be opened in. Empty if it's closed. */
  apps: z.array(IssueAppResponseSchema),
  canStartAgent: z.boolean(),
  agentStarted: z.boolean(),
  hasPreview: z.boolean(),
});
export type IssueDetailResponse = z.infer<typeof IssueDetailResponseSchema>;
