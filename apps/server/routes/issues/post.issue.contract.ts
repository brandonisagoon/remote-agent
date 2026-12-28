import type { z } from "zod";

import { IssueResponseSchema } from "./get.issue.contract.ts";

/** 202, whether this request started it or it was already started. */
export const StartIssueResponseSchema = IssueResponseSchema;
export type StartIssueResponse = z.infer<typeof StartIssueResponseSchema>;
