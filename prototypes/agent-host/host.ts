/**
 * Throwaway prototype (RA-40). Owns the agents; knows nothing about the server's database.
 * Usage: bun host.ts --dir <state folder>. The caller starts it detached.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { parseArgs } from "node:util";
import {
  createAcpRuntime, createAgentRegistry, createRuntimeStore,
  type AcpElicitationResponse, type AcpPermissionDecision, type AcpRuntimeHandle, type AcpRuntimeTurn,
} from "acpx/runtime";
import { messageReader, PROTOCOL_VERSION, type HostEvent, type ToHost, type ToServer } from "./protocol.ts";

const { values } = parseArgs({ options: { dir: { type: "string" } } });
if (!values.dir) throw new Error("--dir is required");
// macOS limits a socket path to 104 bytes, so bind it relative to the state folder.
process.chdir(values.dir);
const SOCKET = "host.sock";

if (existsSync(SOCKET)) {
  const alive = await new Promise<boolean>((resolve) => {
    const probe = net.connect(SOCKET, () => { probe.destroy(); resolve(true); });
    probe.on("error", () => resolve(false));
  });
  if (alive) { console.error("another host owns this folder"); process.exit(3); }
  rmSync(SOCKET);
}

const db = new Database("host.sqlite", { create: true });
db.exec(`
  -- busy_timeout comes first: after a kill -9, switching to WAL can find the file locked.
  PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT NOT NULL);
  -- AUTOINCREMENT matters: without it SQLite reuses numbers once confirmed events are deleted.
  CREATE TABLE IF NOT EXISTS events (number INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
  -- Test only: what confirm deletes stays here so the test can compare.
  CREATE TABLE IF NOT EXISTS audit (number INTEGER PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, status TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, turnId TEXT NOT NULL, status TEXT NOT NULL, answer TEXT);
  CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reply TEXT NOT NULL);
  INSERT OR IGNORE INTO meta VALUES ('hostId', '${randomUUID()}'), ('confirmed', '0');
`);
const meta = (key: string) => (db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string }).value;
const hostId = meta("hostId");
const lastNumber = () => (db.query("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | null)?.seq ?? 0;

// ---- events -------------------------------------------------------------------------------

const insertEvent = db.query("INSERT INTO events (body) VALUES (?)");
const insertAudit = db.query("INSERT INTO audit VALUES (?, ?)");

/** Saves an event, together with the state it describes, before anyone can see it. */
function record(sessionId: string, turnId: string, event: HostEvent["event"], alongside?: () => void): void {
  db.transaction(() => {
    alongside?.();
    const body = JSON.stringify({ sessionId, turnId, at: Date.now(), event });
    const { lastInsertRowid } = insertEvent.run(body);
    insertAudit.run(lastInsertRowid, body);
  }).immediate();
  for (const connection of connections) connection.pump();
}

// ---- agents: same acpx calls as transports/acpx/session-runtime.ts ----------------------------

type Session = { runtime: ReturnType<typeof createAcpRuntime>; handle: AcpRuntimeHandle; turn?: AcpRuntimeTurn; turnId?: string };
const store = createRuntimeStore({ stateDir: `${process.cwd()}/acpx` });
const sessions = new Map<string, Session>();
const starting = new Map<string, Promise<unknown>>();
const waiting = new Map<string, (answer: unknown) => void>();
const fakeAgent = `${process.execPath} ${import.meta.dir}/fake-agent.ts`;

/** Waits as long as it takes; only an answer or the end of the turn closes a question. */
function ask(sessionId: string, questionKind: "permission" | "elicitation", question: unknown, signal: AbortSignal): Promise<unknown> {
  const turnId = sessions.get(sessionId)?.turnId;
  if (!turnId) return Promise.resolve(undefined);
  const questionId = randomUUID();
  return new Promise((resolve) => {
    const close = (answer: unknown) => {
      if (!waiting.delete(questionId)) return;
      signal.removeEventListener("abort", aborted);
      record(sessionId, turnId, { kind: "questionClosed", questionId, answer }, () =>
        db.query("UPDATE questions SET status = 'closed', answer = ? WHERE id = ?").run(JSON.stringify(answer), questionId));
      resolve(answer);
    };
    const aborted = () => close({ outcome: "cancel", action: "cancel" });
    waiting.set(questionId, close);
    record(sessionId, turnId, { kind: "question", questionId, questionKind, question }, () =>
      db.query("INSERT INTO questions VALUES (?, ?, 'open', NULL)").run(questionId, turnId));
    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted);
  });
}

