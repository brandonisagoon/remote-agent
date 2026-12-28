import { useEffect } from "react";
import { useAuth } from "@clerk/react";
import type { IssueParams } from "@remote-agent/server/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { buttonClass, mainButtonClass } from "@/components/button";
import { IssueSteps } from "@/components/issue/issue-steps";
import { Page, Problem } from "@/components/page";
import { WrongAccount } from "@/components/wrong-account";
import { ApiError } from "@/lib/api/fetch";
import { fetchAppLink, fetchIssue, startIssue } from "@/lib/api/issues";

const POLL_MS = 2000;

export function IssuePage({ repositoryId, issue }: IssueParams) {
  const params = { repositoryId, issue };
  const { getToken } = useAuth();
  const client = useQueryClient();
  const queryKey = ["issue", repositoryId, issue];

  const start = useMutation({
    mutationFn: async () => {
      // An answer from before the start would show it as not started.
      await client.cancelQueries({ queryKey });
      return startIssue(params, getToken);
    },
    onSuccess: (started) => client.setQueryData(queryKey, started),
  });
  const app = useMutation({
    mutationFn: () => fetchAppLink(params, getToken),
    onSuccess: (url) => window.location.assign(url),
  });
  const { data, error } = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchIssue(params, getToken, signal),
    enabled: !start.isPending,
    // Counted from each answer, so a slow one can't be overtaken by the next.
    refetchInterval: ({ state }) => {
      if (state.error instanceof ApiError && [401, 403, 404].includes(state.error.status ?? 0)) return false;
      return !state.data || state.data.state === "running" ? POLL_MS : false;
    },
  });

  useEffect(() => {
    document.title = issue;
  }, [issue]);

  if ([error, start.error, app.error].some((problem) => problem instanceof ApiError && problem.status === 403)) return <WrongAccount />;
  if (!data && !error) return <Page meta={issue} title="Looking it up…" />;

  const busy = start.isPending || app.isPending;
  const problem = start.error ?? app.error ?? error;
  const canStart = data?.state === "new" || data?.state === "failed";
  return (
    <Page meta={data ? `${issue} · ${data.status}` : issue} title={data?.title ?? "Couldn’t open this issue"}>
      {data?.state === "closed" && <p>This issue is closed, so there&rsquo;s nothing to start.</p>}
      {data?.state === "new" && (
        <p>Not started. Starting makes everything it needs, which takes about a minute. No agent runs until you send its first message.</p>
      )}
      {data && <IssueSteps steps={data.steps} running={data.state === "running"} />}
      {data?.state === "running" && <p>You can close this page. The links go on the issue too.</p>}
      {data?.error && <Problem>{data.error}</Problem>}
      {problem && <Problem>{problem.message}</Problem>}

      {data && (
        <nav className="flex flex-wrap gap-2.5">
          {canStart && (
            <button type="button" className={mainButtonClass} disabled={busy} onClick={() => start.mutate()}>
              {start.isPending ? "Starting…" : data.state === "failed" ? "Try again" : "Start"}
            </button>
          )}
          {data.state === "ready" && data.hasApp && (
            <button type="button" className={mainButtonClass} disabled={busy} onClick={() => app.mutate()}>
              {app.isPending ? "Starting the app…" : "App"}
            </button>
          )}
          {data.links.map(({ label, url, desktop }) => (
            <a key={url} href={url} className={`${buttonClass} ${desktop ? "handheld:hidden" : ""}`}>
              {label}
            </a>
          ))}
          <a href={data.url} className={buttonClass}>
            Linear
          </a>
        </nav>
      )}
    </Page>
  );
}
