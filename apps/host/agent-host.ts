import { randomUUID } from "node:crypto";

import {
  createAcpRuntime,
  createAgentRegistry,
  createRuntimeStore,
  type AcpElicitationResponse,
  type AcpPermissionDecision,
  type AcpRuntimeEvent,
  type AcpRuntimeHandle,
  type AcpRuntimeTurn,
  type AcpSessionRecord,
} from "acpx/runtime";
import type { SessionConfigOption, SessionNotification, ToolCallStatus } from "@agentclientprotocol/sdk";

import type { AgentRuntimeMessage } from "../../types/runtime/index.ts";
import type {
  AgentHost,
  AgentHostEvent,
  AnswerQuestionRequest,
  AssertStoppedRequest,
  CancelSessionRequest,
  CancelTurnRequest,
  CloseSessionRequest,
  ForgetSessionRequest,
  HostAgentIdentity,
  HostSession,
  HostSessionStatus,
  HostTurnResult,
  MoveSessionRequest,
  OwnedSession,
  OwnedSessionsRequest,
  ReadHistoryRequest,
  ReadRecordRequest,
  ResumeSessionRequest,
  SetConfigOptionRequest,
  SetModeRequest,
  StartSessionRequest,
  StartTurnRequest,
} from "../../types/runtime/agent-host.ts";
import { agentHostFolder, FIRST_AGENT_HOST } from "../../lib/agent-host.ts";
import { readClosedSessionMessages } from "./closed-history.ts";
import { SessionOwners } from "./session-owners.ts";

/** Sessions run unattended, so a permission request nobody answers is approved. */
const PERMISSION_WAIT_MS = 60_000;
/** How long an agent waits for the session's last one to be gone before it starts. */
const EARLIER_AGENT_MS = 30_000;

type Answer = AnswerQuestionRequest["answer"];
type Question = Extract<AgentHostEvent, { kind: "question" }>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function toolStatus(value: string | undefined): ToolCallStatus {
  if (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "failed"
  ) return value;
  return "in_progress";
}

function textFromUserMessage(message: unknown): string | null {
  if (!message || typeof message !== "object" || !("User" in message)) return null;
  const user = (message as { User?: { content?: unknown[] } }).User;
  const parts = (user?.content ?? []).flatMap((item) => {
    if (!item || typeof item !== "object" || !("Text" in item)) return [];
    const value = (item as { Text?: unknown }).Text;
    return typeof value === "string" ? [value] : [];
  });
  return parts.length ? parts.join("\n") : null;
}

function fromAgentMessage(message: unknown): AgentRuntimeMessage | null {
  if (!message || typeof message !== "object" || !("Agent" in message)) return null;
  const content = (message as { Agent?: { content?: unknown[] } }).Agent?.content ?? [];
  const textOf = (items: unknown[]) => items.flatMap((item) => {
    if (!item || typeof item !== "object" || !("Text" in item)) return [];
    const value = (item as { Text?: unknown }).Text;
    return typeof value === "string" ? [value] : [];
  }).join("\n");
  const text = textOf(content);
  if (!text) return null;
  const lastTool = content.map((item) => Boolean(item) && typeof item === "object" && "ToolUse" in item!).lastIndexOf(true);
  const final = textOf(content.slice(lastTool + 1));
  return { role: "agent", text, ...(final.trim() && final !== text ? { final } : {}) };
}

function configOptionsFromStatus(value: unknown): SessionConfigOption[] {
  if (!value || typeof value !== "object") return [];
  const details = (value as { details?: unknown }).details;
  if (!details || typeof details !== "object") return [];
  const options = (details as { configOptions?: unknown }).configOptions;
  return Array.isArray(options) ? (options as SessionConfigOption[]) : [];
}

function isAlive(pid: number): boolean {
  try { return process.kill(pid, 0); } catch { return false; }
}

function assertProviderStopped(record: AssertStoppedRequest["process"], activeSince?: number): void {
  // acpx records the actual ACP child PID from its agent lifecycle snapshot.
  // Only ESRCH proves absence; permission errors and PID reuse fail closed.
  if (record.pid !== undefined) {
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) throw new Error("Provider PID is invalid; cannot prove the writer stopped");
    try { process.kill(record.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw new Error("Provider process liveness could not be verified; recovery is blocked");
    }
    throw new Error("Provider process is still alive; recovery will not reset a possible writer");
  }
  const exited = Date.parse(record.lastAgentExitAt ?? "");
  const started = Date.parse(record.agentStartedAt ?? "");
  const prompted = Date.parse(record.lastPromptAt ?? "");
  if (!Number.isFinite(exited) || !Number.isFinite(started) || !Number.isFinite(prompted) || exited < started || exited < prompted || (activeSince !== undefined && exited < activeSince)) {
    throw new Error("Provider PID or confirmed exit evidence is unavailable; recovery cannot prove it stopped");
  }
}

