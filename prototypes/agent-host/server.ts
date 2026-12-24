/**
 * Throwaway prototype (RA-40). Sends queued requests to the host, and saves each event with its number.
 * Usage: bun server.ts --dir <server folder> --host-dir <host folder> [--start-host]
 * CRASH=<before-save|after-save|before-send|after-send|after-reply>:<n> kills this process with SIGKILL at that point.
 */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { messageReader, PROTOCOL_VERSION, type HostEvent, type ToHost, type ToServer } from "./protocol.ts";

const { values } = parseArgs({ options: { dir: { type: "string" }, "host-dir": { type: "string" }, "start-host": { type: "boolean" } } });
const dir = path.resolve(values.dir!), hostDir = path.resolve(values["host-dir"]!);

const [crashPoint, crashAt] = (process.env.CRASH ?? ":0").split(":");
let passed = 0;
function crashHere(point: string): void {
  if (point === crashPoint && ++passed === Number(crashAt)) process.kill(process.pid, "SIGKILL");
}

const db = new Database(path.join(dir, "server.sqlite"), { create: true });
db.exec(`
  -- busy_timeout comes first: after a kill -9, switching to WAL can find the file locked.
  PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
  -- number has no unique constraint on purpose: a repeated save must show up in the test.
  CREATE TABLE IF NOT EXISTS received (id INTEGER PRIMARY KEY, number INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cursor (hostId TEXT PRIMARY KEY, number INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, message TEXT NOT NULL, sends INTEGER NOT NULL DEFAULT 0, reply TEXT);
  CREATE TABLE IF NOT EXISTS skipped (number INTEGER NOT NULL);
`);
writeFileSync(path.join(dir, "server.pid"), String(process.pid));
appendFileSync(path.join(dir, "starts.log"), `${Date.now()} ${process.pid}\n`);

function startHost(): void {
  mkdirSync(hostDir, { recursive: true });
  const log = openSync(path.join(hostDir, "host.log"), "a");
  spawn(process.execPath, [path.join(import.meta.dir, "host.ts"), "--dir", hostDir], { detached: true, stdio: ["ignore", log, log] }).unref();
}

process.chdir(hostDir); // The socket path would be longer than macOS allows.
let hostStarted = false;

function connect(): void {
  const socket = net.connect("host.sock");
  const send = (message: ToHost) => socket.write(JSON.stringify(message) + "\n");
  const sent = new Set<number>();
  let hostId = "", cursor = 0, timer: Timer | undefined, confirmTimer: Timer | undefined;

  const sendOutbox = () => {
    // One at a time and in order: startTurn needs the session that ensureSession makes.
    const next = db.query("SELECT id, message FROM outbox WHERE reply IS NULL ORDER BY id LIMIT 1").get() as { id: number; message: string } | null;
    if (!next || sent.has(next.id)) return;
    sent.add(next.id);
    db.query("UPDATE outbox SET sends = sends + 1 WHERE id = ?").run(next.id);
    const message = JSON.parse(next.message) as ToHost;
    if (message.type === "startTurn") crashHere("before-send");
    send(message);
    if (message.type === "startTurn") crashHere("after-send");
  };

  const save = (event: HostEvent) => {
    if (event.number <= cursor) { db.query("INSERT INTO skipped VALUES (?)").run(event.number); return; }
    crashHere("before-save");
    const { type: _type, number, ...body } = event;
    db.transaction(() => {
      db.query("INSERT INTO received (number, body) VALUES (?, ?)").run(number, JSON.stringify(body));
      db.query("INSERT INTO cursor VALUES (?, ?) ON CONFLICT (hostId) DO UPDATE SET number = excluded.number").run(hostId, number);
    }).immediate();
    cursor = number;
    crashHere("after-save");
    confirmTimer ??= setTimeout(() => { confirmTimer = undefined; send({ type: "confirm", number: cursor }); }, 100);
  };

  socket.on("connect", () => send({ type: "hello", protocols: [PROTOCOL_VERSION] }));
  socket.on("data", messageReader<ToServer>((message) => {
    if (message.type === "hello") {
      hostId = message.hostId;
      cursor = (db.query("SELECT number FROM cursor WHERE hostId = ?").get(hostId) as { number: number } | null)?.number ?? 0;
      send({ type: "eventsAfter", number: cursor });
      timer = setInterval(sendOutbox, 20);
    } else if (message.type === "event") save(message);
    else if (message.type === "reply") {
      const row = db.query("SELECT id, message FROM outbox WHERE reply IS NULL ORDER BY id LIMIT 1").get() as { id: number; message: string } | null;
      if (!row) return;
      const request = JSON.parse(row.message) as { type: string; requestId: string };
      if (request.requestId !== message.requestId) return;
      if (request.type === "startTurn") crashHere("after-reply");
      db.query("UPDATE outbox SET reply = ? WHERE id = ?").run(JSON.stringify(message), row.id);
    } else console.error("host error", message);
  }));
  socket.on("error", () => undefined);
  socket.on("close", () => {
    clearInterval(timer);
    clearTimeout(confirmTimer);
    if (values["start-host"] && !hostStarted) { hostStarted = true; startHost(); }
    setTimeout(connect, 100);
  });
}
connect();
