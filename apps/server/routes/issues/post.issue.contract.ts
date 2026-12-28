import { IssueActionSchema } from "@remote-agent/shared-types";
import { z } from "zod";

import { IssueDetailResponseSchema } from "./get.issue.contract.ts";

export const StartIssueRequestSchema = z.object({ action: IssueActionSchema });
export type StartIssueRequest = z.infer<typeof StartIssueRequestSchema>;

/** 202, whether this request started it or it was already started. */
export const StartIssueResponseSchema = IssueDetailResponseSchema;
export type StartIssueResponse = z.infer<typeof StartIssueResponseSchema>;
