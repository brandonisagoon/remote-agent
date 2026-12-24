import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";

import { PROTOCOLS, readMessages, sharedProtocol, writeMessage, type HostMethod, type ToHost, type ToServer } from "../../lib/agent-host.ts";
import type { AgentHost, ConfirmEventsRequest, StartTurnRequest } from "../../types/runtime/agent-host.ts";
import type { HostStore } from "./store.ts";

/** These change nothing, so asking again is fine. */
const NOT_REMEMBERED: ReadonlySet<HostMethod> = new Set(["ownedSessions", "readRecord", "readHistory", "assertStopped", "confirmEvents"]);
/** How long a new connection waits for the last one to be read to its end. */
const HANDOVER_MS = 1_000;

/** Lets one server at a time use a host over a Unix socket. Turns go on, and events are kept, while there's none. */
export class HostSocketServer {
  private readonly server: Server;
  private readonly working = new Map<string, Promise<ToServer>>();
  private connection?: Connection;
  private stopping = false;

  constructor(private readonly host: AgentHost, private readonly store: HostStore) {
    this.server = createServer((socket) => void new Connection(socket, this));
    host.subscribe((event) => {
      // Stopping cancels the turns. The next host reports them as interrupted instead.
      if (this.stopping) return;
      store.addEvent(event);
      this.connection?.sendEvents();
    });
  }

  async listen(socketPath: string): Promise<void> {
    rmSync(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
  }

  /** The agents keep their conversations. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.server.close();
    this.connection?.close();
    const sessions = await this.host.ownedSessions({ requestId: "stop" });
    await Promise.allSettled(sessions.map(({ sessionId }) => this.host.closeSession({ requestId: "stop", sessionId, reason: "The agent host is stopping", keepConversation: true })));
  }

  /** The last server's requests are all read first, so what this one is told is complete. */
  async replace(connection: Connection, protocol: number): Promise<ToServer> {
    const last = this.connection;
    this.connection = connection;
    if (last) {
      const timer = setTimeout(() => last.close(), HANDOVER_MS);
      await last.closed;
      clearTimeout(timer);
    }
    return { type: "hello", protocol, hostId: this.store.hostId, openTurns: this.store.openTurns() };
  }

  eventsAfter(number: number) {
    return this.store.eventsAfter(number);
  }

  /** Does a request once, however often it's sent. A failure isn't remembered, so it can be tried again. */
  handle(method: HostMethod, request: { requestId: string }): Promise<ToServer> {
    const { requestId } = request;
    const working = this.working.get(requestId);
    if (working) return working;
    const done = this.store.reply(requestId);
    if (done) return Promise.resolve({ type: "reply", requestId, ...done });
    const work = this.run(method, request)
      .then((result): ToServer => ({ type: "reply", requestId, result }))
      .catch((error): ToServer => ({ type: "reply", requestId, error: error instanceof Error ? error.message : String(error) }))
      .finally(() => this.working.delete(requestId));
    this.working.set(requestId, work);
    return work;
  }

  private async run(method: HostMethod, request: { requestId: string }): Promise<unknown> {
    if (method === "confirmEvents") return this.store.confirm(request as ConfirmEventsRequest);
    if (method === "startTurn") return await this.startTurn(request as StartTurnRequest);
    const result = await (this.host[method] as (request: object) => Promise<unknown>)(request);
    if (!NOT_REMEMBERED.has(method)) this.store.saveReply(request.requestId, result);
    return result;
  }

  private async startTurn(request: StartTurnRequest): Promise<void> {
    // Before the agent sees the prompt. After a crash here the turn is interrupted, but never runs twice.
    this.store.addTurn(request.requestId, request.sessionId);
    try {
      await this.host.startTurn(request);
    } catch (error) {
      this.store.removeTurn(request.requestId);
      throw error;
    }
  }
}

class Connection {
  readonly closed: Promise<void>;
  private sentUpTo: number | null = null;
  private full = false;

  constructor(private readonly socket: Socket, private readonly server: HostSocketServer) {
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => undefined);
    socket.on("drain", () => {
      this.full = false;
      this.sendEvents();
    });
    socket.on("data", readMessages<ToHost>((message) => void this.receive(message)));
  }

  close(): void {
    this.socket.destroy();
  }

  /** Reads events only as fast as the server takes them, so a stuck one costs no memory. */
  sendEvents(): void {
    while (this.sentUpTo !== null && !this.full && this.socket.writable) {
      const events = this.server.eventsAfter(this.sentUpTo);
      if (!events.length) return;
      for (const event of events) {
        this.send({ type: "event", event });
        this.sentUpTo = event.number;
        if (this.full) return;
      }
    }
  }

  private async receive(message: ToHost): Promise<void> {
    if (message.type === "events") {
      this.sentUpTo = message.after;
      this.sendEvents();
    } else if (message.type === "request") {
      this.send(await this.server.handle(message.method, message.request));
    } else {
      const protocol = sharedProtocol(PROTOCOLS.host, message.protocols);
      if (protocol !== undefined) return this.send(await this.server.replace(this, protocol));
      this.send({ type: "refused", message: `The agent host speaks version ${PROTOCOLS.host.join(" or ")}, not ${message.protocols.join(" or ")}` });
    }
  }

  private send(message: ToServer): void {
    if (this.socket.writable && !this.socket.write(writeMessage(message))) this.full = true;
  }
}
