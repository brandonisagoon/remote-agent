import { assertNativeSession } from "../../services/launches/native-takeover.ts";
import type { ClosedFamilyReservation, ClosedProviderEvidence } from "../../../../types/runtime/closed-family.ts";
import { readClosedFamilyOwnership, closedFamilyDigest } from "../../services/sessions/closed-family-ownership.ts";
import { cleanupExecutionDirectory, CleanupTransportBlockedError } from "../../services/tasks/cleanup-transport.ts";
import { assertRequestActive } from "../../request-lifetime.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertTaskOpen } from "../../services/tasks/task-state.ts";
import { queueInstruction, deliverInstructions } from "../../services/sessions/inbox.ts";
import { TurnCapacity } from "../../services/sessions/turn-capacity.ts";
import { recordSourceLifecycle } from "../../services/sessions/source-messages.ts";
import { recordInterruptedTurns } from "../../services/sessions/interrupted-turns.ts";
import { TURN_INTERRUPTED } from "../../services/sessions/turn-ids.ts";

import type { AcpSessionRecord } from "acpx/runtime";
import type {
  McpServer,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import { AgentHostUnavailable } from "../../../../lib/agent-host.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import {
  getRepositoryConfig,
  resolveRepositoryForCwd,
} from "../../../../lib/config.ts";
import {
  appendRuntimeLifecycleEvent,
  attachRuntimeSession,
  beginRuntimeSession,
  findRuntimeSession,
  listRuntimeSessions,
  prepareRuntimeAgentSwitch,
  RuntimeSessionClosedError,
  updateRuntimeSessionState,
} from "../../services/sessions/runtime-registry.ts";
import { resolveInitialSessionLabels } from "../../services/sessions/session-metadata.ts";
import type {
  AgentElicitationHandler,
  AgentPermissionDecision,
  AgentPermissionInterceptor,
  AgentRuntimeEvent,
  AgentRuntimeMessage,
  AgentRuntimeSession,
  AgentRuntimeTurn,
  AgentRuntimeTurnResult,
  AgentRuntimeUsage,
  AgentSessionRuntime,
  EnsureAgentSessionInput,
  ProviderId,
} from "../../../../types/runtime/index.ts";
import type {
  AgentHost,
  AgentHostEvent,
  AgentHostUpdate,
  HostSessionStatus,
  InputAnswer,
  OpenTurn,
  OwnedSession,
  ResumeSessionRequest,
  StartSessionRequest,
  StartTurnRequest,
} from "../../../../types/runtime/agent-host.ts";
import { AcpxAgentHost } from "../../../host/agent-host.ts";
import { PROVIDERS } from "../../../../lib/providers.ts";
import { deltaStateDir, endDeltaThreadLinks, latestDeltaAppTurn, linkDeltaThread } from "../../services/delta/threads.ts";

/** How long a stopping server waits for cancelled turns to be saved. */
const SETTLE_TURNS_MS = 3_000;

class AsyncPushQueue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiters: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

type HostQuestion = Extract<AgentHostEvent, { kind: "question" }>;
type HostTurnEvent = Extract<AgentHostEvent, { kind: "turnStarted" | "update" | "turnFinished" }>;

/** How long a question waits for a client that lost its connection. The editor bridge gives up after this too. */
const CLIENT_AWAY_MS = 10 * 60_000;

const START_ATTEMPTS = 3;
const HAND_OVER_RETRY_MS = 1_000;

/** A turn the host was asked to run, until its result is saved. */
interface HostTurn {
  requestId: string;
  events: AsyncPushQueue<HostTurnEvent>;
  onElicitation?: AgentElicitationHandler;
  cancel(reason?: string): Promise<void>;
}

