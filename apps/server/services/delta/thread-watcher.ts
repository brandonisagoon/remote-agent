import { setTimeout as sleep } from "node:timers/promises";

import type { PrismaClient, RuntimeSessionResourceLink } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import type { AgentRuntimeLifecycleEvent, AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import type { DeltaCli, DeltaEvent, DeltaItem } from "../../../delta-acp/delta-cli.ts";
import type { SharedTurns } from "../../acp/shared-turns.ts";
import { publishSessionIssueUpdate } from "../sessions/issue-updates.ts";
import { NoLinkedSourceIssueError } from "../sessions/questions.ts";
import { advanceRuntimeEventCursor, appendRuntimeLifecycleEvent, getRuntimeEventCursor } from "../sessions/runtime-registry.ts";
import { DELTA_APP, deltaCli, latestDeltaAppTurn } from "./threads.ts";

const TICK_MS = 1_000;
/** Delta can send a turn's last items just after saying it's idle. */
const SETTLE_MS = 300;
const RETRY_MS = { first: 1_000, longest: 60_000 };
const MAX_QUOTE = 200;
const MAX_REPLY = 8_000;

const retryDelay = (failures: number) => Math.min(RETRY_MS.longest, RETRY_MS.first * 2 ** (failures - 1));

interface Turn {
  id: string;
  startedAt: number | null;
  /** What was typed in the Delta app to start it. Null if a message from an agent (ours too) or nothing did. */
  asked: string | null;
  /** The agent's messages, by item ID. */
  replies: Map<string, string>;
  reported: boolean;
}

/** Watches the Delta thread of every open session, for turns that were started in the Delta app. */
export function startDeltaThreadWatchers(input: { prisma: PrismaClient; config: ServerConfig; runtime: AgentSessionRuntime; shared?: SharedTurns }): () => Promise<void> {
  const watching = new Map<string, AbortController>();
  const running = new Set<Promise<void>>();
  const delta = deltaCli(input.config);
  let stopped = false;

  const tick = async () => {
    const links = await input.prisma.runtimeSessionResourceLink.findMany({ where: {
      provider: "delta", resourceType: "thread", relationship: "runs", endedAt: null,
      runtimeSession: { agentCommand: "delta", status: { not: "closed" }, closedAt: null },
    } });
    if (stopped) return;
    for (const [id, controller] of watching) {
      if (links.some((link) => link.id === id)) continue;
      controller.abort();
      watching.delete(id);
    }
    for (const link of links) {
      if (watching.has(link.id)) continue;
      const controller = new AbortController();
      watching.set(link.id, controller);
      const run = new ThreadWatcher(input.prisma, input.runtime, delta, link, input.shared).run(controller.signal);
      running.add(run);
      void run.finally(() => running.delete(run));
    }
  };

  let ticking: Promise<void> | undefined;
  const timer = setInterval(() => {
    ticking ??= tick().catch((error) => console.error("Couldn't list the Delta threads to watch:", error)).finally(() => { ticking = undefined; });
  }, TICK_MS);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await ticking;
    for (const controller of watching.values()) controller.abort();
    await Promise.all(running);
  };
}

class ThreadWatcher {
  /** Messages that no turn has started from yet. `asked` is null for an agent's. */
  private messages: Array<{ at: number | null; asked: string | null }> = [];
  private readonly seen = new Set<string>();
  /** Turns that haven't been dealt with, oldest first. */
  private turns: Turn[] = [];
  /** The turn Delta is running, or null. `settled` once that has been so for a moment. */
  private current: { id: string | null } | null = null;
  private settled = false;
  private settleTimer?: Timer;
  private live = false;
  private positioned = false;
  private work = Promise.resolve();
  /** The turn that open clients are being sent, and how much of each reply they have. Kept when the watch restarts. */
  private showing: { turnId: string; follows: boolean; sent: Map<string, number> } | null = null;
  private report = () => {};

  constructor(
    private readonly prisma: PrismaClient,
    private readonly runtime: AgentSessionRuntime,
    private readonly delta: DeltaCli,
    private readonly link: RuntimeSessionResourceLink,
    private readonly shared?: SharedTurns,
  ) {}

