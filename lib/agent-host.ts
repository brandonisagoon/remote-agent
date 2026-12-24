import { Socket } from "node:net";
import path from "node:path";

import type { AgentHost, AgentHostEvent, OpenTurn } from "../types/runtime/agent-host.ts";

/** The host is down, and the request wasn't one that can wait for as long as it takes. */
export class AgentHostUnavailable extends Error {}

/** One JSON object per line, over the agent host's Unix socket. */
export const HOST_PROTOCOL = 1;

/** What the server can ask of the host: everything in `AgentHost` that takes a request. */
export type HostMethod = Exclude<keyof AgentHost, "subscribe">;

export type ToHost =
  /** First. The host answers with its own `hello`. */
  | { type: "hello"; protocols: number[] }
  /** Sent again until it's answered. */
  | { type: "request"; method: HostMethod; request: { requestId: string } }
  /** Sends every saved event after this number, then new ones as they happen. */
  | { type: "events"; after: number };

export type ToServer =
  | { type: "hello"; protocol: number; hostId: string; openTurns: OpenTurn[] }
  | { type: "refused"; message: string }
  | { type: "reply"; requestId: string; result?: unknown; error?: string }
  | { type: "event"; event: NumberedHostEvent };

export type NumberedHostEvent = AgentHostEvent & { number: number; hostId: string };

/** Each host has a folder of its own. macOS allows 104 bytes for a socket's path, so its name is short. */
export function agentHostFolder(installRoot: string): string {
  return path.join(installRoot, "hosts", "1");
}

export const agentHostStore = (folder: string) => path.join(folder, "host.sqlite");
export const agentProcessesFile = (folder: string) => path.join(folder, "agents.json");
export const agentHostSocket = (folder: string) => path.join(folder, "host.sock");

export function agentHostIsRunning(folder: string): Promise<boolean> {
  return new Promise((resolve) => {
    // Bun can report a missing socket before `connect` returns, so the listener comes first.
    const probe = new Socket().on("error", () => resolve(false));
    probe.connect(agentHostSocket(folder), () => {
      probe.destroy();
      resolve(true);
    });
  });
}

export const writeMessage = (message: ToHost | ToServer) => `${JSON.stringify(message)}\n`;

/** Splits what a socket sends into messages, without breaking characters of several bytes. */
export function readMessages<T>(onMessage: (message: T) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      start = end + 1;
      onMessage(JSON.parse(line) as T);
    }
    if (start < chunk.length) parts.push(Buffer.from(chunk.subarray(start)));
  };
}
