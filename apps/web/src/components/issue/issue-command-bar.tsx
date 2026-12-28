import { useEffect } from "react";
import { ArrowUpRight, LoaderCircle, Play, RotateCw } from "lucide-react";
import type { IssueParams } from "@remote-agent/server/contracts";

import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { WrongAccount } from "@/components/wrong-account";
import { useIssue, useOpenApp, useStartIssue } from "@/hooks/api/issues";
import { useOpenWhenReady } from "@/hooks/use-open-when-ready";
import { errorMessage, hasStatus } from "@/lib/api/error-message";
import { isHandheld } from "@/lib/handheld";

const goTo = (url: string) => () => window.location.assign(url);
const spinner = <LoaderCircle className="motion-safe:animate-spin" />;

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
    document.title = data ? `${params.issue}: ${data.issue.title}` : params.issue;
  }, [params.issue, data]);

  if ([error, start.error, app.error].some((problem) => hasStatus(problem, 403))) return <WrongAccount />;
  const running = start.isPending || state === "running";
  const failed = state === "failed" && !running;
  const requestError = start.error ?? app.error ?? error;
  const problem = requestError ? errorMessage(requestError) : failed ? data?.opening?.error : undefined;
  const step = state === "running" ? data?.opening?.steps.at(-1)?.message : undefined;
  return (
    <main className="mx-auto max-w-xl px-4 pt-[20vh]">
      <Command loop label={params.issue} className="h-auto rounded-xl border shadow-2xl">
        <CommandInput autoFocus placeholder={data ? `${data.issue.identifier}: ${data.issue.title}` : params.issue} />
        {problem && (
          <p role="alert" className="max-h-64 overflow-y-auto border-b px-4 py-3 font-mono text-xs break-words whitespace-pre-wrap text-destructive">
            {problem}
          </p>
        )}
        <CommandList>
          {data && <CommandEmpty>Nothing matches.</CommandEmpty>}
          <CommandGroup>
            {!data && !problem && <CommandItem value="loading">{spinner} Looking it up…</CommandItem>}
            {/* Stays selected while it runs, so that pressing Enter again does nothing. */}
            {data && (running || state === "new" || failed) && (
              <CommandItem value="start" keywords={["work", "try again"]} onSelect={() => !running && start.startIssue()}>
                {running ? spinner : failed ? <RotateCw /> : <Play />}
                <span aria-live="polite">{running ? (step ?? "Starting…") : failed ? "Try Again" : "Start Work"}</span>
              </CommandItem>
            )}
            {!running && links.map(({ label, url }) => (
              <CommandItem key={url} value={`Open in ${label}`} onSelect={goTo(url)}>
                <ArrowUpRight />
                Open in {label}
                {opened && url === firstLink?.url && <CommandShortcut className="tracking-normal">Opened. You can close this tab</CommandShortcut>}
              </CommandItem>
            ))}
            {state === "ready" && data?.hasApp && (
              <CommandItem value="Open Local Preview" keywords={["app", "run", "dev server"]} onSelect={() => !app.isPending && app.openApp()}>
                {app.isPending ? spinner : <Play />}
                {app.isPending ? "Starting the local preview…" : "Open Local Preview"}
              </CommandItem>
            )}
            {data && (
              <CommandItem value="Open in Linear" onSelect={goTo(data.issue.url)}>
                <ArrowUpRight />
                Open in Linear
              </CommandItem>
            )}
          </CommandGroup>
        </CommandList>
      </Command>
    </main>
  );
}
