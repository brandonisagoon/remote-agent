import { Socket } from "node:net";

import { agentHostSocket, HOST_PROTOCOL, readMessages, writeMessage, type HostMethod, type ToHost, type ToServer } from "../../../../lib/agent-host.ts";
import type { AgentHost, AgentHostEvent, OpenTurn } from "../../../../types/runtime/agent-host.ts";

const RETRY_MS = 250;

interface Waiting {
  message: ToHost;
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

  private constructor(private readonly socketPath: string) {}

  /** Waits until there is a host. The server can't do anything useful without one. */
  static async connect(folder: string): Promise<AgentHostClient> {
    const client = new AgentHostClient(agentHostSocket(folder));
    await new Promise<void>((resolve, reject) => client.open(resolve, reject));
    return client;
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
    this.socket?.end();
  }

  private send<T>(method: HostMethod, request: { requestId: string }): Promise<T> {
    return new Promise((resolve, reject) => {
      const message: ToHost = { type: "request", method, request };
      this.waiting.set(request.requestId, { message, resolve, reject });
      this.socket?.write(writeMessage(message));
    });
  }

  private open(connected: () => void, refused: (error: Error) => void, failures = 0): void {
    const socket = new Socket();
    let greeted = false;
    socket.on("data", readMessages<ToServer>((message) => {
      if (message.type === "refused") refused(new Error(message.message));
      else if (message.type === "hello") {
        greeted = true;
        this.greet(socket, message);
        connected();
      } else if (!this.closed) this.receive(message);
    }));
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.socket = undefined;
      if (this.closed) return;
      if (greeted || !failures) console.warn(`Waiting for the agent host at ${this.socketPath}`);
      setTimeout(() => this.open(connected, refused, greeted ? 0 : failures + 1), RETRY_MS);
    });
    // Last, because Bun can report a missing socket before `connect` returns.
    socket.connect(this.socketPath, () => socket.write(writeMessage({ type: "hello", protocols: [HOST_PROTOCOL] })));
  }

  private greet(socket: Socket, { hostId, openTurns }: Extract<ToServer, { type: "hello" }>): void {
    if (this.hostId === undefined) this.openTurns = openTurns;
    // Another host counts from the start.
    if (this.hostId !== hostId) this.lastEvent = 0;
    this.hostId = hostId;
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
