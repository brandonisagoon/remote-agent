import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import * as acp from "@agentclientprotocol/sdk";

import { acpLog } from "./log.ts";
import { noteReceived, type Received } from "./turn-follower.ts";

const RETRY_MS = { first: 250, longest: 5_000 };
/** How long a request waits for the server. An update that fails has to rebuild the old version. */
const GIVE_UP_MS = 10 * 60_000;
/** So a request that crashes the server isn't sent forever. */
const MAX_ATTEMPTS = 5;

interface OpenPrompt {
  requestId: string;
  received: Received;
  cancelled: boolean;
}

/** The server's ACP socket, which it reconnects to when the server restarts. A request that was cut off is
 * sent again, and the server recognizes a prompt or a new session it already has. */
export class ReconnectingServer implements acp.Agent {
  private client!: acp.AgentSideConnection;
  private connection!: acp.ClientSideConnection;
  private reconnecting = false;
  private socket?: Socket;
  private available!: Promise<acp.ClientSideConnection>;
  private readonly stopped = new AbortController();
  private initializeRequest?: acp.InitializeRequest;
  private followsTurns = false;
  /** By session. */
  private readonly prompts = new Map<string, OpenPrompt>();
  /** The sessions the client has open. The server only sends turns from elsewhere for those. */
  private readonly opened = new Map<string, acp.ResumeSessionRequest>();
  /** History being replayed, by session. It's passed on once complete, so that a retry can't show half of it twice. */
  private readonly loading = new Map<string, acp.SessionNotification[]>();

  constructor(private readonly socketPath: string) {}

  /** Throws if the server isn't running. */
  async connect(): Promise<void> {
    this.use(await this.open());
  }

  /** Where the server's own requests and updates go. */
  attach(client: acp.AgentSideConnection): void {
    this.client = client;
  }

  stop(): void {
    this.stopped.abort(new Error("The ACP client disconnected"));
    this.socket?.destroy();
  }

