import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { agentHostFolder, agentHostIds, agentHostIsRunning, agentHostPointer, currentAgentHost, greetAgentHost, nextAgentHost, sharedProtocol, type PROTOCOLS } from "../lib/agent-host.ts";
import { configFilePath, type ServerConfig } from "../lib/config.ts";
import { installLayout } from "./paths.ts";
import { pauseServer } from "./pause.ts";
import { runOrThrow } from "./run.ts";
import { agentHostDefinition, agentHostLabel, serviceLabel, supervisor } from "./supervisor/index.ts";
import { syncTree } from "./sync-tree.ts";

const effects = { run: runOrThrow, sync: syncTree, supervisor, pause: pauseServer, greet: greetAgentHost };

const PROTOCOL_FILE = path.join("lib", "agent-host-protocol.json");
/** What the host runs, and what it says to the server. A test checks that nothing it imports is missing. */
export function hostCode(appRoot: string): string[] {
  const inFolder = (folder: string, name: RegExp) => existsSync(path.join(appRoot, folder))
    ? readdirSync(path.join(appRoot, folder)).filter((file) => name.test(file) && !file.endsWith(".test.ts")).sort().map((file) => path.join(folder, file)) : [];
  return [
    ...inFolder(path.join("apps", "host"), /\.ts$/), ...inFolder("patches", /^acpx@/),
    ...[path.join("lib", "agent-host.ts"), PROTOCOL_FILE, path.join("lib", "process-lock.ts"), path.join("types", "runtime", "agent-host.ts")].filter((file) => existsSync(path.join(appRoot, file))),
  ];
}
export const HOST_PACKAGES = ["acpx", "@agentclientprotocol/sdk", "zod"];

/** The same for two copies of the app whose hosts would behave the same. */
export function agentHostVersion(appRoot: string): string {
  const hash = createHash("sha256");
  for (const file of hostCode(appRoot)) hash.update(`${file}\0`).update(readFileSync(path.join(appRoot, file))).update("\0");
  const manifest = path.join(appRoot, "package.json");
  const { dependencies = {} } = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) as { dependencies?: Record<string, string> } : {};
  for (const name of HOST_PACKAGES) hash.update(`${name}@${dependencies[name]}\0`);
  return hash.digest("hex").slice(0, 16);
}

/** The new server must be able to talk to the hosts that are running, which finish their turns under it. */
export async function assertAgentHostCompatibility(config: Pick<ServerConfig, "agentHost" | "installRoot">, input: { repository: string; revision: string }, { run } = effects): Promise<void> {
  if (!config.agentHost) return;
  const file = PROTOCOL_FILE.replaceAll(path.sep, "/");
  // A version without the file only speaks the first one.
  const server = await run("git", ["-C", input.repository, "show", `${input.revision}:${file}`]).then((source) => (JSON.parse(source) as typeof PROTOCOLS).server, () => [1]);
  for (const id of agentHostIds(config.installRoot)) {
    const installed = path.join(agentHostFolder(config.installRoot, id), "app", PROTOCOL_FILE);
    const { host } = existsSync(installed) ? JSON.parse(readFileSync(installed, "utf8")) as typeof PROTOCOLS : { host: [1] };
    if (sharedProtocol(server, host) === undefined) {
      throw new Error(`Agent host ${id} speaks version ${host.join(" or ")}, and the new server ${server.join(" or ")}. Update to a version in between first`);
    }
  }
}

/** Installs a host for the app's code next to the one that's running, if that code changed. The server isn't affected
 * until `syncAgentHost`. If it doesn't work, it's removed and nothing has changed. */
export async function prepareAgentHost(config: ServerConfig, bun: string, { run, sync, supervisor, greet } = effects): Promise<void> {
  const { installRoot } = config;
  const layout = installLayout(installRoot);
  const wanted = agentHostVersion(layout.app);
  const works = async (id: string) => await supervisor().registered(agentHostLabel(config.serviceName, id)) && await agentHostIsRunning(agentHostFolder(installRoot, id));
  const isWanted = (id: string) => agentHostVersion(path.join(agentHostFolder(installRoot, id), "app")) === wanted;

  const next = nextAgentHost(installRoot);
  if (config.agentHost && next && isWanted(next) && await works(next)) return;
  // From an update that failed.
  if (next) await removeAgentHost(config, next, supervisor);
  rmSync(agentHostPointer(installRoot, "next"), { force: true });
  if (!config.agentHost) return;
  if (process.platform === "win32") throw new Error("machine.acpx.agentHost isn't supported on Windows");

  const current = currentAgentHost(installRoot), ids = agentHostIds(installRoot);
  // One that doesn't answer is installed again in its own folder, because its turns are saved there.
  const repairs = !(await works(current));
  if (!repairs && isWanted(current)) return;
  const id = repairs ? current : String(Math.max(...ids.map(Number)) + 1);
  const folder = agentHostFolder(installRoot, id), appRoot = path.join(folder, "app");
  // First, so that a server that starts now leaves it alone, and the next update removes it if this one dies.
  mkdirSync(path.dirname(folder), { recursive: true });
  if (!repairs) writeFileSync(agentHostPointer(installRoot, "next"), id);
  try {
    sync(layout.app, appRoot);
    await run(bun, ["install", "--silent"], { cwd: appRoot });
    await supervisor().install(agentHostDefinition({
      id, serviceName: config.serviceName, appRoot, configFile: configFilePath(), logFile: layout.agentHostLog,
      folder, acpxStateDir: config.acpxStateDir, installRoot,
    }));
    const { server } = JSON.parse(readFileSync(path.join(layout.app, PROTOCOL_FILE), "utf8")) as typeof PROTOCOLS;
    await greet(folder, server);
  } catch (error) {
    if (!repairs) {
      await removeAgentHost(config, id, supervisor);
      rmSync(agentHostPointer(installRoot, "next"), { force: true });
    }
    throw error;
  }
}

/** Makes the agent hosts match the config and the app, just before the server (re)starts. The server then moves
 * sessions to the new host as their turns end, and removes the old one. */
export async function syncAgentHost(config: ServerConfig, bun: string, dependencies = effects): Promise<void> {
  const { installRoot } = config;
  if (config.agentHost) {
    await prepareAgentHost(config, bun, dependencies);
    const next = agentHostPointer(installRoot, "next");
    if (existsSync(next)) renameSync(next, agentHostPointer(installRoot, "current"));
    return;
  }
  const service = dependencies.supervisor();
  const installed: string[] = [];
  for (const id of agentHostIds(installRoot)) if (await service.registered(agentHostLabel(config.serviceName, id))) installed.push(id);
  if (!installed.length) return;
  if (!(await dependencies.pause(config))) throw new Error("The agent host wasn't changed: a merge or cleanup is still running");
  await service.stop(serviceLabel(config.serviceName));
  // The server takes their turns over from the folders.
  for (const id of installed) await service.uninstall(agentHostLabel(config.serviceName, id));
}

export function uninstallAgentHost(config: Pick<ServerConfig, "serviceName">, id: string): Promise<void> {
  return supervisor().uninstall(agentHostLabel(config.serviceName, id));
}

async function removeAgentHost(config: ServerConfig, id: string, service: typeof supervisor): Promise<void> {
  await service().uninstall(agentHostLabel(config.serviceName, id));
  rmSync(agentHostFolder(config.installRoot, id), { recursive: true, force: true });
}
