import { RequestError, type SessionUpdate, type StopReason } from "@agentclientprotocol/sdk";

import { DeltaError, type DeltaCli, type DeltaEvent, type DeltaItem, type ProducerStatus, type SendResult } from "./delta-cli.ts";
import type { SessionState, SessionStore } from "./session-store.ts";
import { textUpdate, threadMessage, toolCall } from "./translate.ts";
import { attachWorktrees, mountEnv } from "./worktrees.ts";

/** Delta can send a turn's last items just after saying it's idle. */
const SETTLE_MS = 300;
const TURN_START_TIMEOUT_MS = 60_000;
const MAX_WATCH_FAILURES = 5;

const TEXT_UPDATES = {
  agent_message: "agent_message_chunk",
  agent_thought: "agent_thought_chunk",
} as const;

export interface SessionOptions {
  delta: DeltaCli;
  store: SessionStore;
  model?: string;
  organization?: string;
  /** After a restart in the middle of a turn, `session/resume` sends nothing: the next prompt decides. */
  holdCutOff?: boolean;
}

class Deferred<T> {
  settled = false;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = (value) => {
      this.settled = true;
      resolve(value);
    };
    this.reject = reject;
  });
  constructor() {
    // Whoever awaits it still sees the error; this stops Bun exiting when nobody is yet.
    this.promise.catch(() => {});
  }
}

interface ActivePrompt {
  done: Deferred<StopReason>;
  sending: "not yet" | "waiting" | "now" | "done";
  /** Our message has appeared in the thread. */
  landed: boolean;
  /** A turn has run, or produced something, since it landed. */
  answered: boolean;
  cancelled: boolean;
}

export class Session {
  private prompting?: ActivePrompt;
  private mounted = false;
  private turnRunning = false;
  private settleTimer?: Timer;
  /** What the thread says now isn't for the client, because it belongs to somebody else's turn. */
  private muted = false;
  private turnOver = new Deferred<void>();

  private watcher?: AbortController;
  private live = new Deferred<void>();
  /** The current watch is past its snapshot. `live` resolves just after, once we know if a turn is running. */
  private caughtUp = false;
  /** The client asked for the whole conversation, including its own messages. */
  private replaying = false;
  /** Still reading up to our last message; `reading` means its answer is being sent again. */
  private reattaching?: "finding" | "reading";
  /** The turn that answers the message we picked up. Someone else may have started another one since. */
  private reattachedTurn?: string;
  private texts = new Map<string, { update: (typeof TEXT_UPDATES)[keyof typeof TEXT_UPDATES]; length: number }>();
  private lastToolCalls = new Map<string, string>();

  constructor(
    readonly state: SessionState,
    private readonly options: SessionOptions,
    private readonly notify: (update: SessionUpdate) => Promise<void>,
  ) {}

  /**
   * Sends the client the conversation: all of it with `replay`, otherwise only what it hasn't had.
   * An adopted thread's is mostly its owner's, so without `replay` the client gets none of it.
   */
  async attach({ replay, cwd }: { replay: boolean; cwd: string }): Promise<void> {
    if (this.prompting) throw RequestError.invalidRequest(undefined, "this session is still answering a prompt");
    if (cwd !== this.state.cwd) {
      this.update({ cwd });
      this.mounted = false;
    }
    if (!this.state.threadId) return;
    if (!replay && !this.watcher && this.options.holdCutOff && this.state.turnRunning) return;
    if (replay) {
      this.close();
      this.state.delivered = {};
      this.replaying = true;
    }
    if (!this.watcher) this.muted = !replay && this.state.adopted === true;
    await this.watch();
  }

