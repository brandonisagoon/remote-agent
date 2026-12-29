import type { PrismaClient } from "../../../generated/prisma/client.ts";
import type { AgentRuntimeEvent, AgentRuntimeUpdateEvent, AgentSessionRuntime } from "../../../types/runtime/index.ts";
import { FRESH_CONTINUATION } from "../services/sessions/interrupted-turns.ts";
import { acpLog } from "./log.ts";

export interface SharedUpdate {
  sessionId: string;
  turnId: string;
  /** The first of its turn, which is what was asked. */
  first: boolean;
  update: AgentRuntimeUpdateEvent["update"];
}

type Listener = (update: SharedUpdate) => void;

/**
 * Every session's turns as they happen, so that a client can show the ones it didn't start: from a Linear comment,
 * another client or the Delta app.
 *
 * A turn that began before this server did is left out, because a client could already have part of it. Its
 * history has all of it when the session is opened again.
 */
export class SharedTurns {
  private readonly listeners = new Set<Listener>();
  /** What clients asked, by turn, until the turn is over. */
  private readonly asked = new Map<string, string>();
  /** The turns that listeners are being sent. */
  private readonly showing = new Set<string>();
  private work = Promise.resolve();
  private readonly since = Date.now();

  constructor(private readonly prisma: Pick<PrismaClient, "runtimeInstruction">, runtime: Pick<AgentSessionRuntime, "subscribeAll">) {
    runtime.subscribeAll((event) => {
      this.work = this.work.then(() => this.read(event)).catch((error) => acpLog("couldn't share a turn", error));
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A client's own prompt. Other prompts are saved as instructions. */
  prompted(turnId: string, text: string): void {
    this.asked.set(turnId, text);
  }

  /** Returns whether the turn's updates should follow. */
  start(input: { sessionId: string; turnId: string; startedAt: number; asked: string }): boolean {
    if (input.startedAt < this.since) return false;
    this.send({ ...input, first: true, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: input.asked } } });
    return true;
  }

  send({ sessionId, turnId, first, update }: SharedUpdate): void {
    for (const listener of this.listeners) listener({ sessionId, turnId, first, update });
  }

  private async read(event: AgentRuntimeEvent): Promise<void> {
    const { sessionId, requestId: turnId } = event;
    if (event.kind === "update") {
      if (this.showing.has(turnId)) this.send({ sessionId, turnId, first: false, update: event.update });
      return;
    }
    if (event.phase !== "started") {
      this.showing.delete(turnId);
      this.asked.delete(turnId);
      return;
    }
    // Continuing a turn that was cut off would repeat what was already shown. Most of those have no message here.
    if (turnId.startsWith(FRESH_CONTINUATION)) return;
    const asked = this.asked.get(turnId) ?? (await this.prisma.runtimeInstruction.findUnique({ where: { id: turnId } }))?.text;
    if (asked !== undefined && this.start({ sessionId, turnId, startedAt: event.createdAt, asked })) this.showing.add(turnId);
  }
}