async function ensureSession(input: { sessionId: string; agent: string; cwd: string; mode?: string; model?: string }) {
  const existing = sessions.get(input.sessionId);
  // One runtime per session, or two agents would write to the same conversation.
  const runtime = existing?.runtime ?? createAcpRuntime({
    cwd: process.cwd(),
    sessionStore: store,
    agentRegistry: createAgentRegistry({ overrides: { fake: fakeAgent } }),
    permissionMode: "approve-all",
    nonInteractivePermissions: "deny",
    elicitationModes: ["form", "url"],
    mcpServers: [],
    onPermissionRequest: async (request, { signal }) =>
      (await ask(input.sessionId, "permission", request.raw, signal)) as AcpPermissionDecision | undefined,
  });
  const handle = existing?.handle ?? await runtime.ensureSession({
    sessionKey: input.sessionId, agent: input.agent, mode: "persistent", cwd: input.cwd,
    sessionOptions: { ...(input.model ? { model: input.model } : {}), env: { RA40_SESSION: input.sessionId } },
  });
  if (input.mode) await runtime.setMode({ handle, mode: input.mode });
  if (!existing) sessions.set(input.sessionId, { runtime, handle });
  db.query("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?)").run(input.sessionId, input.agent, input.cwd);
  const status = await runtime.getStatus({ handle });
  return { agentSessionId: handle.agentSessionId ?? handle.backendSessionId, details: status.details };
}

async function runTurn(sessionId: string, turnId: string, prompt: string): Promise<void> {
  const session = sessions.get(sessionId)!;
  let result: Extract<HostEvent["event"], { kind: "turnFinished" }>["result"];
  try {
    const turn = session.runtime.startTurn({
      handle: session.handle, text: prompt, mode: "prompt", requestId: turnId,
      onElicitation: async (request, { signal }) =>
        (await ask(sessionId, "elicitation", request, signal)) as AcpElicitationResponse,
    });
    session.turn = turn;
    await turn.promptStarted;
    record(sessionId, turnId, { kind: "turnStarted" });
    for await (const update of turn.events) record(sessionId, turnId, { kind: "update", update });
    const ended = await turn.result;
    result = ended.status === "failed" ? { status: "failed", error: ended.error.message } : ended;
  } catch (error) {
    result = { status: "failed", error: describe(error) };
  }
  session.turn = session.turnId = undefined;
  record(sessionId, turnId, { kind: "turnFinished", result }, () =>
    db.query("UPDATE turns SET status = ? WHERE id = ?").run(result.status, turnId));
}

// A turn the previous host process left running can't be continued here (RA-41).
for (const turn of db.query("SELECT id, sessionId FROM turns WHERE status = 'running'").all() as { id: string; sessionId: string }[]) {
  db.transaction(() => {
    db.query("UPDATE turns SET status = 'interrupted' WHERE id = ?").run(turn.id);
    db.query("UPDATE questions SET status = 'closed' WHERE turnId = ?").run(turn.id);
    const body = JSON.stringify({ sessionId: turn.sessionId, turnId: turn.id, at: Date.now(), event: { kind: "turnFinished", result: { status: "interrupted" } } });
    insertAudit.run(insertEvent.run(body).lastInsertRowid, body);
  })();
}

// ---- requests -----------------------------------------------------------------------------

/** The provider's own words are in data.details; the message is often only "Internal error". */
const describe = (error: unknown) => {
  const details = (error as { data?: { details?: unknown } } | null)?.data?.details;
  return (error instanceof Error ? error.message : String(error)) + (details ? `: ${String(details)}` : "");
};
class Refused extends Error { constructor(readonly code: string, message: string) { super(message); } }
type Request = Extract<ToHost, { requestId: string }>;

