import { IssueOpeningStepSchema, type IssueOpeningResponse } from "@remote-agent/shared-types";
import { z } from "zod";

import type { IssueOpening } from "../../../../generated/prisma/client.ts";
import type { IssueDetail } from "../../services/issues/index.ts";
import type { IssueDetailResponse } from "./get.issue.contract.ts";

function toIssueOpeningResponse(opening: IssueOpening): IssueOpeningResponse {
  return {
    id: opening.id,
    repositoryId: opening.repositoryId,
    issueIdentifier: opening.issueIdentifier,
    state: opening.state,
    action: opening.action,
    steps: z.array(IssueOpeningStepSchema).parse(opening.steps),
    error: opening.error,
    startedAt: opening.startedAt.toISOString(),
    createdAt: opening.createdAt.toISOString(),
    updatedAt: opening.updatedAt.toISOString(),
  };
}

export function toIssueDetailResponse({ opening, ...detail }: IssueDetail): IssueDetailResponse {
  return { ...detail, opening: opening && toIssueOpeningResponse(opening) };
}
