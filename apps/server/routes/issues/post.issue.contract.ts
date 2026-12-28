import type { z } from "zod";

import { IssueDetailResponseSchema } from "./get.issue.contract.ts";

/** 202, whether this request started it or it was already started. */
export const StartIssueResponseSchema = IssueDetailResponseSchema;
export type StartIssueResponse = z.infer<typeof StartIssueResponseSchema>;
