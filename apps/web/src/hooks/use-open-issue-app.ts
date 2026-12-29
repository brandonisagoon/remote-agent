import { useEffect, useState } from "react";
import type { IssueAction, IssueDetailResponse } from "@remote-agent/server/contracts";

type IssueApp = IssueDetailResponse["apps"][number];
type Options = { apps: IssueApp[]; running: boolean; failed: boolean; startIssue: (action: IssueAction) => void };

/** Opens the issue in an app. If the server has to make something first, that opens it once it's there. */
export function useOpenIssueApp({ apps, running, failed, startIssue }: Options) {
  const [waitingFor, setWaitingFor] = useState<string>();
  const [opened, setOpened] = useState<string>();

  const go = ({ name, url }: IssueApp) => {
    setWaitingFor(undefined);
    setOpened(name);
    window.location.assign(url!);
  };
  useEffect(() => {
    if (!waitingFor || running) return;
    if (failed) return setWaitingFor(undefined);
    const app = apps.find(({ name }) => name === waitingFor);
    if (app?.url) go(app);
  }, [waitingFor, running, failed, apps]);

  const open = (app: IssueApp) => {
    if (app.url) return go(app);
    setWaitingFor(app.name);
    startIssue(app.action);
  };
  return { openIn: open, opened };
}
