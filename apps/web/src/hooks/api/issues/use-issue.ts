import { useAuth } from "@clerk/react";
import { IssueDetailResponseSchema, type IssueParams } from "@remote-agent/server/contracts";
import { useQuery } from "@tanstack/react-query";

import { hasStatus } from "@/lib/api/error-message";
import { apiFetch } from "@/lib/api/fetch";

const POLL_MS = 2000;

export const getIssuePath = ({ repositoryId, issue }: IssueParams) =>
  `/api/issues/${encodeURIComponent(repositoryId)}/${encodeURIComponent(issue)}`;
export const getIssueKey = ({ repositoryId, issue }: IssueParams) => ["issues", "entity", repositoryId, issue];

/** Looks again every 2 seconds while the issue is being opened, or couldn't be read. */
export function useIssue(params: IssueParams, { enabled }: { enabled: boolean }) {
  const { getToken } = useAuth();
  const { data, error } = useQuery({
    queryKey: getIssueKey(params),
    queryFn: async ({ signal }) => IssueDetailResponseSchema.parse(await apiFetch(getIssuePath(params), { getToken, signal })),
    enabled,
    // Counted from each answer, so a slow one can't be overtaken by the next.
    refetchInterval: ({ state }) => {
      if (hasStatus(state.error, 401, 403, 404)) return false;
      return !state.data || state.data.issue.state === "running" ? POLL_MS : false;
    },
    // So that it opens when it's ready, even if you're in another tab.
    refetchIntervalInBackground: true,
  });
  return { data, error };
}
