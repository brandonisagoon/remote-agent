import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface SessionState {
  sessionId: string;
  cwd: string;
  threadId?: string;
  worktreesAttached?: boolean;
  /** The thread was already in use before this session, and its owner carries on using it. */
  adopted?: boolean;
  /** The thread our messages are sent from. Any other message in `threadId` isn't ours. */
  senderThreadId?: string;
  /** `thread watch` item IDs of the messages we sent. */
  sentItemIds: string[];
  /** How many of our messages the thread had when we sent the last one. Null until it's sent. */
  sentBefore: number | null;
  /** A turn we started hasn't ended yet, so a restarted delta-acp may still cancel it. */
  turnRunning: boolean;
  /**
   * What the client already has of each item: characters of text, or a tool call's status.
   * Delta can't resume a watch, it always replays the whole thread, so this is our position.
   */
  delivered: Record<string, number | string>;
}

/** One JSON file per ACP session. */
export class SessionStore {
  constructor(readonly directory: string) {}

  create(cwd: string): SessionState {
    const state: SessionState = {
      sessionId: crypto.randomUUID(),
      cwd,
      sentItemIds: [],
      sentBefore: null,
      turnRunning: false,
      delivered: {},
    };
    this.save(state);
    return state;
  }

  read(sessionId: string): SessionState | undefined {
    const file = this.file(sessionId);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  }

  save(state: SessionState): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = this.file(state.sessionId);
    writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  private file(sessionId: string): string {
    // The ID comes from the client, so it mustn't be able to point outside the directory.
    return path.join(this.directory, `${encodeURIComponent(sessionId)}.json`);
  }
}
