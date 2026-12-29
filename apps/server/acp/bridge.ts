import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

import type { ServerConfig } from "../../../lib/config.ts";
import { ReconnectingServer } from "./reconnecting-server.ts";

/** Runs until the client leaves. A server that restarts is reconnected to without the client noticing. */
export async function startAcpBridge(
  config: Pick<ServerConfig, "acpIpcPath">,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const server = new ReconnectingServer(config.acpIpcPath);
  try {
    await server.connect();
    const client = new acp.AgentSideConnection((client) => {
      server.attach(client);
      return server;
    }, acp.ndJsonStream(Writable.toWeb(output), Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>));
    await client.closed;
  } finally {
    server.stop();
    input.destroy();
    output.end();
  }
}