/** Decides what may run and keeps the records. The agents themselves run in the `AgentHost`. */
export class AcpxSessionRuntime implements AgentSessionRuntime {
  private readonly host: AgentHost & Partial<AgentHostUpdate>;
  private shuttingDown = false;
  private readonly listeners = new Map<
    string,
    Set<(event: AgentRuntimeEvent) => void | Promise<void>>
  >();
  private readonly globalListeners = new Set<
    (event: AgentRuntimeEvent) => void | Promise<void>
  >();
  private readonly turnChains = new Map<string, Promise<void>>();
  /** The turn each session is in. */
  private readonly activeTurns = new Map<string, HostTurn>();
  /** By turn ID. Two of one session can be open when a server starts, and are then saved one after the other. */
  private readonly hostTurns = new Map<string, HostTurn>();
  private readonly questions = new Map<string, AbortController>();
  private readonly waitingTurns = new Map<string, Set<AbortController>>();
  private readonly recoveringSessions = new Set<string>();
  private readonly releasingSessions = new Set<string>();
  private readonly capacity: TurnCapacity;
  private pauseTimer: Timer | undefined;
  /** Turns someone asked to cancel, so a restart mustn't continue them. */
  private readonly cancelledTurns = new Set<string>();
  /** Turns this server stopped because it is shutting down. */
  private readonly interruptedTurns = new Set<string>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: ServerConfig,
    private readonly options: {
      onPermissionRequest?: AgentPermissionInterceptor;
      /** MCP servers every session's harness spawns (e.g. remote-agent's own tools). */
      mcpServers?: McpServer[];
      host?: AgentHost & Partial<AgentHostUpdate>;
      /** Turns the host didn't stop when the last server did. */
      openTurns?: OpenTurn[];
    } = {},
  ) {
    this.host = options.host ?? new AcpxAgentHost({ stateDir: config.acpxStateDir, installRoot: config.installRoot });
    this.capacity = new TurnCapacity(config.maxConcurrentTurns);
    // Before their events arrive.
    const openTurns = options.openTurns ?? [];
    for (const sessionId of new Set(openTurns.map((turn) => turn.sessionId))) this.adoptTurns(sessionId, openTurns.filter((turn) => turn.sessionId === sessionId));
    this.host.subscribe((event) => this.receive(event));
    for (const sessionId of this.host.sessionsToHandOver?.() ?? []) this.changeHost(sessionId);
  }

  /** After the turns that were open when this server started, and before any new one, which waits for it. */
  private changeHost(sessionId: string): void {
    const handOver = async () => {
      let reported = false;
      while (!this.shuttingDown) {
        try {
          return await this.host.handOver!(sessionId);
        } catch (error) {
          if (!reported) console.error(`Session ${sessionId} stays in its old agent host for now:`, error);
          reported = true;
          await Bun.sleep(HAND_OVER_RETRY_MS);
        }
      }
    };
    const chained = (this.turnChains.get(sessionId) ?? Promise.resolve()).then(handOver)
      .finally(() => { if (this.turnChains.get(sessionId) === chained) this.turnChains.delete(sessionId); });
    this.turnChains.set(sessionId, chained);
  }

  get turnsOutliveServer(): boolean {
    return Boolean(this.host.confirmEvents);
  }

  private receive(event: AgentHostEvent): void {
    // The next server handles it.
    if (this.shuttingDown && this.turnsOutliveServer) return;
    if (event.kind === "question") {
      void this.answer(event).catch((error) => console.error("Couldn't answer an agent's question:", error));
    } else if (event.kind === "questionClosed") {
      this.questions.get(event.questionId)?.abort();
      this.confirm(event);
    } else {
      // The end of a turn that isn't known here stays unconfirmed, so that the next server saves it.
      this.hostTurns.get(event.turnId)?.events.push(event);
    }
  }

  private async answer(event: HostQuestion): Promise<void> {
    const asked = new AbortController();
    this.questions.set(event.questionId, asked);
    try {
      const answer = event.questionKind === "permission"
        ? await this.interceptPermissionRequest(event, asked.signal)
        : await this.askClient(event, asked.signal);
      // The next server asks again.
      if (this.shuttingDown && this.turnsOutliveServer) return;
      await this.host.answerQuestion({ requestId: randomUUID(), questionId: event.questionId, answer });
      this.confirm(event);
    } finally { this.questions.delete(event.questionId); }
  }

  /** Planning questions: forwarded to the attached ACP client. The SDK response
   * allows open-ended actions; anything but accept/decline degrades to cancel. */
  private async askClient(event: Extract<HostQuestion, { questionKind: "input" }>, signal: AbortSignal): Promise<InputAnswer> {
    const turn = this.hostTurns.get(event.turnId);
    while (turn) {
      const ask = turn.onElicitation;
      try {
        const response = await ask?.(event.question, { signal });
        if (response?.action === "accept") return { action: "accept", content: (response.content ?? null) as Record<string, unknown> | null };
        if (response?.action === "decline") return { action: "decline" };
        if (response) break;
      } catch {}
      if (!this.turnsOutliveServer) break;
      const until = Date.now() + CLIENT_AWAY_MS;
      while (turn.onElicitation === ask && !signal.aborted && !this.shuttingDown && Date.now() < until) await Bun.sleep(250);
      if (turn.onElicitation === ask) break;
    }
    return { action: "cancel" };
  }

  runsTurn(requestId: string): boolean {
    return this.hostTurns.has(requestId);
  }

  rejoinTurn(requestId: string, onElicitation: AgentElicitationHandler): void {
    const turn = this.hostTurns.get(requestId);
    if (this.turnsOutliveServer && turn) turn.onElicitation = onElicitation;
  }

  /** Interception is observational; a broken OR HANGING interceptor must
   * never block the turn. The host's policy answers after a minute, and
   * whatever the interceptor was persisting finishes in the background (or
   * fails and logs on its own). */
  private async interceptPermissionRequest(
    event: Extract<HostQuestion, { questionKind: "permission" }>,
    signal: AbortSignal,
  ): Promise<AgentPermissionDecision | null> {
    try {
      const open = await this.prisma.runtimeSession.findFirst({
        where: { id: event.sessionId, status: { not: "closed" } },
        select: { id: true },
      });
      const decision = open && await this.options.onPermissionRequest?.({ sessionId: event.sessionId, raw: event.question }, { signal });
      return decision ? { outcome: decision.outcome } : null;
    } catch {
      return null;
    }
  }

  /** What the host needs to know to connect to any session's agent. */
  private launch(sessionId: string): Pick<StartSessionRequest, "requestId" | "sessionId" | "agentCommands" | "mcpServers" | "askPermission"> {
    return {
      requestId: randomUUID(),
      sessionId,
      agentCommands: agentCommands(this.config),
      mcpServers: sessionMcpServers(sessionId, this.config, this.options.mcpServers ?? []),
      askPermission: Boolean(this.options.onPermissionRequest),
    };
  }

  async ensureSession(
    input: EnsureAgentSessionInput,
  ): Promise<AgentRuntimeSession> {
    if (this.shuttingDown) throw new CleanupTransportBlockedError("Session runtime is shutting down");
    const repository = input.repositoryId
      ? getRepositoryConfig(this.config, input.repositoryId)
      : resolveRepositoryForCwd(this.config, input.cwd);
    const cwdRepository = resolveRepositoryForCwd(this.config, input.cwd);
    if (cwdRepository.id !== repository.id) {
      throw new Error(
        `cwd resolves to repository ${cwdRepository.id}, not ${repository.id}`,
      );
    }
    const normalizedInput: EnsureAgentSessionInput = {
      ...input,
      repositoryId: repository.id,
      machineId: input.machineId ?? input.executionTarget ?? this.config.machine,
    };
    const row = await beginRuntimeSession(this.prisma, normalizedInput, {
      labels: resolveInitialSessionLabels(repository, input.labels),
    });
    try {
      if (this.shuttingDown || this.recoveringSessions.has(row.id)) throw new CleanupTransportBlockedError("Session transport transition is in progress");
      await cleanupExecutionDirectory({ prisma: this.prisma, config: this.config, sessionId: row.id });
      const task = await this.prisma.remoteTask.findUnique({ where: { worktreePath: row.cwd } });
      const started = await this.host.startSession({
        ...this.launch(row.id),
        agent: input.agent,
        cwd: row.cwd,
        sessionOptions: {
          ...(input.model && !PROVIDERS[input.agent].bundledAgent ? { model: input.model } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          env: sessionEnvironment(row.id, this.config, { ...input.agentEnv,
            ...bundledAgentEnvironment(input.agent, this.config, input.model),
            ...(task ? { REMOTE_AGENT_TASK_ID: task.id, ...(task.pinnedToolingRoot ? { REMOTE_AGENT_TOOLING_ROOT: task.pinnedToolingRoot } : {}) } : {}),
          }),
        },
      });
      return await this.attachStartedProvider({
        id: row.id,
        acpxRecordId: started.acpxRecordId ?? row.acpxRecordId ?? row.id,
        acpxSessionId: started.acpxSessionId,
        agentSessionId: started.agentSessionId,
        configOptions: started.configOptions,
      });
    } catch (error) {
      if (!(error instanceof CleanupTransportBlockedError)) await updateRuntimeSessionState(this.prisma, row.id, {
        status: "error",
        recoveryDetail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  pauseTurns(forMs: number): void {
    this.capacity.pause();
    clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => this.resumeTurns(), forMs);
    this.pauseTimer.unref();
  }

  resumeTurns(): void {
    clearTimeout(this.pauseTimer);
    this.capacity.resume();
  }

  /** acpx saves the request ID just before it sends the prompt. */
  async turnWasSent(sessionId: string, requestId: string): Promise<boolean> {
    const session = await this.getSession(sessionId);
    return Boolean(session && (await this.loadRecord(session))?.lastRequestId === requestId);
  }

  getSession(sessionId: string): Promise<AgentRuntimeSession | null> {
    return findRuntimeSession(this.prisma, sessionId);
  }

  observeSessionActivity(sessionId: string) {
    const active = this.activeTurns.get(sessionId);
    const state = active ? "executing" as const
      : this.turnChains.has(sessionId) || this.waitingTurns.get(sessionId)?.size ? "queued" as const : "unknown" as const;
    return { state, observedAt: Date.now(), ...(active ? { requestId: active.requestId } : {}) };
  }

  async reconcileInterruptedSession(sessionId: string): Promise<AgentRuntimeSession> {
    if (this.recoveringSessions.has(sessionId) || this.turnChains.has(sessionId) || this.activeTurns.has(sessionId) || this.waitingTurns.get(sessionId)?.size) {
      throw new Error("Session still has local work in flight; wait for it to stop before resolving");
    }
    this.recoveringSessions.add(sessionId);
    try {
      const session = await this.prisma.runtimeSession.findUniqueOrThrow({ where: { id: sessionId } });
      if (session.status === "closed" || session.closedAt || session.status === "provisioning") throw new Error("Session is closed or still provisioning");
      if (!session.acpxRecordId) throw new Error("Provider process identity is unavailable; recovery cannot prove it stopped");
      const record = await this.readRecord(session.acpxRecordId);
      if (!record || record.acpxRecordId !== session.acpxRecordId || record.cwd !== session.cwd || record.acpSessionId !== session.acpxSessionId) {
        throw new Error("Provider record identity changed or is unavailable; inspect the session before recovery");
      }
      // An agent in a host that outlived the last server is idle, because this session has no open turn.
      const idleInHost = this.turnsOutliveServer && Boolean((await this.ownedSession(sessionId))?.agent);
      if (!idleInHost) await this.assertProviderStopped(record, { activeSince: session.status === "active" ? session.updatedAt.getTime() : undefined });
      // getStatus() reads persisted data too. Check the actual agent PID and
      // reject changing records instead of treating a stored status as liveness.
      const current = await this.readRecord(session.acpxRecordId);
      if (JSON.stringify(current) !== JSON.stringify(record)) throw new Error("Provider record changed during recovery; inspect and retry");
      if (session.status === "active") {
        const changed = await this.prisma.runtimeSession.updateMany({
          where: { id: sessionId, status: "active", closedAt: null, updatedAt: session.updatedAt },
          data: { status: "idle", recoveryDetail: "Provider process confirmed stopped during explicit instruction reconciliation; prior outcome remains unresolved until recorded." },
        });
        if (!changed.count) throw new Error("Session changed during recovery; inspect and retry");
      }
      return await this.requireSession(sessionId);
    } finally { this.recoveringSessions.delete(sessionId); }
  }

  listSessions(
    input: { cwd?: string; repositoryId?: string; includeClosed?: boolean } = {},
  ): Promise<AgentRuntimeSession[]> {
    const repositoryId = input.repositoryId ?? (
      input.cwd ? resolveRepositoryForCwd(this.config, input.cwd).id : undefined
    );
    return listRuntimeSessions(this.prisma, {
      ...(repositoryId ? { repositoryId } : {}),
      ...(input.includeClosed === undefined
        ? {}
        : { includeClosed: input.includeClosed }),
    });
  }

  async history(sessionId: string): Promise<AgentRuntimeMessage[]> {
    const session = await this.requireSession(sessionId, true);
    return await this.host.readHistory({
      requestId: randomUUID(),
      session: { acpxRecordId: session.acpxRecordId, acpxSessionId: session.acpxSessionId, agentSessionId: session.agentSessionId, cwd: session.cwd },
      closed: session.status === "closed" || Boolean(session.closedAt),
    });
  }

  startTurn(input: {
    sessionId: string;
    text: string;
    requestId?: string;
    mode?: "prompt" | "steer";
    signal?: AbortSignal;
    beforeStart?: () => Promise<boolean>;
    onElicitation?: AgentElicitationHandler;
  }): AgentRuntimeTurn {
    if (this.shuttingDown) throw new CleanupTransportBlockedError("Session runtime is shutting down");
    if (this.recoveringSessions.has(input.sessionId)) throw new Error("Session is being reconciled; retry after recovery finishes");
    const requestId = input.requestId ?? randomUUID();
    const queue = new AsyncPushQueue<AgentRuntimeEvent>();
    const completion = deferred<AgentRuntimeTurnResult>();
    let cancelled = false;
    let current: HostTurn | null = null;
    let releaseCapacity: (() => void) | undefined;
    const waiting = new AbortController();
    const waitingForSession = this.waitingTurns.get(input.sessionId) ?? new Set<AbortController>();
    waitingForSession.add(waiting);
    this.waitingTurns.set(input.sessionId, waitingForSession);
    const signal = input.signal ? AbortSignal.any([input.signal, waiting.signal]) : waiting.signal;

    const previous = this.turnChains.get(input.sessionId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        if (cancelled || input.signal?.aborted) {
          completion.resolve({ status: "cancelled", stopReason: "cancelled" });
          queue.close();
          return;
        }
        const session = await this.requireOpenSession(input.sessionId);
        await assertTaskOpen(this.prisma, session.cwd);
        await assertNativeSession(this.prisma, session.id);
        if (this.capacity.full) {
          queue.push({ kind: "update", id: `${requestId}:queued`, sessionId: session.id, requestId, createdAt: Date.now(), update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Queued — waiting for an available agent slot on this machine.\n" } } });
        }
        releaseCapacity = await this.capacity.acquire(signal);
        if (cancelled || signal.aborted) throw new Error("Waiting turn cancelled");
        await this.requireOpenSession(input.sessionId);
        await assertTaskOpen(this.prisma, session.cwd);
        await assertNativeSession(this.prisma, session.id);
        if (signal.aborted) throw new Error("Waiting turn cancelled");
        await assertTaskOpen(this.prisma, session.cwd);
        await assertNativeSession(this.prisma, session.id);
        if (input.beforeStart && !(await input.beforeStart())) {
          completion.resolve({ status: "cancelled", stopReason: "instruction-not-claimed" });
          queue.close();
          return;
        }
        const executionCwd = await cleanupExecutionDirectory({ prisma: this.prisma, config: this.config, sessionId: session.id, requestId });
        await this.handleFor(session, executionCwd);
        if (signal.aborted) throw new Error("Waiting turn cancelled");
        // Conditional on the row still being open: a close that landed after
        // the checks above refuses the turn instead of reviving the session.
        if (!(await updateRuntimeSessionState(this.prisma, session.id, {
          status: "active",
          recoveryDetail: null,
        }))) throw new RuntimeSessionClosedError(session.id);
        await assertTaskOpen(this.prisma, session.cwd);
        await assertNativeSession(this.prisma, session.id);
        if (signal.aborted) throw new Error("Waiting turn cancelled");
        const hostTurn = current = this.hostTurn(session.id, requestId, input.onElicitation);
        const cancelInHost = () => void hostTurn.cancel().catch(() => undefined);
        // Before the request, because the first events can beat its reply.
        this.activeTurns.set(session.id, hostTurn);
        this.hostTurns.set(requestId, hostTurn);
        waitingForSession.delete(waiting);
        signal.addEventListener("abort", cancelInHost, { once: true });
        try {
          await this.startInHost({
            requestId,
            sessionId: session.id,
            text: input.text,
            mode: input.mode ?? "prompt",
            // Without a handler, acpx resolves planning questions non-interactively.
            askInput: Boolean(input.onElicitation),
          }, signal, executionCwd);
        } catch (error) {
          signal.removeEventListener("abort", cancelInHost);
          this.activeTurns.delete(session.id);
          this.hostTurns.delete(requestId);
          throw error;
        }
        try {
          await this.followTurn({ session, turn: hostTurn, settle: completion.resolve, show: (event) => queue.push(event) });
        } finally {
          signal.removeEventListener("abort", cancelInHost);
          queue.close();
        }
      });

    // Setup and control checks can fail before a provider turn exists. They
    // must settle the public result too, otherwise ACP clients hang forever.
    const chained = run.catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      completion.resolve(signal.aborted ? { status: "cancelled", stopReason: this.shuttingDown ? TURN_INTERRUPTED : "cancelled" } : { status: "failed", error: message });
      queue.close();
      if (!signal.aborted && !(error instanceof CleanupTransportBlockedError)) await this.prisma.runtimeSession.updateMany({
        where: { id: input.sessionId, status: { not: "closed" }, closedAt: null },
        data: { status: "error", recoveryDetail: message },
      }).catch(() => undefined);
    }).finally(() => {
      releaseCapacity?.();
      this.cancelledTurns.delete(requestId);
      waitingForSession.delete(waiting);
      if (!waitingForSession.size) this.waitingTurns.delete(input.sessionId);
      if (this.turnChains.get(input.sessionId) === chained) {
        this.turnChains.delete(input.sessionId);
      }
    });
    this.turnChains.set(input.sessionId, chained);

    return {
      requestId,
      events: queue,
      result: completion.promise,
      cancel: async (reason?: string) => {
        cancelled = true;
        this.cancelledTurns.add(requestId);
        waiting.abort();
        if (current) await current.cancel(reason);
      },
    };
  }

  private async startInHost(request: StartTurnRequest, signal: AbortSignal, executionCwd: string | undefined): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.host.startTurn(request);
      } catch (error) {
        // A host that restarted after the agent was resumed doesn't have that agent.
        if (!this.turnsOutliveServer || attempt === START_ATTEMPTS || (await this.whenHostIsBack(() => this.ownedSession(request.sessionId)))?.agent || signal.aborted) throw error;
        await this.handleFor(await this.requireOpenSession(request.sessionId), executionCwd);
      }
    }
  }

  /** For reads that a turn's outcome depends on, which mustn't fail because the host is away. */
  private async whenHostIsBack<T>(read: () => Promise<T>): Promise<T> {
    while (true) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof AgentHostUnavailable) || this.shuttingDown) throw error;
      }
    }
  }

  /** Saves and passes on what happens in a turn that the host is running, until it's over. A server that starts
   * during one gets all of its events again, for clients that missed some. Saving is keyed by the turn, so
   * saving them twice changes nothing. */
  private async followTurn({ session, turn, settle, show }: {
    session: Pick<AgentRuntimeSession, "id" | "agent">;
    turn: HostTurn;
    settle: (result: AgentRuntimeTurnResult) => void;
    show?: (event: AgentRuntimeEvent) => void;
  }): Promise<void> {
    const { requestId } = turn;
    const turnOver = new AbortController();
    const threadLinked = session.agent === "delta"
      ? linkDeltaThread({ prisma: this.prisma, config: this.config, sessionId: session.id, signal: turnOver.signal })
          .catch((error) => console.error("Couldn't save the session's Delta thread:", error))
      : undefined;
    let index = 0;
    try {
      for await (const event of turn.events) {
        if (event.kind === "turnStarted") {
          await this.emitLifecycle({
            kind: "turn",
            id: `${requestId}:started`,
            sessionId: session.id,
            requestId,
            createdAt: event.at,
            phase: "started",
          });
          continue;
        }
        if (event.kind === "update") {
          await this.saveUpdate(session.id, event.update);
          const projected: AgentRuntimeEvent = {
            kind: "update",
            id: `${requestId}:${event.number ?? index++}`,
            sessionId: session.id,
            requestId,
            createdAt: event.at,
            update: event.update,
          };
          show?.(projected);
          await this.emit(projected);
          continue;
        }
        const result = event.result.status === "interrupted" && this.cancelledTurns.has(requestId)
          ? { status: "cancelled" as const, stopReason: "cancelled", session: undefined } : event.result;
        if (result.status === "interrupted") {
          // The host stopped, and its agent with it. Nothing is told that the turn ended, because it's continued.
          await recordInterruptedTurns(this.prisma, [{ sessionId: session.id, turnId: requestId }], "crash");
          await this.saveIdle(session.id);
          settle({ status: "cancelled", stopReason: TURN_INTERRUPTED });
        } else if (result.status !== "completed" && this.interruptedTurns.has(requestId)) {
          // Not over: the next server continues it, so nothing is told it ended.
          await this.saveIdle(session.id, result.session);
          settle({ status: "cancelled", stopReason: TURN_INTERRUPTED });
        } else if (result.status === "failed") {
          await updateRuntimeSessionState(this.prisma, session.id, {
            status: "error",
            recoveryDetail: result.error,
          });
          settle({
            status: "failed",
            error: result.error,
          });
          await this.emitLifecycle({
            kind: "turn",
            id: `${requestId}:failed`,
            sessionId: session.id,
            requestId,
            createdAt: event.at,
            phase: "failed",
            error: result.error,
          });
        } else {
          await this.saveIdle(session.id, result.session);
          settle({
            status: result.status,
            ...(result.stopReason ? { stopReason: result.stopReason } : {}),
          });
          await this.emitLifecycle({
            kind: "turn",
            id: `${requestId}:${result.status}`,
            sessionId: session.id,
            requestId,
            createdAt: event.at,
            phase: result.status,
          });
        }
        this.confirm(event);
        return;
      }
      // This server is stopping, and the turn goes on without it.
      settle({ status: "cancelled", stopReason: TURN_INTERRUPTED });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The turn itself goes on, and the next server saves the rest.
      if (this.shuttingDown && this.turnsOutliveServer) return settle({ status: "cancelled", stopReason: TURN_INTERRUPTED });
      if (this.interruptedTurns.has(requestId)) {
        await updateRuntimeSessionState(this.prisma, session.id, { status: "idle", recoveryDetail: null });
        settle({ status: "cancelled", stopReason: TURN_INTERRUPTED });
        return;
      }
      await updateRuntimeSessionState(this.prisma, session.id, {
        status: "error",
        recoveryDetail: message,
      });
      settle({ status: "failed", error: message });
      await this.emitLifecycle({
        kind: "turn",
        id: `${requestId}:failed`,
        sessionId: session.id,
        requestId,
        createdAt: Date.now(),
        phase: "failed",
        error: message,
      });
    } finally {
      if (this.activeTurns.get(session.id) === turn) this.activeTurns.delete(session.id);
      this.hostTurns.delete(requestId);
      turnOver.abort();
      await threadLinked;
    }
  }

  /** Turns of one session that were open when this server started, oldest first. */
  private adoptTurns(sessionId: string, openTurns: OpenTurn[]): void {
    const turns = openTurns.map(({ turnId }) => this.hostTurn(sessionId, turnId));
    for (const turn of turns) this.hostTurns.set(turn.requestId, turn);
    this.activeTurns.set(sessionId, turns[0]!);
    const release = this.capacity.occupy();
    const follow = async () => {
      const session = await this.requireSession(sessionId, true);
      for (const turn of turns) {
        if (this.shuttingDown) return;
        this.activeTurns.set(sessionId, turn);
        // The end of the one before left it idle.
        await updateRuntimeSessionState(this.prisma, sessionId, { status: "active", recoveryDetail: null });
        await this.followTurn({ session, turn, settle: () => undefined });
      }
    };
    const chained = follow()
      .catch((error) => console.error(`Couldn't follow the open turns of ${sessionId}:`, error))
      .finally(() => {
        release();
        for (const { requestId } of turns) {
          this.cancelledTurns.delete(requestId);
          this.hostTurns.delete(requestId);
        }
        this.activeTurns.delete(sessionId);
        if (this.turnChains.get(sessionId) === chained) this.turnChains.delete(sessionId);
      });
    this.turnChains.set(sessionId, chained);
  }

  private hostTurn(sessionId: string, turnId: string, onElicitation?: AgentElicitationHandler): HostTurn {
    return {
      requestId: turnId,
      events: new AsyncPushQueue(),
      onElicitation,
      cancel: (reason) => this.host.cancelTurn({ requestId: randomUUID(), sessionId, turnId, reason }),
    };
  }

  /** Once what the event changes is saved, the host can forget it. */
  private confirm({ number, hostId }: AgentHostEvent): void {
    if (number === undefined || hostId === undefined) return;
    void this.host.confirmEvents?.({ requestId: randomUUID(), hostId, numbers: [number] })
      .catch((error) => console.error("The agent host couldn't forget an event:", error));
  }

  async enqueue(input: {
    sessionId: string;
    text: string;
    requestId?: string;
    sourceMessageId?: string;
  }): Promise<string> {
    if (this.recoveringSessions.has(input.sessionId)) throw new Error("Session is being reconciled");
    const session = await this.requireSession(input.sessionId);
    if (this.recoveringSessions.has(input.sessionId)) throw new Error("Session is being reconciled");
    if (session.status === "closed" || session.closedAt) throw new Error("Session is closed");
    // A fallback router can race its recovery pass. Claim source ownership
    // with the instruction so a losing route cannot publish false failure.
    const receipt = await this.prisma.$transaction(async (tx) => {
      if (this.recoveringSessions.has(input.sessionId)) throw new Error("Session is being reconciled");
      const current = await tx.runtimeSession.findUniqueOrThrow({ where: { id: input.sessionId } });
      if (current.status === "closed" || current.closedAt) throw new Error("Session is closed");
      return queueInstruction(tx, input);
    });
    void deliverInstructions(this.prisma, this, this.config).catch(() => undefined);
    return receipt.id;
  }

  async steer(_input: { sessionId: string; requestId: string; targetRequestId: string; text: string; beforeSend: () => Promise<boolean> }) {
    // acpx 0.13.2 forwards mode=steer but its manager never interprets it.
    // Starting a concurrent prompt would create a second provider writer.
    return { status: "unsupported" as const, detail: "Installed acpx has no confirmed native active-turn steering capability; this comment remains queued." };
  }

  async setMode(sessionId: string, mode: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    await this.handleFor(session);
    await this.saveIdle(session.id, await this.host.setMode({ requestId: randomUUID(), sessionId, mode }));
  }

  async setConfigOption(
    sessionId: string,
    key: string,
    value: string,
  ): Promise<SessionConfigOption[]> {
    const session = await this.requireSession(sessionId);
    await this.handleFor(session);
    const response = await this.host.setConfigOption({ requestId: randomUUID(), sessionId, key, value });
    await updateRuntimeSessionState(this.prisma, session.id, {
      status: "idle",
      configOptions: response.configOptions,
      recoveryDetail: null,
    });
    return response.configOptions;
  }

  async switchAgent(
    sessionId: string,
    agent: ProviderId,
    model?: string,
  ): Promise<AgentRuntimeSession> {
    const session = await this.requireSession(sessionId);
    if (session.agent === agent) return session;
    if (this.activeTurns.has(sessionId)) {
      throw new Error("cannot switch agent while a turn is active");
    }
    const transcript = (await this.history(sessionId))
      .map((message) => `${message.role === "user" ? "User" : "Agent"}: ${message.text}`)
      .join("\n\n")
      .slice(-24_000);
    await this.handleFor(session);
    const priorEnvironment = (await this.loadRecord(session))?.acpx?.session_options?.env;
    await this.host.closeSession({
      requestId: randomUUID(),
      sessionId,
      reason: `Switching Remote Agent session to ${agent}`,
    });
    await this.host.forgetSession({ requestId: randomUUID(), sessionId, what: "agent" });
    const switched = await prepareRuntimeAgentSwitch(this.prisma, {
      id: sessionId,
      agent,
    });
    await endDeltaThreadLinks(this.prisma, sessionId);
    try {
      const started = await this.host.startSession({
        ...this.launch(switched.id),
        agent,
        cwd: switched.cwd,
        sessionOptions: { env: sessionEnvironment(sessionId, this.config, { ...priorEnvironment, ...bundledAgentEnvironment(agent, this.config, model) }),
          ...(transcript ? {
              systemPrompt:
                "Continue the existing Remote Agent conversation summarized below. Preserve its context and wait for the user's next request.\n\n" +
                transcript,
            } : {}),
        },
      });
      return await this.attachStartedProvider({
        id: switched.id,
        acpxRecordId: started.acpxRecordId ?? switched.id,
        acpxSessionId: started.acpxSessionId,
        agentSessionId: started.agentSessionId,
        configOptions: started.configOptions,
      });
    } catch (error) {
      await updateRuntimeSessionState(this.prisma, switched.id, {
        status: "error",
        recoveryDetail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async cancel(sessionId: string, reason?: string): Promise<void> {
    for (const waiting of this.waitingTurns.get(sessionId) ?? []) waiting.abort();
    const active = this.activeTurns.get(sessionId);
    if (active) {
      this.cancelledTurns.add(active.requestId);
      await active.cancel(reason);
      return;
    }
    const session = await this.requireSession(sessionId);
    if (session.agent === "delta" && (await latestDeltaAppTurn(this.prisma, sessionId))?.running) return;
    await this.handleFor(session);
    await this.host.cancelSession({ requestId: randomUUID(), sessionId, reason });
  }

  async close(sessionId: string, reason: string): Promise<void> {
    if (this.recoveringSessions.has(sessionId)) throw new Error("Session is being reconciled");
    for (const waiting of this.waitingTurns.get(sessionId) ?? []) waiting.abort();
    const session = await this.requireSession(sessionId);
    if (this.recoveringSessions.has(sessionId)) throw new Error("Session is being reconciled");
    const { closed } = await this.host.closeSession({ requestId: randomUUID(), sessionId, reason });
    if (!closed && !isUnusedLink(session)) {
      // A confirmed cleanup can close its original logical session after a
      // restart without spawning a provider inside the now-retired checkout.
      const record = await this.loadRecord(session);
      if (!record || record.cwd !== session.cwd || record.acpSessionId !== session.acpxSessionId) throw new Error("Provider close identity is unavailable");
      await this.assertProviderStopped(record);
    }
    await updateRuntimeSessionState(this.prisma, session.id, {
      status: "closed",
      closedAt: new Date(),
      recoveryDetail: null,
    });
    await this.host.forgetSession({ requestId: randomUUID(), sessionId, what: "connection" });
  }

  async moveSession(sessionId: string, cwd: string): Promise<void> {
    if (this.recoveringSessions.has(sessionId) || this.turnChains.has(sessionId)) throw new Error("Session has a message in progress");
    // Refuses new turns until the move is done.
    this.recoveringSessions.add(sessionId);
    try {
      const session = await this.requireOpenSession(sessionId);
      await this.host.moveSession({ requestId: randomUUID(), sessionId, acpxRecordId: session.acpxRecordId, cwd });
      await this.prisma.runtimeSession.update({ where: { id: sessionId }, data: { cwd, worktreePath: cwd } });
    } finally { this.recoveringSessions.delete(sessionId); }
  }

  async output(sessionId: string): Promise<string | null> {
    const messages = await this.history(sessionId);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "agent") return message.text;
    }
    return null;
  }

  subscribe(
    sessionId: string,
    listener: (event: AgentRuntimeEvent) => void | Promise<void>,
  ): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(sessionId);
    };
  }

  subscribeAll(
    listener: (event: AgentRuntimeEvent) => void | Promise<void>,
  ): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const controllers of this.waitingTurns.values()) for (const waiting of controllers) waiting.abort();
    this.capacity.stop();
    clearTimeout(this.pauseTimer);
    if (this.turnsOutliveServer) {
      await this.leaveTurns();
      // The host can be down, and this server has to stop either way.
      await Promise.race([this.releaseIdleSessions(), Bun.sleep(SETTLE_TURNS_MS)]);
    } else {
      await this.stopTurns();
      await this.releaseIdleSessions();
    }
  }

  private async releaseIdleSessions(): Promise<void> {
    // Logical sessions and persistent provider conversations survive a daemon
    // restart. Only release handles this daemon owns and can prove are idle;
    // unresolved active work is never relabeled or adopted as an idle transport.
    const idle: string[] = [];
    for (const { sessionId: id, agent } of await this.ownedSessions()) {
      if (!agent || this.activeTurns.has(id) || this.turnChains.has(id) || this.waitingTurns.get(id)?.size || this.recoveringSessions.has(id)) continue;
      const session = await this.prisma.runtimeSession.findUnique({ where: { id } });
      if (session && ["idle", "closed"].includes(session.status)) idle.push(id);
    }
    if (idle.length) await this.releaseIdleTransports({ sessionIds: idle, check: async () => {}, commit: async () => {} });
  }

  /** The host goes on with them, and the next server picks them up. */
  private async leaveTurns(): Promise<void> {
    for (const turn of this.hostTurns.values()) turn.events.close();
    await Promise.race([Promise.allSettled(this.turnChains.values()), Bun.sleep(SETTLE_TURNS_MS)]);
  }

  private async stopTurns(): Promise<void> {
    const running = [...this.activeTurns].filter(([, turn]) => !this.cancelledTurns.has(turn.requestId));
    for (const [, turn] of running) this.interruptedTurns.add(turn.requestId);
    await recordInterruptedTurns(this.prisma, running.map(([sessionId, turn]) => ({ sessionId, turnId: turn.requestId })), "update")
      .catch((error) => console.error("Couldn't record the interrupted turns; the next start treats them as a crash:", error));
    // Cancelling a Delta turn would stop it in Delta's app, which can finish it without us.
    const delta = new Set((await this.prisma.runtimeSession.findMany({
      where: { id: { in: running.map(([sessionId]) => sessionId) }, agentCommand: "delta" }, select: { id: true },
    })).map(({ id }) => id));
    const stopping = [...this.activeTurns].filter(([sessionId]) => !delta.has(sessionId));
    await Promise.allSettled(stopping.map(([, turn]) => turn.cancel("Remote Agent shutting down")));
    await Promise.race([
      Promise.allSettled([...this.turnChains].filter(([sessionId]) => !delta.has(sessionId)).map(([, chain]) => chain)),
      Bun.sleep(SETTLE_TURNS_MS),
    ]);
  }

  /** Historical rows confer no transport ownership. This observer never opens,
   * adopts or closes a provider, including a closed row with a live process. */
  async assertClosedProviderAbsent(sessionId: string): Promise<void> {
    const busy = async () => Boolean((await this.ownedSession(sessionId))?.agent) || this.activeTurns.has(sessionId) || this.turnChains.has(sessionId)
      || this.recoveringSessions.has(sessionId) || Boolean(this.waitingTurns.get(sessionId)?.size);
    const session = await this.prisma.runtimeSession.findUniqueOrThrow({ where: { id: sessionId } });
    if (session.status !== "closed" || await busy()) throw new Error("Closed historical provider still has live or uncertain ownership");
    const record = session.acpxRecordId ? await this.readRecord(session.acpxRecordId) : null;
    if (!record || record.acpxRecordId !== session.acpxRecordId || record.cwd !== session.cwd || record.acpSessionId !== session.acpxSessionId
      || record.agentSessionId !== (session.agentSessionId ?? undefined)) throw new Error("Closed historical provider identity is unavailable");
    await this.assertProviderStopped(record);
    const current = await this.prisma.runtimeSession.findUniqueOrThrow({ where: { id: sessionId } });
    for (const key of ["status", "cwd", "acpxRecordId", "acpxSessionId", "agentSessionId"] as const) if (current[key] !== session[key]) throw new Error("Closed historical provider identity changed");
    if (JSON.stringify(await this.readRecord(session.acpxRecordId!)) !== JSON.stringify(record)) throw new Error("Closed historical provider record changed during absence observation");
    if (await busy()) throw new Error("Closed historical provider still has live or uncertain ownership");
    await this.assertProviderStopped(record);
  }

  async withClosedFamilyReservation<T>(input: ClosedFamilyReservation<T>): Promise<T> {
    const initial = await readClosedFamilyOwnership(this.prisma, input.scope, this.config.machine);
    const ids = initial.ids;
    const busy = (id: string) => this.activeTurns.has(id) || this.turnChains.has(id)
      || this.recoveringSessions.has(id) || this.releasingSessions.has(id) || Boolean(this.waitingTurns.get(id)?.size);
    if (this.shuttingDown || ids.some(busy)) throw new Error("Closed family has live or uncertain runtime ownership");
    for (const id of ids) { this.recoveringSessions.add(id); this.releasingSessions.add(id); }
    try {
      // Asked under the reservation, so nothing can start in between.
      if ((await this.ownedSessions(ids)).length) throw new Error("Closed family has live or uncertain runtime ownership");
      const current = await readClosedFamilyOwnership(this.prisma, input.scope, this.config.machine);
      if (closedFamilyDigest(initial) !== closedFamilyDigest(current)) throw new Error("Closed family ownership changed before reservation");
      const saved: Array<{session: (typeof current.sessions)[number]; record: AcpSessionRecord}> = [];
      for (const session of current.sessions) {
        const record = session.acpxRecordId ? await this.readRecord(session.acpxRecordId) : null;
        if (!record || record.acpxRecordId !== session.acpxRecordId || record.acpSessionId !== session.acpxSessionId || record.cwd !== session.cwd || record.agentSessionId !== (session.agentSessionId ?? undefined)) throw new Error("Original closed-family provider identity is unavailable");
        await this.assertProviderStopped(record); saved.push({ session, record });
      }
      const assertUnchanged = async () => {
        assertRequestActive();
        for (const {session,record} of saved) {
          const owned = await this.ownedSession(session.id);
          if (owned?.agent || owned?.connection || this.activeTurns.has(session.id) || this.turnChains.has(session.id) || this.waitingTurns.get(session.id)?.size) throw new Error("Closed family gained a provider writer");
          if (closedFamilyDigest(await this.readRecord(session.acpxRecordId!)) !== closedFamilyDigest(record)) throw new Error("Closed-family provider record changed");
          await this.assertProviderStopped(record);
        }
      };
      await assertUnchanged();
      const evidence: ClosedProviderEvidence[] = saved.map(({session,record}) => ({sessionId:session.id,recordDigest:closedFamilyDigest(record),historyDigest:closedFamilyDigest(record.messages),messages:record.messages,
        lastPromptAt:record.lastPromptAt??null,lastUsedAt:record.lastUsedAt,lastRequestId:record.lastRequestId??null,absence:record.pid===undefined?"recorded-exit":"recorded-pid-ESRCH"}));
      return await input.run(evidence, assertUnchanged);
    } finally { for (const id of ids) { this.recoveringSessions.delete(id); this.releasingSessions.delete(id); } }
  }

  async releaseIdleTransports(input: { sessionIds: string[]; mode?: "stopped-only"; check: () => Promise<void>; commit: (evidence?: ClosedProviderEvidence[], assertUnchanged?: () => Promise<void>) => Promise<void> }): Promise<void> {
    const ids = [...new Set(input.sessionIds)].sort();
    const busy = (id: string) => this.recoveringSessions.has(id) || this.turnChains.has(id) || this.activeTurns.has(id) || Boolean(this.waitingTurns.get(id)?.size);
    const stoppedOnly = input.mode === "stopped-only";
    if (!ids.length || ids.some(busy) || stoppedOnly && this.shuttingDown) throw new Error("Provider still has local work in flight");
    for (const id of ids) { this.recoveringSessions.add(id); this.releasingSessions.add(id); }
    try {
      await input.check();
      // Validate the entire family before stopping the first owned transport.
      const owned: Array<{ id: string; record: AcpSessionRecord; running: boolean }> = [];
      for (const id of ids) {
        const session = await this.prisma.runtimeSession.findUniqueOrThrow({ where: { id } });
        if (!stoppedOnly && !["idle", "closed"].includes(session.status)) throw new Error("Provider session is not idle");
        const record = session.acpxRecordId ? await this.readRecord(session.acpxRecordId) : null;
        if (!record) throw new Error("Provider transport identity is unavailable");
        if (record.acpxRecordId !== session.acpxRecordId || record.cwd !== session.cwd || record.acpSessionId !== session.acpxSessionId
          || record.agentSessionId !== (session.agentSessionId ?? undefined)) throw new Error("Provider transport identity changed");
        const held = await this.ownedSession(id), agent = held?.agent, running = Boolean(agent && held?.connection);
        if (stoppedOnly || !running) await this.assertProviderStopped(record);
        if (agent && (agent.acpxRecordId !== record.acpxRecordId || agent.acpxSessionId !== record.acpSessionId)) throw new Error("Owned provider handle changed");
        owned.push({ id, record, running });
      }
      for (const entry of owned) {
        await input.check();
        assertRequestActive();
        if (!stoppedOnly && entry.running) await this.host.closeSession({ requestId: randomUUID(), sessionId: entry.id, reason: "Release idle transport for original-task cleanup", keepConversation: true });
        // close is a transport acknowledgment, not proof that a stale/foreign
        // provider exited. Observe the exact recorded process before proceeding.
        await this.assertProviderStopped(entry.record, { waitMs: stoppedOnly ? 0 : 5_000 });
        await this.host.forgetSession({ requestId: randomUUID(), sessionId: entry.id, what: "everything" });
      }
      await input.check();
      assertRequestActive();
      const evidence = stoppedOnly ? owned.map(({ id, record }): ClosedProviderEvidence => ({ sessionId: id, recordDigest: closedFamilyDigest(record), historyDigest: closedFamilyDigest(record.messages), messages: record.messages,
        lastPromptAt: record.lastPromptAt ?? null, lastUsedAt: record.lastUsedAt, lastRequestId: record.lastRequestId ?? null, absence: record.pid === undefined ? "recorded-exit" : "recorded-pid-ESRCH" })) : undefined;
      const assertUnchanged = async () => {
        assertRequestActive();
        for (const { id, record } of owned) {
          if (await this.ownedSession(id) || closedFamilyDigest(await this.readRecord(record.acpxRecordId)) !== closedFamilyDigest(record)) throw new Error("Stopped provider identity changed");
          await this.assertProviderStopped(record);
        }
      };
      if (stoppedOnly) await assertUnchanged();
      await input.commit(evidence, stoppedOnly ? assertUnchanged : undefined);
    } finally { for (const id of ids) { this.recoveringSessions.delete(id); this.releasingSessions.delete(id); } }
  }

  private async requireSession(sessionId: string, allowClosedHistory = false): Promise<AgentRuntimeSession> {
    if (this.releasingSessions.has(sessionId)) throw new Error("Session transport transition is in progress");
    const session = await findRuntimeSession(this.prisma, sessionId);
    if (!session) throw new Error(`runtime session not found: ${sessionId}`);
    if (session.status === "closed" && !allowClosedHistory) {
      throw new Error(`runtime session is closed: ${sessionId}`);
    }
    return session;
  }

  /** New work needs an open session: a closure timestamp alone (legacy idle
   * rows) refuses it too. History and close keep using requireSession. */
  private async requireOpenSession(sessionId: string): Promise<AgentRuntimeSession> {
    const session = await this.requireSession(sessionId);
    if (session.closedAt) throw new RuntimeSessionClosedError(sessionId);
    return session;
  }

  /** Makes sure the session's agent is running. */
  private async handleFor(session: AgentRuntimeSession, executionCwd?: string): Promise<void> {
    if (this.shuttingDown) throw new CleanupTransportBlockedError("Session runtime is shutting down");
    if (!executionCwd) await cleanupExecutionDirectory({ prisma: this.prisma, config: this.config, sessionId: session.id });
    const launch: ResumeSessionRequest = {
      ...this.launch(session.id),
      agent: session.agent,
      cwd: session.cwd,
      ...(executionCwd ? { executionCwd } : {}),
      ...(isUnusedLink(session) ? {
        resumeSessionId: session.acpxSessionId!,
        sessionOptions: { env: sessionEnvironment(session.id, this.config, bundledAgentEnvironment(session.agent, this.config)) },
      } : {}),
    };
    const resumed = await this.host.resumeSession(launch);
    if (!resumed.started) return;
    await this.attachStartedProvider({
      id: session.id,
      acpxRecordId: resumed.acpxRecordId ?? session.acpxRecordId ?? session.id,
      acpxSessionId: resumed.acpxSessionId,
      agentSessionId: resumed.agentSessionId,
      configOptions: session.configOptions,
    });
  }

  /** Attach a provider this runtime just started. If the session closed while
   * it was starting, stop that provider while keeping its saved conversation,
   * have the host forget it and surface the refusal. A failed stop is reported,
   * and the host keeps the live provider so that it is not orphaned. */
  private async attachStartedProvider(
    input: Parameters<typeof attachRuntimeSession>[1],
  ): Promise<AgentRuntimeSession> {
    try {
      return await attachRuntimeSession(this.prisma, input);
    } catch (error) {
      if (!(error instanceof RuntimeSessionClosedError)) throw error;
      try {
        await this.host.closeSession({ requestId: randomUUID(), sessionId: input.id, reason: "Session closed while its provider was starting", keepConversation: true });
      } catch (closeError) {
        throw new Error(`${error.message}; stopping the provider started for it failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`, { cause: closeError });
      }
      await this.host.forgetSession({ requestId: randomUUID(), sessionId: input.id, what: "everything" });
      throw error;
    }
  }

  private async loadRecord(
    session: AgentRuntimeSession,
  ): Promise<AcpSessionRecord | null> {
    if (!session.acpxRecordId) return null;
    return await this.readRecord(session.acpxRecordId);
  }

  private readRecord(acpxRecordId: string): Promise<AcpSessionRecord | null> {
    return this.host.readRecord({ requestId: randomUUID(), acpxRecordId });
  }

  private assertProviderStopped(record: AcpSessionRecord, options: { activeSince?: number; waitMs?: number } = {}): Promise<void> {
    const { acpxRecordId, pid, agentStartedAt, lastPromptAt, lastAgentExitAt } = record;
    return this.host.assertStopped({ requestId: randomUUID(), process: { acpxRecordId, pid, agentStartedAt, lastPromptAt, lastAgentExitAt }, ...options });
  }

  private ownedSessions(sessionIds?: string[]): Promise<OwnedSession[]> {
    return this.host.ownedSessions({ requestId: randomUUID(), sessionIds });
  }

  private async ownedSession(sessionId: string): Promise<OwnedSession | undefined> {
    return (await this.ownedSessions([sessionId]))[0];
  }

  private async saveIdle(sessionId: string, status?: HostSessionStatus): Promise<void> {
    await updateRuntimeSessionState(this.prisma, sessionId, {
      status: "idle",
      recoveryDetail: null,
      ...status,
    });
  }

  private async saveUpdate(sessionId: string, update: Extract<HostTurnEvent, { kind: "update" }>["update"]): Promise<void> {
    if (update.sessionUpdate === "usage_update") {
      const { sessionUpdate: _, ...usage } = update;
      await updateRuntimeSessionState(this.prisma, sessionId, { usage: usage as AgentRuntimeUsage });
    } else if (update.sessionUpdate === "config_option_update") {
      await updateRuntimeSessionState(this.prisma, sessionId, { configOptions: update.configOptions });
    }
  }

  private async emit(event: AgentRuntimeEvent): Promise<void> {
    const listeners = [
      ...(this.listeners.get(event.sessionId) ?? []),
      ...this.globalListeners,
    ];
    await Promise.all(listeners.map((listener) => listener(event)));
  }

  private async emitLifecycle(
    event: Omit<Extract<AgentRuntimeEvent, { kind: "turn" }>, "sequence">,
  ): Promise<void> {
    if (event.phase === "completed") {
      const output = (await this.whenHostIsBack(() => this.output(event.sessionId)))?.trim() ?? "";
      event = { ...event, output: output.length > 8000 ? `…${output.slice(-8000)}` : output };
    }
    const saved = await appendRuntimeLifecycleEvent(this.prisma, event);
    if (event.phase === "started" && this.config.compute?.enabled) {
      // appendRuntimeLifecycleEvent follows promptStarted, not queueing or
      // provider process creation. Recovery uses this exact persisted time.
      await (await import("../../services/tasks/compute-admission.ts")).confirmComputeDelivery({
        prisma: this.prisma, machineId: this.config.machine, policy: this.config.compute,
        config: this.config, runtime: this,
        sessionId: event.sessionId, requestId: event.requestId,
      }).catch(() => console.error("Compute offer delivery requires reconciliation"));
    }
    await recordSourceLifecycle(this.prisma, saved);
    await this.emit(saved);
  }
}

