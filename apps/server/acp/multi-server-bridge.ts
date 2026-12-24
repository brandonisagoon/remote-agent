import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

import type { ServerConfig } from "../../../lib/config.ts";
import { MultiServerAcpAgent } from "./multi-server-agent.ts";
import { ReconnectingServer } from "./reconnecting-server.ts";

/** Runs until the client leaves. A server that restarts is reconnected to without the client noticing. */
export async function startMultiServerBridge(
  configs: ServerConfig[],
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  if (new Set(configs.map((config) => config.acpIpcPath)).size !== configs.length) {
    throw new Error("Each Remote Agent ACP config must point to a different server socket");
  }
  const servers = configs.map((config) => new ReconnectingServer(config.configFile, config.acpIpcPath));
  try {
    for (const server of servers) await server.connect();
    const client = new acp.AgentSideConnection((client) => {
      for (const server of servers) server.attach(client);
      return new MultiServerAcpAgent(configs.map((config, index) => ({
        name: config.configFile,
        roots: Object.values(config.repositories).flatMap((repo) => [repo.root, repo.worktreeRoot, ...(repo.worktreeCommandRoot ? [repo.worktreeCommandRoot] : [])]),
        connection: servers[index]!,
      })));
    }, acp.ndJsonStream(Writable.toWeb(output), Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>));
    await client.closed;
  } finally {
    for (const server of servers) server.stop();
    input.destroy();
    output.end();
  }
}
