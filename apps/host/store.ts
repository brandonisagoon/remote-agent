import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

import type { NumberedHostEvent } from "../../lib/agent-host.ts";
import type { AgentHostEvent, ConfirmEventsRequest, OpenTurn } from "../../types/runtime/agent-host.ts";

const REPLIES_KEPT_MS = 7 * 24 * 60 * 60_000;

/** Whether a host has nothing left that a server must still save. It may be running. */
export function nothingUnsaved(file: string): boolean {
  const db = new Database(file, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return !db.query("SELECT 1 FROM events UNION ALL SELECT 1 FROM turns LIMIT 1").get();
  } finally { db.close(); }
}

/** What the host must remember for the server: events it hasn't confirmed, turns that aren't settled, and requests already done. */
export class HostStore {
  private readonly db: Database;
  /** New if the file is. Event numbers only mean something together with it. */
  readonly hostId: string;

  constructor(file: string) {
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec(`
      -- First, because switching to WAL can find the file locked just after a crash.
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS host (id TEXT PRIMARY KEY);
      -- AUTOINCREMENT, or SQLite reuses the numbers of deleted events.
      CREATE TABLE IF NOT EXISTS events (number INTEGER PRIMARY KEY AUTOINCREMENT, turnId TEXT, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_turn ON events (turnId);
      -- A turn stays until the server has confirmed the event that finished it.
      CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, finishedBy INTEGER);
      CREATE TABLE IF NOT EXISTS replies (requestId TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    this.db.query("INSERT INTO host SELECT ? WHERE NOT EXISTS (SELECT 1 FROM host)").run(randomBytes(4).toString("hex"));
    this.hostId = (this.db.query("SELECT id FROM host").get() as { id: string }).id;
  }

  openTurns(): OpenTurn[] {
    return this.db.query("SELECT id AS turnId, sessionId FROM turns ORDER BY rowid").all() as OpenTurn[];
  }

  /** The turn and its reply together, so a request that's sent again never starts it twice. */
  addTurn(turnId: string, sessionId: string): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO turns (id, sessionId) VALUES (?, ?)").run(turnId, sessionId);
      this.saveReply(turnId, undefined);
    })();
  }

  /** For a turn that couldn't start, so the same request may try again. */
  removeTurn(turnId: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM turns WHERE id = ?").run(turnId);
      this.db.query("DELETE FROM replies WHERE requestId = ?").run(turnId);
    })();
  }

  /** The last host's agents died with it. The server decides what happens to their turns. */
  interruptRunningTurns(): void {
    const running = this.db.query("SELECT id AS turnId, sessionId FROM turns WHERE finishedBy IS NULL").all() as OpenTurn[];
    for (const turn of running) this.addEvent({ kind: "turnFinished", ...turn, at: Date.now(), result: { status: "interrupted" } });
  }

  addEvent(event: AgentHostEvent): void {
    this.db.transaction(() => {
      const { lastInsertRowid } = this.db.query("INSERT INTO events (turnId, body) VALUES (?, ?)").run("turnId" in event ? event.turnId : null, JSON.stringify(event));
      if (event.kind === "turnFinished") this.db.query("UPDATE turns SET finishedBy = ? WHERE id = ?").run(lastInsertRowid, event.turnId);
    })();
  }

  eventsAfter(number: number): NumberedHostEvent[] {
    const rows = this.db.query("SELECT number, body FROM events WHERE number > ? ORDER BY number LIMIT 100").all(number) as Array<{ number: number; body: string }>;
    return rows.map((row) => ({ ...(JSON.parse(row.body) as AgentHostEvent), number: row.number, hostId: this.hostId }));
  }

  /** The end of a turn stands for all of its events. Another host's numbers mean nothing here. */
  confirm({ hostId, numbers }: Pick<ConfirmEventsRequest, "hostId" | "numbers">): void {
    if (hostId !== this.hostId) return;
    this.db.transaction(() => {
      for (const number of numbers) {
        this.db.query("DELETE FROM events WHERE number = ? OR turnId = (SELECT id FROM turns WHERE finishedBy = ?)").run(number, number);
        this.db.query("DELETE FROM turns WHERE finishedBy = ?").run(number);
      }
    })();
  }

  reply(requestId: string): { result?: unknown } | null {
    const row = this.db.query("SELECT body FROM replies WHERE requestId = ?").get(requestId) as { body: string } | null;
    return row && JSON.parse(row.body);
  }

  saveReply(requestId: string, result: unknown): void {
    this.db.query("INSERT INTO replies VALUES (?, ?, ?)").run(requestId, JSON.stringify({ result }), Date.now());
  }

  prune(): void {
    this.db.query("DELETE FROM replies WHERE at < ? AND requestId NOT IN (SELECT id FROM turns)").run(Date.now() - REPLIES_KEPT_MS);
  }

  close(): void {
    this.db.close();
  }
}