/** Runs a request once. Refusals aren't saved, so a request refused as busy can be sent again. */
async function handle(request: Request): Promise<ToServer> {
  const { requestId } = request;
  const fingerprint = Bun.hash(JSON.stringify(request)).toString();
  await starting.get(requestId);
  const saved = db.query("SELECT fingerprint, reply FROM requests WHERE id = ?").get(requestId) as { fingerprint: string; reply: string } | null;
  if (saved) {
    if (saved.fingerprint !== fingerprint) return { type: "reply", requestId, repeated: true, error: { code: "requestConflict", message: "this requestId was used for a different request" } };
    return { type: "reply", requestId, repeated: true, result: JSON.parse(saved.reply) };
  }
  const save = (result: unknown) => db.query("INSERT INTO requests VALUES (?, ?, ?)").run(requestId, fingerprint, JSON.stringify(result));
  try {
    let result: unknown = {};
    if (request.type === "ensureSession") {
      const work = ensureSession(request).then((value) => { save(value); return value; });
      starting.set(requestId, work.catch(() => undefined));
      try { result = await work; } finally { starting.delete(requestId); }
    } else if (request.type === "startTurn") {
      const session = sessions.get(request.sessionId);
      if (!session) throw new Refused("sessionUnknown", "call ensureSession first");
      if (session.turnId) throw new Refused("sessionBusy", "a turn is already running");
      result = { turnId: requestId };
      // Committed before the agent sees the prompt: a crash here loses the turn, never runs it twice.
      db.transaction(() => { save(result); db.query("INSERT INTO turns VALUES (?, ?, 'running')").run(requestId, request.sessionId); })();
      session.turnId = requestId;
      void runTurn(request.sessionId, requestId, request.prompt);
    } else if (request.type === "answer") {
      const close = waiting.get(request.questionId);
      if (!close) throw new Refused("questionClosed", "this question isn't waiting for an answer");
      save(result);
      close(request.answer);
    } else {
      await sessions.get(request.sessionId)?.turn?.cancel({ reason: "cancelled by the server" });
      save(result);
    }
    return { type: "reply", requestId, repeated: false, result };
  } catch (error) {
    return { type: "reply", requestId, repeated: false, error: { code: error instanceof Refused ? error.code : "failed", message: describe(error) } };
  }
}

// ---- socket -------------------------------------------------------------------------------

const nextEvents = db.query("SELECT number, body FROM events WHERE number > ? ORDER BY number LIMIT 100");
const connections = new Set<Connection>();

class Connection {
  private cursor: number | null = null;
  private blocked = false;
  constructor(private readonly socket: net.Socket) {
    connections.add(this);
    socket.on("data", messageReader<ToHost>((message) => void this.receive(message)));
    socket.on("drain", () => { this.blocked = false; this.pump(); });
    socket.on("error", () => undefined);
    socket.on("close", () => connections.delete(this));
  }
  private send(message: ToServer): void {
    if (this.socket.writable && !this.socket.write(JSON.stringify(message) + "\n")) this.blocked = true;
  }
  /** Reads from SQLite only as fast as the socket drains, so a stuck reader costs no memory. */
  pump(): void {
    while (this.cursor !== null && !this.blocked && this.socket.writable) {
      const rows = nextEvents.all(this.cursor) as { number: number; body: string }[];
      if (!rows.length) return;
      for (const row of rows) {
        this.send({ type: "event", number: row.number, ...JSON.parse(row.body) });
        this.cursor = row.number;
        if (this.blocked) return;
      }
    }
  }
  private async receive(message: ToHost): Promise<void> {
    if (message.type === "hello") {
      if (!message.protocols.includes(PROTOCOL_VERSION)) {
        this.send({ type: "error", code: "protocol", message: `host speaks ${PROTOCOL_VERSION}` });
        this.socket.end();
        return;
      }
      this.send({
        type: "hello", protocol: PROTOCOL_VERSION, hostId, lastNumber: lastNumber(), confirmedNumber: Number(meta("confirmed")),
        runningTurns: db.query("SELECT id AS turnId, sessionId FROM turns WHERE status = 'running'").all() as { turnId: string; sessionId: string }[],
        openQuestions: [...waiting.keys()],
      });
    } else if (message.type === "eventsAfter") {
      const confirmed = Number(meta("confirmed"));
      if (message.number < confirmed) this.send({ type: "error", code: "eventsGone", message: `events up to ${confirmed} were confirmed and deleted` });
      else if (message.number > lastNumber()) this.send({ type: "error", code: "numberAhead", message: `the last event is ${lastNumber()}` });
      else { this.cursor = message.number; this.pump(); }
    } else if (message.type === "confirm") {
      db.transaction(() => {
        const upTo = Math.min(message.number, lastNumber());
        db.query("DELETE FROM events WHERE number <= ?").run(upTo);
        db.query("UPDATE meta SET value = ? WHERE key = 'confirmed' AND CAST(value AS INTEGER) < ?").run(String(upTo), upTo);
      })();
    } else this.send(await handle(message));
  }
}

process.umask(0o077);
const listener = net.createServer((socket) => void new Connection(socket));
listener.listen(SOCKET, () => writeFileSync("host.pid", String(process.pid)));

process.on("SIGTERM", async () => {
  listener.close();
  await Promise.allSettled([...sessions.values()].map(({ runtime, handle }) => runtime.close({ handle, reason: "host stopping", discardPersistentState: false })));
  process.exit(0);
});
