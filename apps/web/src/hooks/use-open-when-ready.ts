import { useEffect, useRef, useState } from "react";
import type { IssueDetailResponse } from "@remote-agent/server/contracts";

type Options = { state?: IssueDetailResponse["issue"]["state"]; starting: boolean; url?: string };

/** Opens the link once the work that was going on while the page was open is done. True after that. */
export function useOpenWhenReady({ state, starting, url }: Options): boolean {
  const waiting = useRef(false);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (starting || state === "running") waiting.current = true;
    else if (state === "failed") waiting.current = false;
    else if (state === "ready" && waiting.current) {
      waiting.current = false;
      if (!url) return;
      setOpened(true);
      window.location.assign(url);
    }
  }, [state, starting, url]);
  return opened;
}