/** Runs agents through acpx, and owns its saved sessions. It knows nothing about the server's records. */
export class AcpxAgentHost implements AgentHost {
  private readonly store;
  private readonly runtimes = new Map<string, ReturnType<typeof createAcpRuntime>>();
  private readonly executionDirectories = new Map<string, { original: string; execution: string }>();
  private readonly handles = new Map<string, AcpRuntimeHandle>();
  private readonly turns = new Map<string, AcpRuntimeTurn>();
  /** By turn ID. */
  private readonly runningSessions = new Map<string, string>();
  private readonly questions = new Map<string, (answer: Answer) => void>();
  private readonly listeners = new Set<(event: AgentHostEvent) => void>();
  private readonly owners: SessionOwners;
  private readonly starting = new Map<string, Promise<unknown>>();
  /** The first process of each running agent, by session ID. */
  private readonly firstProcesses = new Map<string, number>();

  constructor(private readonly options: { stateDir: string; installRoot: string; sharesSessions?: boolean }) {
    this.store = createRuntimeStore({ stateDir: options.stateDir });
    this.owners = new SessionOwners(options.stateDir, { reads: !options.sharesSessions, oldHostFolder: agentHostFolder(options.installRoot, FIRST_AGENT_HOST) });
  }

  /** For the next host, which can't find what this one leaves behind if it's killed. */
  async saveProcesses(): Promise<void> {
    const agents = new Map<string, number>();
    for (const sessionId of this.runningSessions.values()) {
      const recordId = this.handles.get(sessionId)?.acpxRecordId;
      if (!recordId) continue;
      const known = this.firstProcesses.get(sessionId);
      const first = known && isAlive(known) ? known : (await this.store.load(recordId))?.pid;
      if (!first) continue;
      this.firstProcesses.set(sessionId, first);
      agents.set(sessionId, first);
    }
    if (agents.size) await this.owners.save(agents);
  }

  subscribe(listener: (event: AgentHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Providers sanitize the environment of MCP children. Carry each
   * session's identity explicitly in its own MCP descriptor. */
  private runtimeFor(sessionId: string, launch: StartSessionRequest): ReturnType<typeof createAcpRuntime> {
    const existing = this.runtimes.get(sessionId);
    if (existing) return existing;
    const runtime = createAcpRuntime({
      cwd: this.options.installRoot,
      // Logical/provider records retain the original cwd and complete history.
      // Only this connection's supported session/load request sees cleanup cwd.
      sessionStore: {
        load: async id => {
          const record = await this.store.load(id), context = this.executionDirectories.get(sessionId);
          if (!record || !context) return record;
          if (record.cwd !== context.original) throw new Error("Provider original cwd changed");
          return { ...record, cwd: context.execution };
        },
        save: async record => {
          const context = this.executionDirectories.get(sessionId);
          if (context && record.cwd !== context.execution) throw new Error("Provider cleanup cwd changed");
          await this.store.save(context ? { ...record, cwd: context.original } : record);
        },
      },
      agentRegistry: createAgentRegistry({ overrides: launch.agentCommands }),
      // Sessions run unattended; agents get their tool requests approved.
      permissionMode: "approve-all",
      nonInteractivePermissions: "deny",
      elicitationModes: ["form", "url"],
      mcpServers: launch.mcpServers,
      // Consulted before approve-all answers; undefined falls through to it.
      ...(launch.askPermission
        ? {
            onPermissionRequest: async (request, context) => {
              const answer = await this.ask({ sessionId, questionKind: "permission", question: request.raw }, context.signal, PERMISSION_WAIT_MS);
              return (answer as AcpPermissionDecision | null | undefined) ?? undefined;
            },
          }
        : {}),
    });
    this.runtimes.set(sessionId, runtime);
    return runtime;
  }

  /** Undefined once `signal` aborts or `waitMs` is over. After `waitMs` the server isn't told, because
   * whatever it was saving should still finish. */
  private ask(question: DistributiveOmit<Question, "kind" | "questionId" | "at">, signal: AbortSignal, waitMs?: number): Promise<Answer | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    const questionId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer?: Answer) => {
        if (!this.questions.delete(questionId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", close);
        resolve(answer);
      };
      const close = () => {
        settle();
        this.emit({ kind: "questionClosed", questionId, sessionId: question.sessionId, at: Date.now() });
      };
      const timer = waitMs === undefined ? undefined : setTimeout(settle, waitMs);
      signal.addEventListener("abort", close, { once: true });
      this.questions.set(questionId, settle);
      this.emit({ kind: "question", questionId, at: Date.now(), ...question });
    });
  }

