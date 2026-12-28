import { useEffect } from "react";
import type { IssueParams } from "@remote-agent/server/contracts";

import { IssueSteps } from "@/components/issue/issue-steps";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { WrongAccount } from "@/components/wrong-account";
import { useIssue, useOpenApp, useStartIssue } from "@/hooks/api/issues";
import { useOpenWhenReady } from "@/hooks/use-open-when-ready";
import { errorMessage, hasStatus } from "@/lib/api/error-message";
import { isHandheld } from "@/lib/handheld";

const goTo = (url: string) => () => window.location.assign(url);

/** What can be done with an issue, from the keyboard. Enter starts it, and its first link opens once it's ready. */
export function IssueCommandBar(params: IssueParams) {
  const start = useStartIssue(params);
  const app = useOpenApp(params);
  const { data, error } = useIssue(params, { enabled: !start.isPending });
  const links = (data?.links ?? []).filter(({ desktop }) => !(desktop && isHandheld));
  const [firstLink] = links;
  const state = data?.issue.state;
  const opened = useOpenWhenReady({ state, starting: start.isPending, url: firstLink?.url });

  useEffect(() => {
    document.title = params.issue;
  }, [params.issue]);

  if ([error, start.error, app.error].some((problem) => hasStatus(problem, 403))) return <WrongAccount />;
  const problem = start.error ?? app.error ?? error;
  const running = start.isPending || state === "running";
  const failed = state === "failed" && !running;
  return (
    <main className="mx-auto max-w-[640px] px-4 pt-[clamp(24px,16vh,180px)] pb-10">
      <Command label={`Commands for ${params.issue}`}>
        <header className="px-4 pt-3 pb-1">
          <p className="text-sm text-muted">{data ? `${data.issue.identifier} · ${data.issue.status}` : params.issue}</p>
          <h1 className="font-semibold break-words">{data?.issue.title ?? (problem ? "Couldn’t open this issue" : "Looking it up…")}</h1>
        </header>
        <CommandInput autoFocus placeholder="What do you want to do?" />
        {data?.opening && (running || failed) && (
          <div className="max-h-64 overflow-y-auto border-b px-4">
            <IssueSteps steps={data.opening.steps} state={data.opening.state} />
          </div>
        )}
        {(problem || (failed && data?.opening?.error)) && (
          <p role="alert" className="max-h-64 overflow-y-auto border-b px-4 py-3 font-mono text-sm break-words whitespace-pre-wrap text-destructive">
            {problem ? errorMessage(problem) : data?.opening?.error}
          </p>
        )}
        {opened && <p role="status" className="px-4 pt-3 text-muted">Opened in {firstLink?.label}. You can close this tab.</p>}
        <CommandList>
          {data && <CommandEmpty>Nothing matches.</CommandEmpty>}
          {/* Stays selected while it runs, so that pressing Enter again does nothing. */}
          {data && (running || state === "new" || failed) && (
            <CommandItem value="start" keywords={["work", "open", "try again"]} onSelect={() => !running && start.startIssue()}>
              {running ? "Setting it up…" : failed ? "Try again" : "Start work"}
              <span className="text-sm text-muted">{running && !isHandheld ? "Opens when it’s ready" : !running && !isHandheld ? "Then opens it" : ""}</span>
            </CommandItem>
          )}
          {!running && links.map(({ label, url }) => (
            <CommandItem key={url} value={`Open in ${label}`} onSelect={goTo(url)}>
              Open in {label}
            </CommandItem>
          ))}
          {state === "ready" && data?.hasApp && (
            <CommandItem value="Open the app" onSelect={() => !app.isPending && app.openApp()}>
              {app.isPending ? "Starting the app…" : "Open the app"}
              <span className="text-sm text-muted">Signed in</span>
            </CommandItem>
          )}
          {data && (
            <CommandItem value="Open in Linear" onSelect={goTo(data.issue.url)}>
              Open in Linear
            </CommandItem>
          )}
        </CommandList>
        <footer className="flex gap-4 border-t px-4 py-2 text-xs text-muted">
          <span>↑↓ to move</span>
          <span>↵ to choose</span>
        </footer>
      </Command>
    </main>
  );
}
