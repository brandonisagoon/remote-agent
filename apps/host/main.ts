/** The agent host: `bun apps/host/main.ts --folder <folder> --acpx-state <folder> --install-root <folder>`. */
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { agentHostSocket, agentHostStore } from "../../lib/agent-host.ts";
import { acquireProcessLock, processLockPath } from "../../lib/process-lock.ts";
import { AcpxAgentHost } from "./agent-host.ts";
import { HostSocketServer } from "./socket-server.ts";
import { HostStore } from "./store.ts";

const PRUNE_MS = 60 * 60_000;
const SAVE_PROCESSES_MS = 1_000;
/** Uninstalling the service waits 10 seconds for it. */
const STOP_MS = 8_000;

const { values } = parseArgs({ options: { folder: { type: "string" }, "acpx-state": { type: "string" }, "install-root": { type: "string" } } });
const { folder, "acpx-state": stateDir, "install-root": installRoot } = values;
if (!folder || !stateDir || !installRoot) throw new Error("--folder, --acpx-state and --install-root are required");

mkdirSync(folder, { recursive: true });
chmodSync(folder, 0o700);
const lock = acquireProcessLock(processLockPath("host", [path.resolve(stateDir)]), `the agents in ${stateDir}`);
const store = new HostStore(agentHostStore(folder));
store.interruptRunningTurns();
store.prune();
setInterval(() => store.prune(), PRUNE_MS);
const host = new AcpxAgentHost({ stateDir, installRoot });
void (async () => {
  while (true) {
    await host.saveProcesses().catch((error) => console.error("Couldn't save which processes the agents run:", error));
    await Bun.sleep(SAVE_PROCESSES_MS);
  }
})();
const server = new HostSocketServer(host, store);
await server.listen(agentHostSocket(folder));
console.log(`agent host ${store.hostId} listening in ${folder}`);

async function stop(signal: string): Promise<void> {
  console.log(`Received ${signal}, stopping`);
  await Promise.race([server.stop(), Bun.sleep(STOP_MS)]);
  store.close();
  lock.release();
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
