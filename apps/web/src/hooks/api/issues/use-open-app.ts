import { useAuth } from "@clerk/react";
import { IssueAppLinkResponseSchema, type IssueParams } from "@remote-agent/server/contracts";
import { useMutation } from "@tanstack/react-query";

import { getIssuePath } from "@/hooks/api/issues/use-issue";
import { ApiError, apiFetch } from "@/lib/api/fetch";

/** Goes to the issue's app with a link that signs in once. */
export function useOpenApp(params: IssueParams) {
  const { getToken } = useAuth();
  const { mutate, isPending, error } = useMutation({
    mutationFn: async () => {
      // Starting the app can take longer than one request may.
      for (let attempt = 0; attempt < 6; attempt++) {
        const answer = IssueAppLinkResponseSchema.parse(await apiFetch(`${getIssuePath(params)}/app`, { getToken, method: "POST" }));
        if ("url" in answer) return answer.url;
      }
      throw new ApiError("The app is taking too long to start. Try again in a minute.");
    },
    onSuccess: (url) => window.location.assign(url),
  });
  return { openApp: () => mutate(), isPending, error };
}