  async initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
    const response = await this.request((connection) => connection.initialize(params));
    this.initializeRequest = params;
    this.readCapabilities(response);
    return response;
  }

  authenticate(params: acp.AuthenticateRequest) { return this.request((connection) => connection.authenticate(params)); }
  listSessions(params: acp.ListSessionsRequest) { return this.request((connection) => connection.listSessions(params)); }
  setSessionMode(params: acp.SetSessionModeRequest) { return this.request((connection) => connection.setSessionMode(params)); }
  setSessionConfigOption(params: acp.SetSessionConfigOptionRequest) { return this.request((connection) => connection.setSessionConfigOption(params)); }

  async resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
    const response = await this.request((connection) => connection.resumeSession(params));
    this.opened.set(params.sessionId, params);
    return response;
  }

  closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
    this.opened.delete(params.sessionId);
    return this.request((connection) => connection.closeSession(params));
  }

  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    const _meta = { ...params._meta, remoteAgentRequestId: randomUUID() };
    const response = await this.request((connection) => connection.newSession({ ...params, _meta }));
    this.opened.set(response.sessionId, { sessionId: response.sessionId, cwd: params.cwd, mcpServers: params.mcpServers });
    return response;
  }

  async loadSession(params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse> {
    try {
      const response = await this.request((connection) => {
        this.loading.set(params.sessionId, []);
        return connection.loadSession(params);
      });
      this.opened.set(params.sessionId, { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers });
      for (const update of this.loading.get(params.sessionId) ?? []) void this.pass(update).catch(() => undefined);
      return response;
    } finally { this.loading.delete(params.sessionId); }
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const { sessionId } = params;
    const prompt: OpenPrompt = { requestId: randomUUID(), received: { turnId: null, index: -1, text: "" }, cancelled: false };
    this.prompts.set(sessionId, prompt);
    try {
      return await this.request((connection, attempt) => {
        const _meta = { ...params._meta, remoteAgentRequestId: prompt.requestId };
        if (attempt === 1) return connection.prompt({ ...params, _meta });
        // An older server would run it a second time.
        if (!this.followsTurns) throw acp.RequestError.internalError(undefined, "Remote Agent restarted as a version that can't rejoin this turn. Reload the session to see its answer.");
        const response = connection.prompt({ ...params, _meta: { ..._meta, remoteAgentReceived: prompt.received } });
        if (prompt.cancelled) void connection.cancel({ sessionId }).catch(() => undefined);
        return response;
      });
    } finally {
      if (this.prompts.get(sessionId) === prompt) this.prompts.delete(sessionId);
    }
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    const prompt = this.prompts.get(params.sessionId);
    if (prompt) prompt.cancelled = true;
    // Otherwise it goes out with the prompt, once that is sent again.
    if (!prompt || !this.connection.signal.aborted) await this.request((connection) => connection.cancel(params));
  }

  private async request<T>(send: (connection: acp.ClientSideConnection, attempt: number) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const connection = await this.whenAvailable();
      try {
        return await send(connection, attempt);
      } catch (error) {
        if (error instanceof acp.RequestError || !connection.signal.aborted || this.stopped.signal.aborted || attempt === MAX_ATTEMPTS) throw error;
        this.lost(connection);
      }
    }
  }

  private async whenAvailable(): Promise<acp.ClientSideConnection> {
    const waited = new AbortController();
    try {
      return await Promise.race([
        this.available,
        sleep(GIVE_UP_MS, undefined, { signal: AbortSignal.any([waited.signal, this.stopped.signal]) }).then(() => {
          throw new Error(`Remote Agent hasn't come back. Check that it's running, then try again.`);
        }),
      ]);
    } finally { waited.abort(); }
  }

  private use(connection: acp.ClientSideConnection): acp.ClientSideConnection {
    this.connection = connection;
    this.reconnecting = false;
    this.available = Promise.resolve(connection);
    void connection.closed.then(() => this.lost(connection));
    return connection;
  }

  private lost(connection: acp.ClientSideConnection): void {
    if (this.connection !== connection || this.reconnecting || this.stopped.signal.aborted) return;
    this.reconnecting = true;
    acpLog("disconnected; reconnecting");
    const reconnected = this.reconnect();
    reconnected.catch(() => undefined);
    this.available = reconnected;
  }

  /** Keeps trying until the client leaves. Requests give up on their own. */
  private async reconnect(): Promise<acp.ClientSideConnection> {
    for (let wait = RETRY_MS.first; ; wait = Math.min(wait * 2, RETRY_MS.longest)) {
      await sleep(wait, undefined, { signal: this.stopped.signal });
      try {
        const connection = await this.open();
        if (this.initializeRequest) this.readCapabilities(await connection.initialize(this.initializeRequest));
        acpLog("reconnected");
        // A session with a prompt is opened again by that.
        for (const [id, session] of this.opened) if (!this.prompts.has(id)) void connection.resumeSession(session).catch(() => undefined);
        return this.use(connection);
      } catch {
        this.socket?.destroy();
        this.stopped.signal.throwIfAborted();
      }
    }
  }

  private async open(): Promise<acp.ClientSideConnection> {
    const socket = this.socket = createConnection(this.socketPath);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
    } catch (error) {
      socket.destroy();
      throw new Error(`Cannot connect to Remote Agent at ${this.socketPath}`, { cause: error });
    }
    // Bun doesn't always close a socket whose other end has.
    socket.once("end", () => socket.destroy());
    const connection: acp.ClientSideConnection = new acp.ClientSideConnection(() => this.forwardClient(() => connection.signal), acp.ndJsonStream(
      Writable.toWeb(socket),
      Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    ));
    return connection;
  }

  private readCapabilities(response: acp.InitializeResponse): void {
    this.followsTurns = response.agentCapabilities?._meta?.remoteAgentFollowsTurns === true;
  }

  private async receive(params: acp.SessionNotification): Promise<void> {
    const held = this.loading.get(params.sessionId);
    if (held) held.push(params);
    else await this.pass(params);
  }

  private pass(params: acp.SessionNotification): Promise<void> {
    const received = this.prompts.get(params.sessionId)?.received;
    if (received && !params._meta?.remoteAgentOtherTurn) noteReceived(received, params.update, params._meta?.remoteAgentUpdateId);
    return this.client.sessionUpdate(params);
  }

  /** Forward client callbacks through the SDK so upstream request IDs cannot collide. A question is withdrawn
   * when its server goes away, because nothing is left to answer. */
  private forwardClient(closed: () => AbortSignal): acp.Client {
    return {
      sessionUpdate: (params) => this.receive(params),
      requestPermission: (params) => this.client.request("session/request_permission", params, { cancellationSignal: closed() }),
      createElicitation: (params) => this.client.request("elicitation/create", params, { cancellationSignal: closed() }),
      readTextFile: (params) => this.client.readTextFile(params),
      writeTextFile: (params) => this.client.writeTextFile(params),
      createTerminal: (params) => this.client.request("terminal/create", params),
      terminalOutput: (params) => this.client.request("terminal/output", params),
      releaseTerminal: (params) => this.client.request("terminal/release", params),
      waitForTerminalExit: (params) => this.client.request("terminal/wait_for_exit", params),
      killTerminal: (params) => this.client.request("terminal/kill", params),
      completeElicitation: (params) => this.client.completeElicitation(params),
      extMethod: (method, params) => this.client.extMethod(method, params),
      extNotification: (method, params) => this.client.extNotification(method, params),
    };
  }
}
