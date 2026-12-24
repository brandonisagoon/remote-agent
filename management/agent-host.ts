import path from "node:path";

import { agentHostFolder, agentHostIsRunning } from "../lib/agent-host.ts";
import { configFilePath, type ServerConfig } from "../lib/config.ts";
import { installLayout } from "./paths.ts";
import { pauseServer } from "./pause.ts";
import { runOrThrow } from "./run.ts";
import { agentHostDefinition, agentHostLabel, serviceLabel, supervisor } from "./supervisor/index.ts";
import { syncTree } from "./sync-tree.ts";

const effects = { run: runOrThrow, sync: syncTree, supervisor, pause: pauseServer };

/** Makes the agent host's service match the config, before the server (re)starts. One that's running is left
 * alone, because restarting it cuts off every turn. It has its own copy of the app, which updates don't touch. */
export async function syncAgentHost(config: ServerConfig, bun: string, { run, sync, supervisor, pause } = effects): Promise<void> {
  const service = supervisor();
  const label = agentHostLabel(config.serviceName);
  const installed = await service.registered(label);
  const folder = agentHostFolder(config.installRoot);
  // Its registration can be left from an install that failed, so that alone doesn't say it runs.
  if (config.agentHost ? installed && await agentHostIsRunning(folder) : !installed) return;
  if (!(await pause(config))) throw new Error("The agent host wasn't changed: a merge or cleanup is still running");
  if (!config.agentHost) {
    await service.stop(serviceLabel(config.serviceName));
    await service.uninstall(label);
    return;
  }
  if (process.platform === "win32") throw new Error("machine.acpx.agentHost isn't supported on Windows");
  const layout = installLayout(config.installRoot);
  const appRoot = path.join(folder, "app");
  sync(layout.app, appRoot);
  await run(bun, ["install", "--silent"], { cwd: appRoot });
  // Its agents and the host's would share the same conversations.
  await service.stop(serviceLabel(config.serviceName));
  await service.install(agentHostDefinition({
    serviceName: config.serviceName, appRoot, configFile: configFilePath(), logFile: layout.agentHostLog,
    folder, acpxStateDir: config.acpxStateDir, installRoot: config.installRoot,
  }));
}