  async answerQuestion({ questionId, answer }: AnswerQuestionRequest): Promise<void> {
    this.questions.get(questionId)?.(answer);
  }

  /** Only once no other host has the session. */
  private start<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const start = this.untilStopped(EARLIER_AGENT_MS, () => this.owners.claim(sessionId)).then(run).catch((error) => {
      if (!this.handles.has(sessionId)) this.owners.release(sessionId);
      throw error;
    }).finally(() => { if (this.starting.get(sessionId) === start) this.starting.delete(sessionId); });
    this.starting.set(sessionId, start);
    return start;
  }

  startSession(request: StartSessionRequest): Promise<HostSession> {
    return this.start(request.sessionId, () => this.startAgent(request));
  }

  private async startAgent(request: StartSessionRequest): Promise<HostSession> {
    const provider = this.runtimeFor(request.sessionId, request);
    const handle = await provider.ensureSession({
      sessionKey: request.sessionId,
      agent: request.agent,
      mode: "persistent",
      cwd: request.cwd,
      sessionOptions: request.sessionOptions,
    });
    this.own(request.sessionId, provider, handle);
    return { ...handleIdentity(handle), configOptions: configOptionsFromStatus(await provider.getStatus({ handle })) };
  }

  async resumeSession(request: ResumeSessionRequest): Promise<HostAgentIdentity & { started: boolean }> {
    const { sessionId, cwd, executionCwd } = request;
    const selected = this.executionDirectories.get(sessionId);
    if (selected && selected.execution !== executionCwd) throw new Error("Provider execution directory changed without release");
    if (executionCwd && !selected) {
      if (this.handles.has(sessionId) || this.runtimes.has(sessionId)) throw new Error("Original provider must be released before cleanup resume");
      this.executionDirectories.set(sessionId, { original: cwd, execution: executionCwd });
    }
    const existing = this.handles.get(sessionId);
    if (existing) return { ...handleIdentity(existing), started: false };
    return this.start(sessionId, () => this.resumeAgent(request));
  }

  private async resumeAgent(request: ResumeSessionRequest): Promise<HostAgentIdentity & { started: boolean }> {
    const { sessionId, cwd, executionCwd } = request;
    const provider = this.runtimeFor(sessionId, request);
    const handle = await provider.ensureSession({
      sessionKey: sessionId,
      agent: request.agent,
      mode: "persistent",
      cwd: executionCwd ?? cwd,
      ...(request.resumeSessionId ? { resumeSessionId: request.resumeSessionId } : {}),
      ...(request.sessionOptions ? { sessionOptions: request.sessionOptions } : {}),
    });
    this.own(sessionId, provider, handle);
    return { ...handleIdentity(handle), started: true };
  }

  private own(sessionId: string, provider: ReturnType<typeof createAcpRuntime>, handle: AcpRuntimeHandle): void {
    this.handles.set(sessionId, handle);
    // Keep owning the live provider: a close while it was starting may have
    // dropped its runtime, and a fresh runtime could not stop this process.
    if (!this.runtimes.has(sessionId)) this.runtimes.set(sessionId, provider);
  }

  private owned(sessionId: string) {
    const provider = this.runtimes.get(sessionId), handle = this.handles.get(sessionId);
    if (!provider || !handle) throw new Error(`session has no running agent: ${sessionId}`);
    return { provider, handle };
  }

  async closeSession({ sessionId, reason, keepConversation }: CloseSessionRequest): Promise<{ closed: boolean }> {
    // A server that just died may have asked for it.
    if (this.options.sharesSessions) await this.starting.get(sessionId)?.catch(() => undefined);
    if (!this.handles.has(sessionId)) return { closed: false };
    const { provider, handle } = this.owned(sessionId);
    await provider.close({ handle, reason, ...(keepConversation ? { discardPersistentState: false } : {}) });
    this.owners.release(sessionId);
    return { closed: true };
  }

  async forgetSession({ sessionId, what }: ForgetSessionRequest): Promise<void> {
    this.handles.delete(sessionId);
    if (what !== "agent") this.runtimes.delete(sessionId);
    if (what === "everything") this.executionDirectories.delete(sessionId);
  }

  async moveSession({ requestId, sessionId, acpxRecordId, cwd }: MoveSessionRequest): Promise<void> {
    await this.closeSession({ requestId, sessionId, reason: "Session moved to another folder", keepConversation: true });
    await this.forgetSession({ requestId, sessionId, what: "connection" });
    // acpx only resumes a record from the same folder.
    const record = acpxRecordId ? await this.store.load(acpxRecordId) : undefined;
    if (record) await this.store.save({ ...record, cwd });
  }

  async setMode({ sessionId, mode }: SetModeRequest): Promise<HostSessionStatus> {
    const { provider, handle } = this.owned(sessionId);
    await provider.setMode({ handle, mode });
    return await this.sessionStatus(provider, handle);
  }

  async setConfigOption({ sessionId, key, value }: SetConfigOptionRequest): Promise<{ configOptions: SessionConfigOption[] }> {
    const { provider, handle } = this.owned(sessionId);
    const { configOptions } = await provider.setConfigOption({ handle, key, value });
    return { configOptions };
  }

  async cancelSession({ sessionId, reason }: CancelSessionRequest): Promise<void> {
    const { provider, handle } = this.owned(sessionId);
    await provider.cancel({ handle, reason });
  }

  async startTurn(request: StartTurnRequest): Promise<void> {
    const { requestId: turnId, sessionId } = request;
    const { provider, handle } = this.owned(sessionId);
    const turn = provider.startTurn({
      handle,
      text: request.text,
      mode: request.mode,
      requestId: turnId,
      ...(request.askInput
        ? {
            onElicitation: async (question, context): Promise<AcpElicitationResponse> =>
              ((await this.ask({ sessionId, turnId, questionKind: "input", question }, context.signal)) ?? { action: "cancel" }) as AcpElicitationResponse,
          }
        : {}),
    });
    this.turns.set(turnId, turn);
    this.runningSessions.set(turnId, sessionId);
    void this.runTurn(turnId, sessionId, provider, handle, turn).then((result) => {
      this.turns.delete(turnId);
      this.runningSessions.delete(turnId);
      this.emit({ kind: "turnFinished", sessionId, turnId, at: Date.now(), result });
    });
  }

  private async runTurn(turnId: string, sessionId: string, provider: ReturnType<typeof createAcpRuntime>, handle: AcpRuntimeHandle, turn: AcpRuntimeTurn): Promise<HostTurnResult> {
    try {
      try {
        await turn.promptStarted;
      } catch (error) {
        // Also if it was cancelled before the agent got the prompt.
        if ((await turn.result).status !== "cancelled") throw error;
        return { status: "cancelled", stopReason: "cancelled", session: await this.sessionStatus(provider, handle) };
      }
      this.emit({ kind: "turnStarted", sessionId, turnId, at: Date.now() });
      for await (const event of turn.events) {
        for (const update of await this.toAcpUpdates(sessionId, provider, handle, event)) {
          this.emit({ kind: "update", sessionId, turnId, at: Date.now(), update });
        }
      }
      const result = await turn.result;
      if (result.status === "failed") {
        const session = await this.sessionStatus(provider, handle).catch(() => undefined);
        return { status: "failed", error: result.error.message, ...(session ? { session } : {}) };
      }
      const session = await this.sessionStatus(provider, handle);
      return { status: result.status, ...(result.stopReason ? { stopReason: result.stopReason } : {}), session };
    } catch (error) {
      return { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  }

  async cancelTurn({ turnId, reason }: CancelTurnRequest): Promise<void> {
    await this.turns.get(turnId)?.cancel({ reason });
  }

  async ownedSessions({ sessionIds }: OwnedSessionsRequest): Promise<OwnedSession[]> {
    const ids = sessionIds ?? [...new Set([...this.handles.keys(), ...this.starting.keys(), ...this.runtimes.keys(), ...this.executionDirectories.keys()])];
    return ids.map((sessionId) => {
      const handle = this.handles.get(sessionId);
      return {
        sessionId,
        agent: handle ? handleIdentity(handle) : null,
        connection: this.runtimes.has(sessionId) || this.starting.has(sessionId),
        executionDirectory: this.executionDirectories.has(sessionId),
      };
    }).filter(({ agent, connection, executionDirectory }) => agent || connection || executionDirectory);
  }

  async readRecord({ acpxRecordId }: ReadRecordRequest): Promise<AcpSessionRecord | null> {
    return (await this.store.load(acpxRecordId)) ?? null;
  }

  async readHistory({ session, closed }: ReadHistoryRequest): Promise<AgentRuntimeMessage[]> {
    const saved = closed
      ? await readClosedSessionMessages(this.options.stateDir, session)
      : (session.acpxRecordId ? await this.store.load(session.acpxRecordId) : undefined)?.messages ?? [];
    const messages: AgentRuntimeMessage[] = [];
    for (const message of saved) {
      const user = textFromUserMessage(message);
      if (user) messages.push({ role: "user", text: user });
      const agent = fromAgentMessage(message);
      if (agent) messages.push(agent);
    }
    return messages;
  }

  async assertStopped({ process, activeSince, waitMs = 0 }: AssertStoppedRequest): Promise<void> {
    await this.untilStopped(waitMs, async () => {
      assertProviderStopped(process, activeSince);
      // acpx names the record after the session.
      await this.owners.assertFree(process.acpxRecordId);
    });
  }

  private async untilStopped(waitMs: number, assert: () => Promise<void>): Promise<void> {
    const deadline = Date.now() + waitMs;
    while (true) {
      try { return await assert(); }
      catch (error) { if (Date.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
    }
  }

  private async sessionStatus(provider: ReturnType<typeof createAcpRuntime>, handle: AcpRuntimeHandle): Promise<HostSessionStatus> {
    const status = await provider.getStatus({ handle });
    return { configOptions: configOptionsFromStatus(status), ...(status.agentSessionId ? { agentSessionId: status.agentSessionId } : {}) };
  }

  private async toAcpUpdates(
    sessionId: string,
    provider: ReturnType<typeof createAcpRuntime>,
    handle: AcpRuntimeHandle,
    event: AcpRuntimeEvent,
  ): Promise<SessionNotification["update"][]> {
    if (event.type === "text_delta") {
      return [{
        sessionUpdate:
          event.stream === "thought"
            ? "agent_thought_chunk"
            : "agent_message_chunk",
        content: { type: "text", text: event.text },
        ...(event.messageId ? { messageId: event.messageId } : {}),
      }];
    }
    if (event.type === "tool_call") {
      if (event.tag === "tool_call_update") {
        return [{
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId ?? `${sessionId}:tool`,
          status: toolStatus(event.status),
          ...(event.title ? { title: event.title } : {}),
          ...(event.kind ? { kind: event.kind } : {}),
          ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
          ...(event.rawOutput !== undefined ? { rawOutput: event.rawOutput } : {}),
          ...(event.content ? { content: event.content } : {}),
          ...(event.locations ? { locations: event.locations } : {}),
        }];
      }
      return [{
        sessionUpdate: "tool_call",
        toolCallId: event.toolCallId ?? `${sessionId}:tool`,
        title: event.title ?? (event.text || "Tool call"),
        status: toolStatus(event.status),
        ...(event.kind ? { kind: event.kind } : {}),
        ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
        ...(event.rawOutput !== undefined ? { rawOutput: event.rawOutput } : {}),
        ...(event.content ? { content: event.content } : {}),
        ...(event.locations ? { locations: event.locations } : {}),
      }];
    }
    if (event.type !== "status") return [];
    if (event.tag === "usage_update" && event.used != null && event.size != null) {
      const usage = {
        used: event.used,
        size: event.size,
        ...(event.cost?.amount != null && event.cost.currency
          ? {
              cost: {
                amount: event.cost.amount,
                currency: event.cost.currency,
              },
            }
          : {}),
      };
      return [{ sessionUpdate: "usage_update", ...usage }];
    }
    if (event.tag === "config_option_update") {
      const configOptions = configOptionsFromStatus(await provider.getStatus({ handle }));
      return [{ sessionUpdate: "config_option_update", configOptions }];
    }
    if (event.tag === "available_commands_update" && event.availableCommands) {
      return [{
        sessionUpdate: "available_commands_update",
        availableCommands: event.availableCommands.map((command) => ({
          name: command.name,
          description: command.description ?? "",
          input: command.hasInput ? { hint: "arguments" } : null,
        })),
      }];
    }
    if (event.tag === "current_mode_update") {
      const record = await this.store.load(handle.acpxRecordId ?? handle.sessionKey);
      const currentModeId = record?.acpx?.current_mode_id;
      return currentModeId
        ? [{ sessionUpdate: "current_mode_update", currentModeId }]
        : [];
    }
    return [];
  }

  private emit(event: AgentHostEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function handleIdentity(handle: AcpRuntimeHandle): HostAgentIdentity {
  return { acpxRecordId: handle.acpxRecordId, acpxSessionId: handle.backendSessionId, agentSessionId: handle.agentSessionId };
}