  async prompt(text: string): Promise<StopReason> {
    if (this.prompting) throw RequestError.invalidRequest(undefined, "this session is still answering a prompt");
    const prompt: ActivePrompt = { done: new Deferred(), sending: "not yet", landed: false, answered: false, cancelled: false };
    this.prompting = prompt;
    let startTimer: Timer | undefined;
    // Nothing said before our message is sent can be an answer to it.
    this.muted = true;
    try {
      this.update({ sentBefore: null });
      await this.prepareThread(text);
      await this.watch();
      if (this.turnRunning) {
        // Delta would answer us within that turn: its other output would look like our answer, and
        // cancelling us would stop it.
        prompt.sending = "waiting";
        await Promise.race([this.turnOver.promise, prompt.done.promise]);
      }
      if (prompt.cancelled) return "cancelled";

      this.muted = false;
      prompt.sending = "now";
      this.update({ turnRunning: true, sentBefore: this.state.sentItemIds.length });
      const { wake } = await this.send(text).catch((error) => {
        this.update({ turnRunning: false });
        throw error;
      });
      prompt.sending = "done";
      startTimer = setTimeout(() => {
        if (prompt.answered) return;
        const reason = wake ? ` (${wake.status}${wake.reason ? `: ${wake.reason}` : ""})` : "";
        prompt.done.reject(new DeltaError(`Delta received the message but didn't start answering it${reason}`, "not_answered"));
      }, TURN_START_TIMEOUT_MS);
      if (prompt.cancelled) await this.stop();
      return await prompt.done.promise;
    } finally {
      clearTimeout(startTimer);
      this.prompting = undefined;
      this.muted = false;
    }
  }

  /**
   * Picks up the last message's turn after delta-acp was restarted. Delta kept running it meanwhile.
   * Its whole answer is sent, even parts the client had, because the client lost the turn they were in.
   */
  async reattach(): Promise<StopReason> {
    if (this.prompting) throw RequestError.invalidRequest(undefined, "this session is still answering a prompt");
    const { threadId, sentItemIds, sentBefore } = this.state;
    if (!threadId || sentBefore === null || sentItemIds.length <= sentBefore) {
      throw RequestError.invalidRequest(undefined, "the last message didn't reach Delta");
    }
    const prompt: ActivePrompt = { done: new Deferred(), sending: "done", landed: false, answered: false, cancelled: false };
    this.prompting = prompt;
    this.close();
    this.reattaching = "finding";
    this.reattachedTurn = undefined;
    this.muted = true;
    try {
      await this.watch();
      return await prompt.done.promise;
    } finally {
      this.reattaching = undefined;
      this.prompting = undefined;
    }
  }

  async cancel(): Promise<void> {
    const prompt = this.prompting;
    if (prompt) {
      // A second stop could reach the next turn, which may not be ours.
      if (prompt.cancelled) return;
      prompt.cancelled = true;
      if (prompt.sending === "waiting") prompt.done.resolve("cancelled");
      // prompt() stops the turn itself once the message is sent.
      if (prompt.sending !== "done") return;
    } else if (!this.state.turnRunning) {
      // The running turn, if any, was started in the Delta app.
      return;
    }
    await this.stop();
  }

  close(): void {
    this.watcher?.abort();
    this.watcher = undefined;
    clearTimeout(this.settleTimer);
  }

  private async stop(): Promise<void> {
    try {
      await this.options.delta.run(["thread", "stop", this.state.threadId!]);
    } catch (error) {
      // Not `cancelled`: the turn may still be running.
      this.prompting?.done.reject(error);
      if (!this.prompting) console.error("delta-acp: couldn't stop the turn:", error);
    }
  }

  private update(changes: Partial<SessionState>): void {
    Object.assign(this.state, changes);
    this.options.store.save(this.state);
  }

  /** Each step is saved, so a failed one is retried by the next prompt without repeating the others. */
  private async prepareThread(firstMessage: string): Promise<void> {
    const { delta, store, model } = this.options;
    const { cwd, sessionId } = this.state;
    if (!this.mounted) {
      await mountEnv(cwd, store.directory);
      this.mounted = true;
    }
    if (!this.state.threadId) {
      const title = firstMessage.trim().split("\n")[0]!.slice(0, 80);
      const { thread_id } = await delta.run<{ thread_id: string }>(
        ["thread", "create", `--title=${title}`, ...(model ? ["--model", model] : [])],
        { cwd },
      );
      this.update({ threadId: thread_id });
    }
    if (!this.state.worktreesAttached) {
      await attachWorktrees(delta, cwd, this.state.threadId!);
      this.update({ worktreesAttached: true });
    }
    if (!this.state.senderThreadId) {
      const { thread_id } = await delta.run<{ thread_id: string }>([
        "thread", "create", "--source", "delta-acp", "--external-id", sessionId,
        "--organization", await this.organization(), "--visibility", "private",
      ]);
      this.update({ senderThreadId: thread_id });
    }
  }

