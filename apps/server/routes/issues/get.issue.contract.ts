import {
  IssueIdentifierSchema,
  IssueLinkSchema,
  IssueStateSchema,
  IssueStepSchema,
  RepositoryIdSchema,
  WebUrlSchema,
} from "@remote-agent/shared-types";
import { z } from "zod";

export const IssueParamsSchema = z.object({
  repositoryId: RepositoryIdSchema,
  issue: IssueIdentifierSchema,
});
export type IssueParams = z.infer<typeof IssueParamsSchema>;

export const IssueResponseSchema = IssueParamsSchema.extend({
  title: z.string(),
  /** The tracker's own name for it, such as "On Course". */
  status: z.string(),
  url: WebUrlSchema,
  state: IssueStateSchema,
  /** Only while it's running or failed. */
  steps: z.array(IssueStepSchema),
  /** Why it failed. */
  error: z.string().optional(),
  /** Only once it's ready. */
  links: z.array(IssueLinkSchema),
  hasApp: z.boolean(),
});
export type IssueResponse = z.infer<typeof IssueResponseSchema>;