export function agentCommands(config: Pick<ServerConfig, "acpxAgentCommands">): Partial<Record<ProviderId, string[]>> {
  return { ...bundledAgentCommands(), ...config.acpxAgentCommands };
}

/** A linked thread that hasn't had a message yet, so acpx has no record of it and no process was started. */
function isUnusedLink(session: AgentRuntimeSession): boolean {
  return !session.acpxRecordId && Boolean(session.acpxSessionId);
}

/** acpx knows the other providers' adapters. These run from this checkout. acpx only
 * resumes a session whose command is unchanged, so it can't hold a versioned path such as Bun's own. */
function bundledAgentCommands(): Record<string, string[]> {
  return Object.fromEntries(Object.entries(PROVIDERS).flatMap(([id, { bundledAgent }]) =>
    bundledAgent ? [[id, ["bun", path.resolve(import.meta.dir, "../../../..", bundledAgent.entry)]]] : []));
}

function bundledAgentEnvironment(agent: ProviderId, config: ServerConfig, model?: string): Record<string, string> {
  const { bundledAgent } = PROVIDERS[agent];
  if (!bundledAgent) return {};
  return {
    [bundledAgent.stateDirVariable]: deltaStateDir(config),
    ...(model ? { [bundledAgent.modelVariable]: model } : {}),
  };
}

/** Server-owned facts about the session itself, injected into the harness
    process so the remote-agent MCP server (a child of it) knows which
    session it serves and where the control socket is. */
export function sessionEnvironment(
  sessionId: string,
  config: Pick<ServerConfig, "controlIpcPath">,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    ...extra,
    REMOTE_AGENT_SESSION_ID: sessionId,
    REMOTE_AGENT_SOCKET: config.controlIpcPath,
  };
}

export function sessionMcpServers(sessionId: string, config: Pick<ServerConfig, "controlIpcPath">, servers: McpServer[]): McpServer[] {
  return servers.map((server) => {
    if (server.name !== "remote-agent" || !("command" in server)) return server;
    const env = sessionEnvironment(sessionId, config, Object.fromEntries(server.env.map(({ name, value }) => [name, value])));
    return { ...server, env: Object.entries(env).map(([name, value]) => ({ name, value })) };
  });
}

export function createAcpxSessionRuntime(
  prisma: PrismaClient,
  config: ServerConfig,
  options: ConstructorParameters<typeof AcpxSessionRuntime>[2] = {},
): AgentSessionRuntime {
  return new AcpxSessionRuntime(prisma, config, options);
}
