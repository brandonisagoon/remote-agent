import { useAuth } from "@clerk/react";
import { IssueAppLinkResponseSchema, type IssueParams } from "@remote-agent/server/contracts";
import { useMutation } from "@tanstack/react-query";

import { getIssuePath } from "@/hooks/api/issues/use-issue";
import { ApiError, apiFetch } from "@/lib/api/fetch";

/** Browsers only allow a new tab right when something is chosen, so it's opened before there's a link for it. */
function openWaitingTab(): Window | null {
  const tab = window.open("", "_blank");
  if (!tab) return null;
  tab.opener = null;
  tab.document.title = "Starting Local Preview…";
  tab.document.documentElement.style.colorScheme = "light dark";
  tab.document.body.style.font = "14px system-ui";
  tab.document.body.textContent = "Starting Local Preview…";
  return tab;
}

/** Opens the issue's app in a new tab, with a link that signs in once. */
export function useOpenApp(params: IssueParams) {
  const { getToken } = useAuth();
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (_tab: Window | null) => {
      // Starting the app can take longer than one request may.
      for (let attempt = 0; attempt < 6; attempt++) {
        const answer = IssueAppLinkResponseSchema.parse(await apiFetch(`${getIssuePath(params)}/app`, { getToken, method: "POST" }));
        if ("url" in answer) return answer.url;
      }
      throw new ApiError("The app is taking too long to start. Try again in a minute.");
    },
    // Without a tab, the browser blocked it.
    onSuccess: (url, tab) => tab ? tab.location.replace(url) : window.location.assign(url),
    onError: (_error, tab) => tab?.close(),
  });
  return { openApp: () => mutate(openWaitingTab()), isPending, error };
}
