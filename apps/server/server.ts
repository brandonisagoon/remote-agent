import { createApp } from "./app.ts";
import { rmSync } from "node:fs";
import path from "node:path";
import { agentHostFolder, agentHostIds, agentHostIsRunning } from "../../lib/agent-host.ts";
import { configFilePath, readConfig } from "../../lib/config.ts";
import { applyPragmas, createPrismaClient } from "./prisma.ts";
import { createAcpxSessionRuntime } from "./transports/acpx/index.ts";
import { AgentHosts } from "./transports/agent-host/hosts.ts";
import { startAcpIpcServer } from "./acp/ipc-server.ts";
import { SharedTurns } from "./acp/shared-turns.ts";
import { acquireRuntimeOwnership } from "./services/sessions/runtime-owner.ts";
import { createPlanCaptureInterceptor } from "./services/sessions/plan-capture.ts";
import { startRuntimeEventProjection } from "./services/sessions/runtime-events/projection.ts";
import { remoteAgentMcpServer } from "./mcp/register.ts";
import { startControlSocket } from "./control-socket.ts";
import { startDeltaThreadWatchers } from "./services/delta/thread-watcher.ts";
import { startIssueOpenings } from "./services/issues/index.ts";
import { startInstructionDelivery } from "./services/sessions/inbox.ts";
import { recoverCrashedTurns, takeOverFromHost } from "./services/sessions/interrupted-turns.ts";
import { stopRepositoryCommands } from "./services/launches/repository-command.ts";
import { startCloseCleanup } from "./services/tasks/cleanup-on-close.ts";
import { startLinearCatchUp } from "./integrations/linear/catch-up.ts";
import { keepAgentsMentionable } from "./integrations/linear/app-auth.ts";
import { startPlacementDelivery, routingRequest } from "./services/tasks/routing.ts";

const configFile = configFilePath();
const config = readConfig(configFile);
const prisma = createPrismaClient(config.databaseUrl);
await applyPragmas(prisma);
const runtimeOwnership = acquireRuntimeOwnership(config);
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
const shared = new SharedTurns(prisma, agentRuntime);
const acpIpcServer = await startAcpIpcServer({ config, runtime: agentRuntime, prisma, shared });
const stopDeltaThreadWatchers = startDeltaThreadWatchers({ prisma, config, runtime: agentRuntime, shared });
const stopInstructionDelivery = startInstructionDelivery(prisma, agentRuntime, config);
// Drains the lifecycle journal into Linear (mirror state, checkpoint
// comments) and prunes it; without this the journal grows unbounded.
const stopProjection = startRuntimeEventProjection({
  config,
  prisma,
  runtime: agentRuntime,
});

const stopIssueOpenings = startIssueOpenings({ prisma, config, runtime: agentRuntime });

const app = createApp({ config, agentRuntime, prisma });
const localApp = createApp({ config, agentRuntime, prisma, trustLocal: true });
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

const stopKeepingAgentsMentionable = keepAgentsMentionable(config);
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
  await stopIssueOpenings();
  await stopDeltaThreadWatchers();
  const cleanupStopped = stopCloseCleanup();
  await stopRepositoryCommands();
  await cleanupStopped;
  stopKeepingAgentsMentionable();
  await stopLinearCatchUp();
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
