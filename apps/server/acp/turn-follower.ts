import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import type { PrismaClient } from "../../../generated/prisma/client.ts";
import { isResend } from "../services/sessions/turn-ids.ts";
import type { AgentElicitationHandler, AgentRuntimeEvent, AgentRuntimeMessage, AgentRuntimeTurnResult, AgentRuntimeUpdateEvent, AgentSessionRuntime } from "../../../types/runtime/index.ts";

/** What a bridge had of a prompt's answer when its connection broke. */
export const ReceivedSchema = z.object({
  /** The turn its last update came from. Null if it had none. */
  turnId: z.string().nullable(),
  /** That update's place in the turn. */
  index: z.number().int(),
  /** The agent's text in that turn. */
  text: z.string(),
});
export type Received = z.infer<typeof ReceivedSchema>;

const POLL_MS = 500;
/** How long a turn can have no sign of life before it counts as lost. */
const LOST_MS = 10_000;
/** How long a turn's updates are kept after it ends, for a bridge that is still reconnecting. */
const KEEP_MS = 10 * 60_000;
const LOST = "The server stopped while the agent was working, and this turn can't be continued. Send a message to carry on.";

interface TurnUpdates {
  requestId: string;
  updates: AgentRuntimeUpdateEvent[];
}

type TurnState =
  | { kind: "over"; result: AgentRuntimeTurnResult }
  | { kind: "continued"; turnId: string; instructionId: string | null; reattach: boolean; resend: boolean }
  | { kind: "running" | "waiting" | "lost" | "neverSent" };

/** Lets a client that lost its connection get the rest of a turn, including one that a restart cut off and continued. */
export class TurnFollower {
  /** The latest turn of each session. */
  private readonly turns = new Map<string, TurnUpdates>();
  private readonly waiting = new Map<string, Set<() => void>>();
  /** Turns started by this server's ACP clients, which can be queued before the runtime knows their ID. */
  private readonly open = new Set<string>();

  constructor(private readonly prisma: PrismaClient, private readonly runtime: AgentSessionRuntime) {
    runtime.subscribeAll((event) => this.record(event));
  }

  started(requestId: string, result: Promise<AgentRuntimeTurnResult>): void {
    this.open.add(requestId);
    void result.finally(() => this.open.delete(requestId));
  }

  private record(event: AgentRuntimeEvent): void {
    const latest = this.turns.get(event.sessionId);
    if (event.kind === "update") {
      if (latest?.requestId === event.requestId) latest.updates.push(event);
      else this.turns.set(event.sessionId, { requestId: event.requestId, updates: [event] });
    } else if (event.phase !== "started" && latest?.requestId === event.requestId) {
      setTimeout(() => { if (this.turns.get(event.sessionId) === latest) this.turns.delete(event.sessionId); }, KEEP_MS).unref();
    }
    for (const wake of this.waiting.get(event.sessionId) ?? []) wake();
  }

