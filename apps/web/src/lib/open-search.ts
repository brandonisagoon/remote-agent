import { IssueIdentifierSchema, RepositoryIdSchema } from "@remote-agent/shared-types";
import { z } from "zod";

/** The address Linear opens: `/open?repository=<id>&issue=<ID>`. Anything wrong counts as missing, and the page asks for it. */
export const OpenSearchSchema = z.object({
  repository: RepositoryIdSchema.optional().catch(undefined),
  issue: z.string().trim().toUpperCase().pipe(IssueIdentifierSchema).optional().catch(undefined),
});
export type OpenSearch = z.infer<typeof OpenSearchSchema>;
