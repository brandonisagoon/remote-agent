import {
  IssueIdentifierSchema,
  IssueLinkSchema,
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
  /** Only once it's ready. */
  links: z.array(IssueLinkSchema),
  hasApp: z.boolean(),
});
export type IssueDetailResponse = z.infer<typeof IssueDetailResponseSchema>;