  private async organization(): Promise<string> {
    if (this.options.organization) return this.options.organization;
    const { organizations } = await this.options.delta.run<{ organizations: { id: string; current: boolean }[] }>(["org", "list"]);
    const current = organizations.find((organization) => organization.current);
    if (!current) throw new DeltaError("Delta has no organization selected. Choose one in the Delta app.", "organization_required");
    return current.id;
  }

  /**
   * Delta only accepts messages from a thread whose agent is in the middle of a turn, so we record
   * one in our own sender thread around each send. It never contains the message itself.
   */
  private async send(text: string): Promise<SendResult> {
    const { delta } = this.options;
    const { sessionId, threadId, senderThreadId: sender } = this.state;
    const { producer } = await delta.run<{ producer: ProducerStatus }>([
      "thread", "status", sender!, "--source", "delta-acp", "--external-id", sessionId,
    ]);

    let sequence = producer.next_sequence;
    const record = (update: object, turnSequence?: number) => ({ schemaVersion: 1, sequence: sequence++, turnSequence, update });
    const turnState = (state: "running" | "idle", turn: number) => record({ sessionUpdate: "state_update", state }, turn);

    const records = [];
    if (sequence === 1) records.push(record({ sessionUpdate: "session_info_update", title: "delta-acp message sender" }));
    if (producer.turn?.status === "running") records.push(turnState("idle", producer.turn.sequence));
    const turn = sequence;
    records.push(turnState("running", turn));
    await delta.append(sender!, sessionId, records);
    try {
      return await delta.run<SendResult>(["thread", "send", threadId!, "--from", sender!], { stdin: text });
    } finally {
      await delta.append(sender!, sessionId, [turnState("idle", turn)]).catch((error) => {
        console.error("delta-acp: couldn't end the sender's turn; the next message will:", error);
      });
    }
  }

  /** Resolves once the thread's existing items have been read. */
  private watch(): Promise<void> {
    if (!this.watcher) {
      this.watcher = new AbortController();
      this.live = new Deferred();
      void this.keepWatching(this.watcher.signal);
    }
    return this.live.promise;
  }

  private async keepWatching(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (true) {
      this.caughtUp = false;
      if (this.reattaching) this.reattaching = "finding";
      this.texts.clear();
      try {
        for await (const event of this.options.delta.watch(this.state.threadId!, signal)) {
          if (signal.aborted) return;
          if (event.type === "live") failures = 0;
          await this.handle(event);
        }
        return;
      } catch (error) {
        if (signal.aborted) return;
        clearTimeout(this.settleTimer);
        const retryable = error instanceof DeltaError && error.retryable;
        if (!retryable || ++failures >= MAX_WATCH_FAILURES) {
          this.watcher = undefined;
          this.live.reject(error);
          this.prompting?.done.reject(error);
          return;
        }
        if (this.live.settled) this.live = new Deferred();
        await Bun.sleep(250 * 2 ** failures);
        if (signal.aborted) return;
      }
    }
  }

  private async handle(event: DeltaEvent): Promise<void> {
    switch (event.type) {
      case "item":
        return this.onItem(event.item);
      case "item.append": {
        const text = this.texts.get(event.id);
        return text && this.sendText(event.id, text, event.text);
      }
      case "live":
        this.caughtUp = true;
        this.replaying = false;
        if (this.reattaching === "finding") this.prompting!.done.reject(new DeltaError("The last message isn't in the Delta thread any more", "failed"));
        this.reattaching = undefined;
        return;
      case "turn":
        this.leaveReattachedTurn(event.turn_id);
        this.onTurn(event.state === "running");
        // Delta always follows "live" with this.
        if (this.caughtUp) this.live.resolve();
        return;
    }
  }

