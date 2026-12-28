import { useAuth } from "@clerk/react";
import { StartIssueResponseSchema, type IssueAction, type IssueParams, type StartIssueRequest } from "@remote-agent/server/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { getIssueKey, getIssuePath } from "@/hooks/api/issues/use-issue";
import { apiFetch } from "@/lib/api/fetch";

export function useStartIssue(params: IssueParams) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = getIssueKey(params);
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (action: IssueAction) => {
      // An answer from before the start would show it as not started.
      await queryClient.cancelQueries({ queryKey });
      return StartIssueResponseSchema.parse(await apiFetch(getIssuePath(params), { getToken, method: "POST", body: JSON.stringify({ action } satisfies StartIssueRequest) }));
    },
    onSuccess: (started) => queryClient.setQueryData(queryKey, started),
  });
  return { startIssue: (action: IssueAction) => mutate(action), isPending, error };
}
