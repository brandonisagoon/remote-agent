import {
  IssueAppResponseSchema,
  IssueResponseSchema,
  StartIssueResponseSchema,
  type IssueParams,
  type IssueResponse,
  type StartIssueResponse,
} from "@remote-agent/server/contracts";

import { ApiError, apiFetch, type GetToken } from "@/lib/api/fetch";

const issuePath = ({ repositoryId, issue }: IssueParams) =>
  `/api/issues/${encodeURIComponent(repositoryId)}/${encodeURIComponent(issue)}`;

export function fetchIssue(params: IssueParams, getToken: GetToken, signal: AbortSignal): Promise<IssueResponse> {
  return apiFetch(issuePath(params), { schema: IssueResponseSchema, getToken, signal });
}

export function startIssue(params: IssueParams, getToken: GetToken): Promise<StartIssueResponse> {
  return apiFetch(issuePath(params), { schema: StartIssueResponseSchema, getToken, method: "POST" });
}

/** A link that opens the app signed in, once. Starting the app can take longer than one request may. */
export async function fetchAppLink(params: IssueParams, getToken: GetToken): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const answer = await apiFetch(`${issuePath(params)}/app`, { schema: IssueAppResponseSchema, getToken, method: "POST" });
    if ("url" in answer) return answer.url;
  }
  throw new ApiError("The app is taking too long to start. Try again in a minute.");
}
