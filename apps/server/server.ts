import { startComputeCollection } from "./services/tasks/compute-worker.ts";
import { createApp } from "./app.ts";
import { rmSync } from "node:fs";
import path from "node:path";
import { agentHostFolder, agentHostIds, agentHostIsRunning } from "../../lib/agent-host.ts";
import { configFilePath, readConfig, readConfigDatabaseUrl, readServiceFile } from "../../lib/config.ts";
import { assertBootToolingPolicy, bootToolingSelections } from "./services/tasks/tooling-releases.ts";
import { applyPragmas, createPrismaClient } from "./prisma.ts";
import { createAcpxSessionRuntime } from "./transports/acpx/index.ts";
import { AgentHosts } from "./transports/agent-host/hosts.ts";
import { startAcpIpcServer } from "./acp/ipc-server.ts";
import { acquireRuntimeOwnership } from "./services/sessions/runtime-owner.ts";
import { recoverInterruptedCallbacks } from "./services/tasks/tooling-callback-recovery.ts";
import { createPlanCaptureInterceptor } from "./services/sessions/plan-capture.ts";
import { startRuntimeEventProjection } from "./services/sessions/runtime-events/projection.ts";
import { remoteAgentMcpServer } from "./mcp/register.ts";
import { startControlSocket } from "./control-socket.ts";
import { startDeltaThreadWatchers } from "./services/delta/thread-watcher.ts";
import { startInstructionDelivery } from "./services/sessions/inbox.ts";
import { recoverCrashedTurns, takeOverFromHost } from "./services/sessions/interrupted-turns.ts";
import { stopRepositoryCommands } from "./services/launches/repository-command.ts";
import { startCloseCleanup } from "./services/tasks/cleanup-on-close.ts";
import { startLinearCatchUp } from "./integrations/linear/catch-up.ts";
import { startPlacementDelivery, routingRequest } from "./services/tasks/routing.ts";

// Durable tooling selections are read before policy resolution, so restart
// uses each repository's exact selected commit instead of its moving ref.
const configFile = configFilePath();
const prisma = createPrismaClient(readConfigDatabaseUrl(configFile));
await applyPragmas(prisma);
const toolingRevisions = await bootToolingSelections({ prisma, configuredRepositoryIds: Object.keys(readServiceFile(configFile).repositories) });
const config = readConfig(configFile, { toolingRevisions });
await assertBootToolingPolicy({ prisma, config });
const runtimeOwnership = acquireRuntimeOwnership(config);
// Before any runtime, worker or listener: repair only callbacks whose server
// process provably exited; everything else stays blocked with a diagnosis.
const callbackRecovery = await recoverInterruptedCallbacks({ prisma }).catch(error => ({ repaired: [], blocked: [{ operationId: "*", reason: error instanceof Error ? error.message : String(error) }] }));
if (callbackRecovery.repaired.length || callbackRecovery.blocked.length) console.warn(`Tooling callback recovery: ${JSON.stringify(callbackRecovery)}`);
if (!config.agentHost) for (const id of agentHostIds(config.installRoot)) {
  const folder = agentHostFolder(config.installRoot, id);
  if (await agentHostIsRunning(folder)) throw new Error(`An agent host is still running in ${folder}. Stop it before this server runs agents itself`);
  await takeOverFromHost(prisma, folder);
}
if (!config.agentHost) rmSync(path.join(config.installRoot, "hosts"), { recursive: true, force: true });
const agentHost = config.agentHost ? await AgentHosts.connect(prisma, config) : undefined;
await recoverCrashedTurns(prisma, agentHost?.openTurns.map(({ turnId }) => turnId));
const agentRuntime = createAcpxSessionRuntime(prisma, config, {
  onPermissionRequest: createPlanCaptureInterceptor({ prisma, config }),
  // Every session discovers remote-agent's own tools (delegate_session,
  // register_thread) as MCP tools; they call back over the control socket.
  mcpServers: [remoteAgentMcpServer()],
  host: agentHost,
  openTurns: agentHost?.openTurns,
});
const acpIpcServer = await startAcpIpcServer({ config, runtime: agentRuntime, prisma });
const stopDeltaThreadWatchers = startDeltaThreadWatchers({ prisma, config, runtime: agentRuntime });
const stopInstructionDelivery = startInstructionDelivery(prisma, agentRuntime, config);
// Drains the lifecycle journal into Linear (mirror state, checkpoint
// comments) and prunes it; without this the journal grows unbounded.
const stopProjection = startRuntimeEventProjection({
  config,
  prisma,
  runtime: agentRuntime,
});

const app = createApp({ config, agentRuntime, prisma });
const localApp = createApp({ config, agentRuntime, prisma, trustLocal: true });
const stopComputeCollection = startComputeCollection({ prisma, config, runtime: agentRuntime });
const stopCloseCleanup = startCloseCleanup({ prisma, config, runtime: agentRuntime });
const stopPlacementDelivery = startPlacementDelivery(prisma, routingRequest(config, (request) => localApp.fetch(request)));

const server = Bun.serve({
  hostname: config.hostname,
  port: config.port,
  fetch: app.fetch,
});
// Same routes for same-machine callers (sessions' MCP tools, later the CLI
// and GUI), gated by socket permissions instead of the API key.
const controlSocket = await startControlSocket({
  path: config.controlIpcPath,
  app: localApp,
});

const stopLinearCatchUp = startLinearCatchUp({
  prisma,
  config,
  agentRuntime,
  healthy: async () => (await localApp.request("/health")).ok,
});

console.log(`remote-agent listening on http://${config.hostname}:${config.port}`);

// Close the database explicitly on shutdown so WAL checkpoints flush rather
// than being left for the next process to recover.
async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, shutting down`);
  stopInstructionDelivery();
  stopPlacementDelivery();
  await stopDeltaThreadWatchers();
  const cleanupStopped = stopCloseCleanup();
  await stopRepositoryCommands();
  await cleanupStopped;
  await stopLinearCatchUp();
  await stopComputeCollection();
  await stopProjection();
  await controlSocket.close();
  await acpIpcServer.close();
  await agentRuntime.shutdown();
  agentHost?.close();
  await server.stop();
  await prisma.$disconnect();
  runtimeOwnership.release();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
