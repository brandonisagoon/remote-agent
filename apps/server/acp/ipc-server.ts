import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk";

import type { ServerConfig } from "../../../lib/config.ts";
import type { PrismaClient } from "../../../generated/prisma/client.ts";
import type { AgentSessionRuntime } from "../../../types/runtime/index.ts";
import { RemoteAgentAcpAgent } from "./agent.ts";
import type { SharedTurns } from "./shared-turns.ts";
import { TurnFollower } from "./turn-follower.ts";

async function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export async function startAcpIpcServer(input: {
  config: ServerConfig;
  runtime: AgentSessionRuntime;
  prisma: PrismaClient;
  shared?: SharedTurns;
}): Promise<{ close(): Promise<void> }> {
  // Before anything is awaited, or it misses the start of a turn that the agent host sends again.
  const turns = new TurnFollower(input.prisma, input.runtime);
  const socketPath = path.resolve(input.config.acpIpcPath);
  if (socketPath === path.parse(socketPath).root) {
    throw new Error("ACP IPC path cannot be a filesystem root");
  }
  mkdirSync(path.dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    if (await socketIsLive(socketPath)) {
      throw new Error(`another Remote Agent server owns ${socketPath}`);
    }
    unlinkSync(socketPath);
  }

  // Raw sockets, so close() can force-disconnect attached bridges — Node's
  // server.close only completes after every connection ends, and a
  // lingering client bridge would otherwise hang shutdown before the WAL flush.
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    const stream = acp.ndJsonStream(
      Writable.toWeb(socket),
      Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    );
    let unsubscribe: (() => void) | undefined;
    new acp.AgentSideConnection((client) => {
      const agent = new RemoteAgentAcpAgent(client, input.runtime, input.config, turns, input.shared);
      unsubscribe = input.shared?.subscribe((update) => agent.showOther(update));
      return agent;
    }, stream);
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      unsubscribe?.();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  chmodSync(socketPath, 0o600);

  return {
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      if (existsSync(socketPath)) unlinkSync(socketPath);
    },
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
