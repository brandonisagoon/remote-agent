import path from "node:path";

import { agentHostFolder } from "../lib/agent-host.ts";
import { configFilePath, type ServerConfig } from "../lib/config.ts";
import { installLayout } from "./paths.ts";
import { runOrThrow } from "./run.ts";
import { agentHostDefinition, agentHostLabel, serviceLabel, supervisor } from "./supervisor/index.ts";
import { syncTree } from "./sync-tree.ts";

const effects = { run: runOrThrow, sync: syncTree, supervisor };

/** Makes the agent host's service match the config, before the server (re)starts. One that's installed is left
 * running, because restarting it cuts off every turn. It has its own copy of the app, which updates don't touch. */
export async function syncAgentHost(config: ServerConfig, bun: string, { run, sync, supervisor } = effects): Promise<void> {
  const service = supervisor();
  const label = agentHostLabel(config.serviceName);
  const installed = await service.registered(label);
  if (installed === Boolean(config.agentHost)) return;
  if (!config.agentHost) {
    await service.stop(serviceLabel(config.serviceName));
    await service.uninstall(label);
    return;
  }
  if (process.platform === "win32") throw new Error("machine.acpx.agentHost isn't supported on Windows");
  const layout = installLayout(config.installRoot);
  const folder = agentHostFolder(config.installRoot);
  const appRoot = path.join(folder, "app");
  sync(layout.app, appRoot);
  await run(bun, ["install", "--silent"], { cwd: appRoot });
  // Its agents and the host's would share the same conversations.
  await service.stop(serviceLabel(config.serviceName));
  await service.install(agentHostDefinition({
    serviceName: config.serviceName, appRoot, configFile: configFilePath(), logFile: path.join(layout.state, "agent-host.log"),
    folder, acpxStateDir: config.acpxStateDir, installRoot: config.installRoot,
  }));
}
