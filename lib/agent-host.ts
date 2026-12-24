import { existsSync, readdirSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";

import type { AgentHost, AgentHostEvent, OpenTurn } from "../types/runtime/agent-host.ts";
import protocols from "./agent-host-protocol.json" with { type: "json" };

/** The host is down, and the request wasn't one that can wait for as long as it takes. */
export class AgentHostUnavailable extends Error {}

/** Which versions of the messages below each side speaks. An update replaces the server first, so when they change the
 * server keeps speaking the version before it, for hosts that are still finishing turns. */
export const PROTOCOLS: { host: number[]; server: number[] } = protocols;

export function sharedProtocol(some: number[], others: number[]): number | undefined {
  return some.filter((version) => others.includes(version)).sort((a, b) => b - a)[0];
}

/** What the server can ask of the host: everything in `AgentHost` that takes a request. */
export type HostMethod = Exclude<keyof AgentHost, "subscribe">;

/** One JSON object per line, over the agent host's Unix socket. */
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

/** From before there could be several. Its service has no ID in its label. */
export const FIRST_AGENT_HOST = "1";

const hostsFolder = (installRoot: string) => path.join(installRoot, "hosts");

/** Each host has a folder of its own. macOS allows 104 bytes for a socket's path, so its name is short. */
export const agentHostFolder = (installRoot: string, id: string) => path.join(hostsFolder(installRoot), id);

/** `current` names the host that gets new work. `next` names one that's installed but doesn't yet. */
export const agentHostPointer = (installRoot: string, name: "current" | "next") => path.join(hostsFolder(installRoot), name);

export function currentAgentHost(installRoot: string): string {
  return readPointer(installRoot, "current") ?? FIRST_AGENT_HOST;
}

export function nextAgentHost(installRoot: string): string | undefined {
  return readPointer(installRoot, "next");
}

function readPointer(installRoot: string, name: "current" | "next"): string | undefined {
  const file = agentHostPointer(installRoot, name);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

/** Every host that has a folder, also `next` and ones that are finishing their turns. */
export function agentHostIds(installRoot: string): string[] {
  const folder = hostsFolder(installRoot);
  return existsSync(folder) ? readdirSync(folder).filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(a) - Number(b)) : [];
}

export const agentHostStore = (folder: string) => path.join(folder, "host.sqlite");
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

/** Fails unless a host answers in time, and speaks one of these versions. A host drops its server for whoever greets it,
 * so a server that was using this one has to reconnect. */
export async function greetAgentHost(folder: string, versions: number[], waitMs = 20_000): Promise<void> {
  const until = Date.now() + waitMs;
  while (!(await agentHostIsRunning(folder))) {
    if (Date.now() >= until) throw new Error(`The new agent host doesn't answer at ${agentHostSocket(folder)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const answer = await new Promise<ToServer>((resolve, reject) => {
    const socket = new Socket();
    const limit = setTimeout(() => socket.destroy(new Error("The new agent host doesn't answer")), Math.max(1_000, until - Date.now()));
    socket.on("error", reject);
    socket.on("close", () => { clearTimeout(limit); reject(new Error("The new agent host closed the connection")); });
    socket.on("data", readMessages<ToServer>((message) => { resolve(message); socket.end(); }));
    socket.connect(agentHostSocket(folder), () => socket.write(writeMessage({ type: "hello", protocols: versions })));
  });
  if (answer.type === "refused") throw new Error(answer.message);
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
