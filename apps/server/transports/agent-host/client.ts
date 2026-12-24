import { Socket } from "node:net";

import { agentHostSocket, AgentHostUnavailable, PROTOCOLS, readMessages, writeMessage, type HostMethod, type ToHost, type ToServer } from "../../../../lib/agent-host.ts";
import type { AgentHost, AgentHostEvent, OpenTurn } from "../../../../types/runtime/agent-host.ts";

const RETRY_MS = 250;
const BROKEN_CHECK_MS = 500;
/** launchd waits up to 10 seconds before it starts a host again. */
const HOST_AWAY_MS = 20_000;
/** Reads, and what someone is waiting for. These fail when the host stays away; everything else waits for it. */
const GIVES_UP: ReadonlySet<HostMethod> = new Set(["ownedSessions", "readRecord", "readHistory", "assertStopped", "cancelTurn", "cancelSession", "closeSession", "setMode", "setConfigOption"]);

interface Waiting {
  message: Extract<ToHost, { type: "request" }>;
  resolve(result: never): void;
  reject(error: Error): void;
}

/** An agent host in another process. It reconnects by itself, and sends each request until it's answered. */
export class AgentHostClient implements AgentHost {
  /** Turns that weren't settled when this server connected. */
  openTurns: OpenTurn[] = [];
  private readonly waiting = new Map<string, Waiting>();
  private readonly listeners = new Set<(event: AgentHostEvent) => void>();
  private socket?: Socket;
  private hostId?: string;
  private lastEvent = 0;
  private closed = false;
  private awaySince = Date.now();
  private refusal?: string;
  private readonly timer: Timer;

  private constructor(private readonly socketPath: string, private readonly awayMs: number) {
    this.timer = setInterval(() => this.giveUp(), Math.min(1_000, awayMs));
    this.timer.unref();
  }

  /** Waits for the host, but not forever: the server can't do anything useful without one. */
  static async connect(folder: string, { awayMs = HOST_AWAY_MS } = {}): Promise<AgentHostClient> {
    const client = new AgentHostClient(agentHostSocket(folder), awayMs);
    let limit: Timer | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        limit = setTimeout(() => reject(client.unavailable()), awayMs);
        client.open(resolve, reject);
      });
      return client;
    } catch (error) {
      client.close();
      throw error;
    } finally { clearTimeout(limit); }
  }

  readonly startSession: AgentHost["startSession"] = (request) => this.send("startSession", request);
  readonly resumeSession: AgentHost["resumeSession"] = (request) => this.send("resumeSession", request);
  readonly closeSession: AgentHost["closeSession"] = (request) => this.send("closeSession", request);
  readonly forgetSession: AgentHost["forgetSession"] = (request) => this.send("forgetSession", request);
  readonly moveSession: AgentHost["moveSession"] = (request) => this.send("moveSession", request);
  readonly setMode: AgentHost["setMode"] = (request) => this.send("setMode", request);
  readonly setConfigOption: AgentHost["setConfigOption"] = (request) => this.send("setConfigOption", request);
  readonly startTurn: AgentHost["startTurn"] = (request) => this.send("startTurn", request);
  readonly cancelTurn: AgentHost["cancelTurn"] = (request) => this.send("cancelTurn", request);
  readonly cancelSession: AgentHost["cancelSession"] = (request) => this.send("cancelSession", request);
  readonly answerQuestion: AgentHost["answerQuestion"] = (request) => this.send("answerQuestion", request);
  readonly ownedSessions: AgentHost["ownedSessions"] = (request) => this.send("ownedSessions", request);
  readonly readRecord: AgentHost["readRecord"] = (request) => this.send("readRecord", request);
  readonly readHistory: AgentHost["readHistory"] = (request) => this.send("readHistory", request);
  readonly assertStopped: AgentHost["assertStopped"] = (request) => this.send("assertStopped", request);
  readonly confirmEvents: NonNullable<AgentHost["confirmEvents"]> = (request) => this.send("confirmEvents", request);

  subscribe(listener: (event: AgentHostEvent) => void): () => void {
    // Nothing is sent before someone listens, so no event is missed.
    if (!this.listeners.size) this.socket?.write(writeMessage({ type: "events", after: this.lastEvent }));
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Leaves the host and its turns running. Requests that weren't answered stay unanswered. */
  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.socket?.end();
  }

  private send<T>(method: HostMethod, request: { requestId: string }): Promise<T> {
    return new Promise((resolve, reject) => {
      const message: Waiting["message"] = { type: "request", method, request };
      this.waiting.set(request.requestId, { message, resolve, reject });
      this.socket?.write(writeMessage(message));
    });
  }

  private unavailable(): AgentHostUnavailable {
    return new AgentHostUnavailable(this.refusal ?? `The agent host isn't answering at ${this.socketPath}. See state/agent-host.log in the install folder, or run \`remote-agent doctor\``);
  }

  private giveUp(): void {
    if (this.socket || Date.now() - this.awaySince < this.awayMs) return;
    for (const [requestId, { message, reject }] of this.waiting) {
      if (!GIVES_UP.has(message.method)) continue;
      this.waiting.delete(requestId);
      reject(this.unavailable());
    }
  }

  private open(connected: () => void, refused: (error: Error) => void, failures = 0): void {
    const socket = new Socket();
    let greeted = false;
    socket.on("data", readMessages<ToServer>((message) => {
      if (message.type === "refused") {
        if (this.refusal !== message.message) console.error(message.message);
        this.refusal = message.message;
        refused(this.unavailable());
        socket.destroy();
      }
      else if (message.type === "hello") {
        greeted = true;
        this.greet(socket, message);
        connected();
      } else if (!this.closed) this.receive(message);
    }));
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (this.socket) this.awaySince = Date.now();
      this.socket = undefined;
      if (this.closed) return;
      if (greeted || !failures) console.warn(`Waiting for the agent host at ${this.socketPath}`);
      setTimeout(() => this.open(connected, refused, greeted ? 0 : failures + 1), RETRY_MS);
    });
    // Last, because Bun can report a missing socket before `connect` returns.
    socket.connect(this.socketPath, () => {
      socket.write(writeMessage({ type: "hello", protocols: PROTOCOLS.server }));
      // Bun 1.3 can miss that the host died when something is written just then. It reports no error and no close.
      const check = setInterval(() => { if (!socket.writable && !this.closed) socket.destroy(); }, BROKEN_CHECK_MS);
      check.unref();
      socket.once("close", () => clearInterval(check));
    });
  }

  private greet(socket: Socket, { hostId, openTurns }: Extract<ToServer, { type: "hello" }>): void {
    if (this.hostId === undefined) this.openTurns = openTurns;
    // Another host counts from the start.
    if (this.hostId !== hostId) this.lastEvent = 0;
    this.hostId = hostId;
    this.refusal = undefined;
    this.socket = socket;
    if (this.listeners.size) socket.write(writeMessage({ type: "events", after: this.lastEvent }));
    for (const { message } of this.waiting.values()) socket.write(writeMessage(message));
  }

  private receive(message: Extract<ToServer, { type: "reply" | "event" }>): void {
    if (message.type === "event") {
      this.lastEvent = message.event.number;
      for (const listener of this.listeners) listener(message.event);
      return;
    }
    const request = this.waiting.get(message.requestId);
    if (!request) return;
    this.waiting.delete(message.requestId);
    if (message.error !== undefined) request.reject(new Error(message.error));
    else request.resolve(message.result as never);
  }
}
