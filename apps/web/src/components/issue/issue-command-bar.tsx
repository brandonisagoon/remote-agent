import { useEffect, useState, type ReactNode } from "react";
import { AppWindow, ArrowUpRight, Folders, LoaderCircle, MessageSquareMore, MessageSquarePlus, Play } from "lucide-react";
import type { IssueParams } from "@remote-agent/server/contracts";

import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { WrongAccount } from "@/components/wrong-account";
import { useIssue, useOpenApp, useStartIssue } from "@/hooks/api/issues";
import { useOpenIssueApp } from "@/hooks/use-open-issue-app";
import { errorMessage, hasStatus } from "@/lib/api/error-message";
import { isHandheld } from "@/lib/handheld";
import { truncateMiddle } from "@/lib/truncate-middle";
import { cn } from "@/lib/utils";

type Row = { name: string; icon: ReactNode; onSelect: () => void; note?: ReactNode; keywords?: string[]; busy?: string | false };

const MAX_WORKTREE = 24;
const BACKGROUND_TASK = "Start Background Task";
const goTo = (url: string) => () => window.location.assign(url);

/** Where the issue is worked on. Lighter while there's no worktree, and with another icon once an agent has a thread there. */
function Place({ repository, worktree, hasThread }: { repository: string; worktree?: string | null; hasThread?: boolean }) {
  const Icon = hasThread ? MessageSquareMore : Folders;
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", !worktree && "opacity-60")}>
      <Icon role="img" aria-label={hasThread ? "Existing Thread" : "Worktree"} className="size-3.5" />
      <span className="truncate" title={worktree ?? undefined}>{repository} / {worktree ? truncateMiddle(worktree, MAX_WORKTREE) : "create worktree"}</span>
    </span>
  );
}

/** What can be done with an issue, from the keyboard. Every way to work on it sets it up first if that's needed. */
export function IssueCommandBar(params: IssueParams) {
  const start = useStartIssue(params);
  const preview = useOpenApp(params);
  const { data, error } = useIssue(params, { enabled: !start.isPending });
  const state = data?.issue.state;
  const running = start.isPending || state === "running";
  const failed = !running && (state === "failed" || Boolean(start.error));
  const apps = data && !isHandheld ? data.apps : [];
  const { openIn, opened } = useOpenIssueApp({ apps, running, failed, startIssue: start.startIssue });
  const prompt = apps.find(({ name }) => name === opened)?.promptUrl;
  const promptRow = `Add Prompt in ${opened}`;
  const [selected, setSelected] = useState("");
  // The row that was chosen, which shows how it's going.
  const [chosen, setChosen] = useState<string>();

  // It's what comes next after opening the project there.
  useEffect(() => {
    if (prompt) setSelected(promptRow);
  }, [prompt, promptRow]);
  useEffect(() => {
    document.title = data ? `${params.issue}: ${data.issue.title}` : params.issue;
  }, [params.issue, data]);

  if ([error, start.error, preview.error].some((problem) => hasStatus(problem, 403))) return <WrongAccount />;
  const requestError = start.error ?? preview.error ?? error;
  const problem = requestError ? errorMessage(requestError) : failed ? data?.opening?.error : undefined;
  const step = (state === "running" && data?.opening?.steps.at(-1)?.message) || "Starting…";
  const place = <Place repository={params.repositoryId} worktree={data?.worktree} />;

  const work: Row[] = data ? [
    ...(prompt ? [{ name: promptRow, icon: <MessageSquarePlus />, note: "After Project Opens", onSelect: goTo(prompt) }] : []),
    ...apps.map((app) => ({
      name: `Open in ${app.name}`,
      icon: <ArrowUpRight />,
      note: data.agentStarted && app.action === "create_thread" ? <Place repository={params.repositoryId} worktree={data.worktree} hasThread /> : place,
      onSelect: () => openIn(app),
    })),
    ...(data.canStartAgent ? [{ name: BACKGROUND_TASK, icon: <Play />, note: place, keywords: ["agent", "work"], onSelect: () => start.startIssue("start_agent") }] : []),
    ...(data.hasPreview ? [{
      name: "Open Local Preview", icon: <AppWindow />, keywords: ["app", "run", "dev server"], busy: preview.isPending && "Starting Local Preview…", onSelect: preview.openApp,
    }] : []),
  ] : [];
  // Only the chosen row stays, so it's still selected afterwards. There's none if it was started from another page.
  const going = work.find(({ name }) => name === chosen) ?? { name: "running", icon: null, onSelect: () => {} };
  const rows: Row[] = [
    ...(running && data ? [{ ...going, busy: step }] : work),
    ...(data ? [{ name: "Open in Linear", icon: <ArrowUpRight />, onSelect: goTo(data.issue.url) }] : problem ? [] : [{ name: "loading", icon: null, busy: "Loading…", onSelect: () => {} }]),
  ];
  return (
    <main className="mx-auto max-w-xl px-4 pt-[20vh]">
      <Command loop label={params.issue} value={selected} onValueChange={setSelected} className="h-auto rounded-xl border shadow-2xl">
        <CommandInput autoFocus placeholder={data ? `${data.issue.identifier}: ${data.issue.title}` : params.issue} />
        {problem && (
          <p role="alert" className="max-h-64 overflow-y-auto border-b px-4 py-3 font-mono text-xs break-words whitespace-pre-wrap text-destructive">
            {problem}
          </p>
        )}
        <CommandList>
          {data && <CommandEmpty>Nothing matches.</CommandEmpty>}
          <CommandGroup>
            {rows.map(({ name, icon, note, keywords, busy, onSelect }) => (
              <CommandItem key={name} value={name} keywords={keywords} onSelect={() => {
                if (busy) return;
                setChosen(name);
                onSelect();
              }}>
                {busy ? <LoaderCircle className="motion-safe:animate-spin" /> : icon}
                <span aria-live="polite" className={busy ? undefined : "shrink-0"}>{busy || name}</span>
                {!busy && note && <CommandShortcut className="flex min-w-0 items-center gap-1.5 pl-4 tracking-normal">{note}</CommandShortcut>}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </main>
  );
}
