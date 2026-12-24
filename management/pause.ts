import type { ServerConfig } from "../lib/config.ts";

type Server = Pick<ServerConfig, "port" | "apiKey" | "agentHost">;
interface PauseOptions { timeoutMs?: number; pollMs?: number; log?: (line: string) => void }

/** `stopsAgents` is for a server whose agent host is about to be turned off. */
const post = (server: Server, action: "pause" | "resume") =>
  fetch(`http://127.0.0.1:${server.port}/api/server/${action}${server.agentHost ? "" : "?stopsAgents=true"}`, {
    method: "POST", headers: { authorization: `Bearer ${server.apiKey}` }, signal: AbortSignal.timeout(15_000),
  });

/** Holds new turns before a restart, once nothing is merging or cleaning up. The other running turns
 * are cut off by the restart and continued after it. False if a merge or cleanup outlasted the wait. */
export async function pauseServer(server: Server, { timeoutMs = 20 * 60_000, pollMs = 5_000, log = () => {} }: PauseOptions = {}): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  let waiting = "";
  while (true) {
    let answer: { paused: boolean; waitingFor: string[] };
    try {
      const response = await post(server, "pause");
      if (!response.ok) throw new Error(response.status === 404 ? "the running version can't pause" : `HTTP ${response.status}`);
      answer = await response.json() as typeof answer;
    } catch (error) {
      // Down, broken or older: an update may be the fix, so carry on.
      log(`restarting without a pause: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    if (answer.paused) return true;
    if (Date.now() >= until) return false;
    const sessions = answer.waitingFor.join(", ");
    if (sessions !== waiting) log(`waiting for a merge or cleanup in ${sessions}`);
    waiting = sessions;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** The pause lifts itself in a few minutes anyway, so a failure here is fine. */
export async function resumeServer(server: Server): Promise<void> {
  await post(server, "resume").catch(() => undefined);
}