  private async onItem(item: DeltaItem): Promise<void> {
    if (this.reattaching === "reading") {
      if (item.turn_id) this.reattachedTurn ??= item.turn_id;
      delete this.state.delivered[item.id];
    }
    this.leaveReattachedTurn(item.turn_id);
    if (this.reattaching === "finding" && item.id === this.state.sentItemIds.at(-1)) {
      this.reattaching = "reading";
      this.muted = false;
      // It had time to start before the restart, so an idle thread means it's over.
      Object.assign(this.prompting!, { landed: true, answered: true });
    }
    const message = threadMessage(item);
    if (message) {
      if (this.state.delivered[item.id] !== undefined) return;
      const ours = message.senderThreadId !== undefined && message.senderThreadId === this.state.senderThreadId;
      if (ours) this.onOwnMessage(item.id);
      if (!ours || this.replaying) await this.tell(textUpdate("user_message_chunk", message.text));
      this.state.delivered[item.id] = message.text.length;
      this.options.store.save(this.state);
    } else if (item.kind === "tool_call") {
      await this.onToolCall(item);
    } else if (item.kind in TEXT_UPDATES) {
      const text = { update: TEXT_UPDATES[item.kind as keyof typeof TEXT_UPDATES], length: 0 };
      this.texts.set(item.id, text);
      await this.sendText(item.id, text, String(item.content.text ?? ""));
    }
  }

  /** The next turn is somebody else's, so none of it belongs to our answer. */
  private leaveReattachedTurn(turnId: string | null | undefined): void {
    if (!turnId || !this.reattachedTurn || turnId === this.reattachedTurn) return;
    this.reattachedTurn = undefined;
    this.reattaching = undefined;
    this.muted = true;
    this.update({ turnRunning: false });
    this.prompting?.done.resolve("end_turn");
  }

  private onOwnMessage(itemId: string): void {
    if (!this.state.sentItemIds.includes(itemId)) this.state.sentItemIds.push(itemId);
    if (!this.prompting || this.prompting.sending === "not yet") return;
    this.prompting.landed = true;
    this.prompting.answered = this.turnRunning;
  }

  /** `text` follows the first `known.length` characters of the item; sends only what the client lacks. */
  private async sendText(itemId: string, known: { update: Parameters<typeof textUpdate>[0]; length: number }, text: string): Promise<void> {
    const delivered = Number(this.state.delivered[itemId] ?? 0);
    const fresh = text.slice(Math.max(0, delivered - known.length));
    known.length += text.length;
    if (fresh) await this.deliver(itemId, known.length, textUpdate(known.update, fresh));
  }

  private async onToolCall(item: DeltaItem): Promise<void> {
    const call = toolCall(item);
    const delivered = this.state.delivered[item.id];
    if (!this.caughtUp && delivered === call.status) return;
    // Delta repeats a tool call for changes ACP doesn't show.
    const serialized = JSON.stringify(call);
    if (delivered !== undefined && this.lastToolCalls.get(item.id) === serialized) return;
    this.lastToolCalls.set(item.id, serialized);
    await this.deliver(item.id, call.status, {
      sessionUpdate: delivered === undefined ? "tool_call" : "tool_call_update",
      ...call,
    } as SessionUpdate);
  }

  private async tell(update: SessionUpdate): Promise<void> {
    if (!this.muted) await this.notify(update);
  }

  private async deliver(itemId: string, position: number | string, update: SessionUpdate): Promise<void> {
    await this.tell(update);
    this.state.delivered[itemId] = position;
    this.options.store.save(this.state);
    if (this.prompting?.landed) this.prompting.answered = true;
  }

  private onTurn(running: boolean): void {
    clearTimeout(this.settleTimer);
    const prompt = this.prompting;
    if (running) {
      if (!this.turnRunning) this.turnOver = new Deferred();
      this.turnRunning = true;
      if (!prompt?.landed) return;
      prompt.answered = true;
      // A cancel that arrived before the turn started had nothing to stop.
      if (prompt.cancelled) void this.stop();
      return;
    }
    this.settleTimer = setTimeout(() => this.onSettled(), SETTLE_MS);
  }

  private onSettled(): void {
    const prompt = this.prompting;
    this.turnRunning = false;
    this.turnOver.resolve();
    if (!prompt) this.muted = false;
    // Idle, but not because it finished with our message: it hasn't started on it yet.
    if (prompt && !prompt.answered) return;
    this.reattachedTurn = undefined;
    this.update({ turnRunning: false });
    prompt?.done.resolve(prompt.cancelled ? "cancelled" : "end_turn");
  }
}
