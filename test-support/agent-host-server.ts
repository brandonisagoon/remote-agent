/** The parts of the server that use the agent host, quick to start and with a chosen moment to crash.
 * `bun agent-host-server.ts '<AgentHostServerInput>'`. What it streamed is added to updates.jsonl. */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { applyPragmas, createPrismaClient } from "../apps/server/prisma.ts";
import { startInstructionDelivery } from "../apps/server/services/sessions/inbox.ts";
import { recoverCrashedTurns } from "../apps/server/services/sessions/interrupted-turns.ts";
import { createAcpxSessionRuntime } from "../apps/server/transports/acpx/index.ts";
import { AgentHostClient } from "../apps/server/transports/agent-host/client.ts";
import { agentHostFolder } from "../lib/agent-host.ts";
import type { AgentHost } from "../types/runtime/agent-host.ts";
import { testConfig } from "./config.ts";

export interface AgentHostServerInput {
  directory: string;
  databaseUrl: string;
  /** Right after sending `startTurn`, once the turn's start is saved, once the update with this number is
   * passed on, or once the turn's end is saved but not confirmed. */
  crashAt?: "startTurn" | "started" | number | "finished";
}

if (import.meta.main) {
  const { directory, databaseUrl, crashAt } = JSON.parse(process.argv[2]!) as AgentHostServerInput;
  const crash = () => process.kill(process.pid, "SIGKILL");
  const config = testConfig({
    databaseUrl, installRoot: directory, acpxStateDir: path.join(directory, "acpx"),
    acpxAgentCommands: { codex: [process.execPath, path.join(import.meta.dir, "interruptible-agent.ts"), directory] },
  });
  config.repository = { ...config.repository, root: directory, worktreeRoot: directory };
  config.repositories = { [config.repository.id]: config.repository };

  const prisma = createPrismaClient(databaseUrl);
  await applyPragmas(prisma);
  const client = await AgentHostClient.connect(agentHostFolder(directory));
  const host = new Proxy<AgentHost>(client, { get: (target, name: keyof AgentHost) => {
    if (name === "startTurn" && crashAt === "startTurn") return (request: Parameters<AgentHost["startTurn"]>[0]) => {
      void target.startTurn(request);
      crash();
    };
    // This agent asks nothing before it's crashed, so only the end is confirmed.
    if (name === "confirmEvents" && crashAt === "finished") return async () => crash();
    const value = target[name];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  await recoverCrashedTurns(prisma, client.openTurns.map(({ turnId }) => turnId));
  const runtime = createAcpxSessionRuntime(prisma, config, { host, openTurns: client.openTurns });
  runtime.subscribeAll((event) => {
    if (event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" && event.update.content.type === "text") {
      appendFileSync(path.join(directory, "updates.jsonl"), `${JSON.stringify({ id: event.id, text: event.update.content.text })}\n`);
      if (event.id.endsWith(`:${crashAt}`)) crash();
    }
    if (event.kind === "turn" && event.phase === crashAt) crash();
  });
  startInstructionDelivery(prisma, runtime, config);
  setInterval(() => {}, 60_000);
  console.log("ready");
}