  private get sessionId() { return this.link.runtimeSessionId; }
  private get cursor() { return { runtimeSessionId: this.sessionId, consumer: `delta-thread:v1:${this.link.externalId}` }; }

  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await this.watch(signal);
      } catch (error) {
        if (signal.aborted) return;
        // Otherwise the session would stay busy for as long as Delta is closed.
        await this.release().catch(() => undefined);
        failures = Date.now() - startedAt > RETRY_MS.longest ? 1 : failures + 1;
        if (failures === 1) console.warn(`Stopped watching Delta thread ${this.link.externalId}, and will keep trying: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(retryDelay(failures), undefined, { signal }).catch(() => undefined);
      }
    }
  }

  /** Delta replays the whole thread each time, so this starts from nothing each time too. */
  private async watch(signal: AbortSignal): Promise<void> {
    this.messages = [];
    this.seen.clear();
    this.turns = [];
    this.current = null;
    this.live = this.positioned = this.settled = false;
    const failed = new AbortController();
    this.report = () => { this.work = this.work.then(() => this.catchUp()).catch((error) => failed.abort(error)); };
    try {
      for await (const event of this.delta.watch(this.link.externalId, AbortSignal.any([signal, failed.signal]))) {
        this.read(event);
        if (this.live) this.report();
      }
      failed.signal.throwIfAborted();
    } finally {
      clearTimeout(this.settleTimer);
      await this.work;
    }
  }

  private settle(): void {
    this.settled = false;
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settled = true;
      this.report();
    }, SETTLE_MS);
  }

  private read(event: DeltaEvent): void {
    if (event.type === "live") this.live = true;
    if (event.type === "turn") {
      this.current = event.state === "running" ? { id: event.turn_id } : null;
      this.settle();
    }
    if (event.type === "item") this.readItem(event.item);
    if (event.type === "item.append") {
      const replies = this.turns.find((turn) => turn.replies.has(event.id))?.replies;
      replies?.set(event.id, replies.get(event.id)! + event.text);
    }
  }

  private readItem(item: DeltaItem): void {
    const at = item.created_at ?? null;
    if (item.kind === "user_message" || item.kind === "cross_agent_message") {
      if (this.seen.has(item.id)) return;
      this.seen.add(item.id);
      this.messages.push({ at, asked: item.kind === "user_message" ? String(item.content.text ?? "") : null });
      return;
    }
    if (!item.turn_id) return;
    if (!this.seen.has(item.turn_id)) {
      this.seen.add(item.turn_id);
      // It started from the last message before it. A later one is for the next turn.
      let before = this.messages.length;
      while (before && (this.messages[before - 1]!.at ?? 0) > (at ?? Infinity)) before--;
      const asked = this.messages.splice(0, before).at(-1)?.asked ?? null;
      this.turns.push({ id: item.turn_id, startedAt: at, asked, replies: new Map(), reported: false });
      if (this.live) this.settle();
    } else {
      // A message typed during a turn is answered in it, so it doesn't start the next one.
      this.messages = this.messages.filter((message) => (message.at ?? 0) > (at ?? Infinity));
    }
    if (item.kind === "agent_message") {
      this.turns.find((turn) => turn.id === item.turn_id)?.replies.set(item.id, String(item.content.text ?? ""));
    }
  }

  /** Saves what's new, one step at a time. A failure restarts the watch. */
  private async catchUp(): Promise<void> {
    if (!this.positioned) {
      const { sourceCursor } = await getRuntimeEventCursor(this.prisma, this.cursor);
      const linkedAt = this.link.createdAt.getTime();
      this.turns = this.turns.slice(this.turns.findIndex((turn) => turn.id === sourceCursor) + 1)
        .filter((turn) => (turn.startedAt ?? 0) > linkedAt);
      this.positioned = true;
    }
    for (let turn = this.turns[0]; turn; turn = this.turns[0]) {
      if (turn.asked !== null && !turn.reported) await this.started(turn);
      if (turn.asked !== null) this.show(turn, turn.asked);
      const over = this.settled && (this.current === null || (this.current.id !== null && this.current.id !== turn.id));
      if (!over) return;
      if (turn.asked !== null) await this.ended(turn, turn.asked);
      await advanceRuntimeEventCursor(this.prisma, { ...this.cursor, sourceCursor: turn.id, generation: 0n });
      this.turns.shift();
    }
  }

  /** Sends open clients what they don't have yet of a turn. */
  private show(turn: Turn, asked: string): void {
    const { shared, sessionId } = this;
    if (!shared) return;
    const turnId = `${DELTA_APP}${sessionId}:${turn.id}`;
    if (this.showing?.turnId !== turnId) {
      const follows = shared.start({ sessionId, turnId, startedAt: turn.startedAt ?? 0, asked });
      this.showing = { turnId, follows, sent: new Map() };
    }
    const { follows, sent } = this.showing;
    if (!follows) return;
    for (const [id, reply] of turn.replies) {
      const text = reply.slice(sent.get(id) ?? 0);
      if (!text) continue;
      const separator = sent.size && !sent.has(id) ? "\n\n" : "";
      sent.set(id, reply.length);
      shared.send({ sessionId, turnId, first: false, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: separator + text } } });
    }
  }

  private lifecycle(turn: Turn, event: Pick<AgentRuntimeLifecycleEvent, "phase" | "createdAt" | "output">) {
    const requestId = `${DELTA_APP}${this.sessionId}:${turn.id}`;
    return appendRuntimeLifecycleEvent(this.prisma, { kind: "turn", id: `${requestId}:${event.phase}`, sessionId: this.sessionId, requestId, ...event });
  }

  private async started(turn: Turn): Promise<void> {
    await this.lifecycle(turn, { phase: "started", createdAt: turn.startedAt ?? Date.now() });
    // Comments wait in the inbox while the session is active.
    await this.prisma.runtimeSession.updateMany({
      where: { id: this.sessionId, status: { in: ["idle", "error"] }, closedAt: null },
      data: { status: "active", recoveryDetail: null },
    });
    turn.reported = true;
  }

  private async ended(turn: Turn, asked: string): Promise<void> {
    const reply = [...turn.replies.values()].map((text) => text.trim()).filter(Boolean).at(-1);
    // The output is the comment itself, so every attempt to post it has the same text.
    const output = reply ? `${quote(asked)}\n\n${reply.length > MAX_REPLY ? `…${reply.slice(-MAX_REPLY)}` : reply}` : "";
    await this.lifecycle(turn, { phase: "completed", createdAt: Date.now(), output });
    await this.release();
  }

  /** The session is free again, unless it's busy with something else. */
  private async release(): Promise<void> {
    if ((this.runtime.observeSessionActivity?.(this.sessionId).state ?? "unknown") !== "unknown") return;
    if (!(await latestDeltaAppTurn(this.prisma, this.sessionId))) return;
    await this.prisma.runtimeSession.updateMany({ where: { id: this.sessionId, status: "active", closedAt: null }, data: { status: "idle" } });
  }
}

function quote(asked: string): string {
  const text = asked.replace(/\s+/g, " ").trim();
  return `> **Asked in Delta:** ${text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}…` : text || "(a message without text)"}`;
}

const waiting = new Map<string, { failures: number; until: number }>();

/**
 * Posts the answer of a turn from the Delta app on the session's issue. Returns whether that's settled; if not, the
 * journal offers the event again. It never gives up, because nothing else would post the answer.
 */
export async function postDeltaAppReply(config: ServerConfig, prisma: PrismaClient, event: AgentRuntimeLifecycleEvent): Promise<boolean> {
  const { sessionId, requestId, output } = event;
  if (!requestId.startsWith(DELTA_APP) || event.phase !== "completed" || !output) return true;
  const session = await prisma.runtimeSession.findUnique({ where: { id: sessionId } });
  if (!session || session.status === "closed" || session.role === "delegate") return true;
  const update = await prisma.runtimeIssueUpdate.findUnique({ where: { runtimeSessionId_requestKey: { runtimeSessionId: sessionId, requestKey: requestId } } });
  if (update?.published) return true;
  const previous = waiting.get(event.id);
  if (previous && Date.now() < previous.until) return false;
  try {
    await publishSessionIssueUpdate({ prisma, config, sessionId, requestKey: requestId, body: output, evidence: [] });
  } catch (error) {
    if (!(error instanceof NoLinkedSourceIssueError)) {
      const failures = (previous?.failures ?? 0) + 1;
      waiting.set(event.id, { failures, until: Date.now() + retryDelay(failures) });
      if (failures === 1) console.warn(`Couldn't post a reply from the Delta app yet, and will keep trying: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  waiting.delete(event.id);
  return true;
}
