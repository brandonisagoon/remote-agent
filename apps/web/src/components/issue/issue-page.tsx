import { useEffect } from "react";
import type { IssueParams } from "@remote-agent/server/contracts";

import { buttonClass, mainButtonClass } from "@/components/button";
import { IssueSteps } from "@/components/issue/issue-steps";
import { Page, Problem } from "@/components/page";
import { WrongAccount } from "@/components/wrong-account";
import { useIssue, useOpenApp, useStartIssue } from "@/hooks/api/issues";
import { errorMessage, hasStatus } from "@/lib/api/error-message";

export function IssuePage(params: IssueParams) {
  const start = useStartIssue(params);
  const app = useOpenApp(params);
  const { data, error } = useIssue(params, { enabled: !start.isPending });

  useEffect(() => {
    document.title = params.issue;
  }, [params.issue]);

  if ([error, start.error, app.error].some((problem) => hasStatus(problem, 403))) return <WrongAccount />;
  const problem = start.error ?? app.error ?? error;
  if (!data) {
    return (
      <Page meta={params.issue} title={problem ? "Couldn’t open this issue" : "Looking it up…"}>
        {problem && <Problem>{errorMessage(problem)}</Problem>}
      </Page>
    );
  }

  const { issue, opening, links, hasApp } = data;
  const busy = start.isPending || app.isPending;
  const canStart = issue.state === "new" || issue.state === "failed";
  return (
    <Page meta={`${issue.identifier} · ${issue.status}`} title={issue.title}>
      {issue.state === "closed" && <p>This issue is closed, so there&rsquo;s nothing to start.</p>}
      {issue.state === "new" && (
        <p>Not started. Starting makes everything it needs, which takes about a minute. No agent runs until you send its first message.</p>
      )}
      {opening && (issue.state === "running" || issue.state === "failed") && <IssueSteps steps={opening.steps} state={opening.state} />}
      {issue.state === "running" && <p>You can close this page. The links go on the issue too.</p>}
      {issue.state === "failed" && opening?.error && <Problem>{opening.error}</Problem>}
      {problem && <Problem>{errorMessage(problem)}</Problem>}

      <nav className="flex flex-wrap gap-2.5">
        {canStart && (
          <button type="button" className={mainButtonClass} disabled={busy} onClick={start.startIssue}>
            {start.isPending ? "Starting…" : issue.state === "failed" ? "Try again" : "Start"}
          </button>
        )}
        {issue.state === "ready" && hasApp && (
          <button type="button" className={mainButtonClass} disabled={busy} onClick={app.openApp}>
            {app.isPending ? "Starting the app…" : "App"}
          </button>
        )}
        {links.map(({ label, url, desktop }) => (
          <a key={url} href={url} className={`${buttonClass} ${desktop ? "handheld:hidden" : ""}`}>
            {label}
          </a>
        ))}
        <a href={issue.url} className={buttonClass}>
          Linear
        </a>
      </nav>
    </Page>
  );
}