  /** Sends what `received` doesn't have, until the turn is over. Or, if the agent was
   * never given the prompt, the turn ID to send it with. */
  async follow(input: {
    sessionId: string;
    requestId: string;
    prompt: string;
    received: Received;
    cancelled: AbortSignal;
    /** The client's connection. */
    closed: AbortSignal;
    onElicitation: AgentElicitationHandler;
    onUpdate: (update: Pick<AgentRuntimeUpdateEvent, "update"> & { id?: string }) => Promise<void>;
  }): Promise<AgentRuntimeTurnResult | { sendAs: string }> {
    const { sessionId, received, cancelled, closed, onUpdate } = input;
    let turnId = received.turnId ?? input.requestId;
    let instructionId: string | null = null;
    let sent = 0, after = received.index, repeated = "";
    let updates: AgentRuntimeUpdateEvent[] | undefined;
    let quietSince: number | undefined, cancelling = false;

    while (true) {
      closed.throwIfAborted();
      const event = this.nextEvent(sessionId);
      try {
        // Before the updates, so that a turn that's over has them all.
        const state = await this.stateOf(sessionId, turnId, instructionId);
        const latest = this.turns.get(sessionId);
        if (latest?.requestId === turnId) updates = latest.updates;
        for (; updates && sent < updates.length; sent++) {
          const update = updates[sent]!;
          const place = updatePlace(update.id);
          if (!place || place.index <= after) continue;
          const fresh = withoutRepeated(update, repeated);
          repeated = fresh.repeated;
          if (fresh.update) await onUpdate(fresh.update);
        }

        if (state.kind === "over" || state.kind === "continued") {
          const reattach = state.kind === "continued" && state.reattach;
          // The last server ran it, so only the saved conversation has the rest. `/reattach` answers with the whole turn again.
          if (!updates && !reattach && !(state.kind === "continued" && state.resend)) {
            const missing = missingText(answerText(await this.runtime.history(sessionId), turnId === input.requestId ? input.prompt : null, state.kind === "over"), received.text);
            if (missing) await onUpdate({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: missing } } });
          }
          if (state.kind === "over") return state.result;
          ({ turnId, instructionId } = state);
          updates = undefined;
          sent = 0;
          after = -1;
          repeated = reattach ? received.text : "";
          continue;
        }
        if (state.kind === "neverSent") return cancelled.aborted ? { status: "cancelled" } : { sendAs: turnId };
        if (state.kind === "running") this.runtime.rejoinTurn?.(turnId, input.onElicitation);
        if (state.kind === "running" && cancelled.aborted && !cancelling) {
          cancelling = true;
          await this.runtime.cancel(sessionId, "Cancelled by the client");
        }
        quietSince = state.kind === "lost" ? quietSince ?? Date.now() : undefined;
        if (quietSince && Date.now() - quietSince > LOST_MS) return { status: "failed", error: LOST };
        await Promise.race([event.happened, sleep(POLL_MS)]);
      } finally { event.stop(); }
    }
  }

  private nextEvent(sessionId: string) {
    const waiting = this.waiting.get(sessionId) ?? new Set();
    this.waiting.set(sessionId, waiting);
    let wake!: () => void;
    const happened = new Promise<void>((resolve) => { wake = resolve; });
    waiting.add(wake);
    return { happened, stop: () => {
      waiting.delete(wake);
      if (!waiting.size && this.waiting.get(sessionId) === waiting) this.waiting.delete(sessionId);
    } };
  }

  private async stateOf(sessionId: string, turnId: string, instructionId: string | null): Promise<TurnState> {
    // First, because a turn that the last server saw end can still be sending its updates again.
    if (this.runtime.observeSessionActivity?.(sessionId).requestId === turnId) return { kind: "running" };
    if (this.runtime.runsTurn?.(turnId)) return { kind: "waiting" };
    const events = await this.prisma.runtimeLifecycleEvent.findMany({ where: { runtimeSessionId: sessionId, requestId: turnId } });
    const end = events.find(({ phase }) => phase !== "started");
    if (end) return { kind: "over", result: { status: end.phase as AgentRuntimeTurnResult["status"], ...(end.error ? { error: end.error } : {}) } };

    const interrupted = await this.prisma.interruptedTurn.findUnique({ where: { turnId } });
    if (interrupted?.state === "continued") return { kind: "continued", turnId: interrupted.continuationTurnId!, instructionId: interrupted.instructionId, reattach: interrupted.reattach, resend: isResend(interrupted.continuationTurnId) };
    if (interrupted?.state === "dismissed") return { kind: "over", result: { status: "cancelled" } };
    if (interrupted?.state.startsWith("stop")) return { kind: "over", result: { status: "failed", error: LOST } };
    if (interrupted) return { kind: "waiting" };

    if (this.open.has(turnId)) return { kind: "waiting" };
    if (instructionId) {
      const instruction = await this.prisma.runtimeInstruction.findUnique({ where: { id: instructionId } });
      if (instruction && ["failed", "cancelled"].includes(instruction.state)) return { kind: "over", result: { status: "cancelled" } };
      return { kind: "waiting" };
    }
    return { kind: events.length || await this.runtime.turnWasSent?.(sessionId, turnId) ? "lost" : "neverSent" };
  }
}

/** Adds an update to what was received. */
export function noteReceived(received: Received, update: AgentRuntimeUpdateEvent["update"], id: unknown): void {
  if (typeof id === "string") {
    const place = updatePlace(id);
    if (!place) return;
    if (place.turnId !== received.turnId) received.text = "";
    Object.assign(received, place);
  }
  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") received.text += update.content.text;
}

/** Update IDs are `<turn ID>:<place in the turn>`. Null for the server's own notices, such as a full queue. */
export function updatePlace(id: string): { turnId: string; index: number } | null {
  const colon = id.lastIndexOf(":"), index = Number(id.slice(colon + 1));
  return Number.isInteger(index) ? { turnId: id.slice(0, colon), index } : null;
}

/** The agent's answer to `prompt`, or null for one the server sent itself, which only counts if it was the last. */
function answerText(messages: AgentRuntimeMessage[], prompt: string | null, last: boolean): string {
  const start = messages.map((message) => message.role === "user" && (prompt === null ? last : message.text.trim() === prompt)).lastIndexOf(true);
  if (start < 0) return "";
  const answer = messages.slice(start + 1);
  const next = answer.findIndex(({ role }) => role === "user");
  return answer.slice(0, next < 0 ? undefined : next).map(({ text }) => text).join("\n\n");
}

/** What comes after `received` in `whole`. The saved text can have other spacing than the updates had. If they
 * differ in anything else this returns nothing, because missing text is better than text in the wrong place. */
export function missingText(whole: string, received: string): string {
  let at = 0;
  for (const character of received.replace(/\s+/g, "")) {
    while (at < whole.length && /\s/.test(whole[at]!)) at++;
    if (!whole.startsWith(character, at)) return "";
    at += character.length;
  }
  return whole.slice(at).trim() ? whole.slice(at) : "";
}

/** Drops text from the start of a repeated answer for as long as it matches what the client already has. */
function withoutRepeated(event: AgentRuntimeUpdateEvent, repeated: string): { update: AgentRuntimeUpdateEvent | null; repeated: string } {
  const { update } = event;
  if (!repeated || update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return { update: event, repeated };
  const { text } = update.content;
  if (repeated.startsWith(text)) return { update: null, repeated: repeated.slice(text.length) };
  const fresh = text.startsWith(repeated) ? text.slice(repeated.length) : text;
  return { update: { ...event, update: { ...update, content: { ...update.content, text: fresh } } }, repeated: "" };
}
