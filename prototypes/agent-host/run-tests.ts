/**
 * Runs the RA-40 tests. Usage: RA40_STATE=<empty folder> bun run-tests.ts <test> [codex|claude]
 * Tests: fake-30s, fake-kills, fake-no-reader, fake-questions, launchd, real
 * real uses one session, and takes about six minutes
 * Only signals processes this script started, by the PID it recorded.
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { type HostEvent, type ToServer } from "./protocol.ts";

const STATE = path.resolve(process.env.RA40_STATE ?? "");
if (!process.env.RA40_STATE) throw new Error("Set RA40_STATE to a throwaway folder");
mkdirSync(STATE, { recursive: true });
const REPO = path.join(STATE, "repo");
if (!existsSync(REPO)) {
  spawnSync("git", ["init", "-q", REPO]);
  writeFileSync(path.join(REPO, "count.sh"), 'for i in $(seq 1 "$1"); do echo "tick $i"; sleep 1; done\n');
}
// Like launchd: nothing from the shell that runs the tests, API keys above all.
const ENV = Object.fromEntries(["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"].flatMap((key) => process.env[key] ? [[key, process.env[key]!]] : []));
const LABEL = "dev.artifact-proxy.ra40-test";
const sleep = (ms: number) => Bun.sleep(ms);
const between = (low: number, high: number) => Math.floor(low + Math.random() * (high - low + 1));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const print = (test: string, data: object) => { const line = JSON.stringify({ test, ...data }); console.log(line); appendFileSync(path.join(STATE, "results.jsonl"), line + "\n"); };
const recordPid = (pid: number, what: string) => appendFileSync(path.join(STATE, "pids.log"), `${pid} ${what}\n`);

async function until<T>(what: string, check: () => T | null | undefined | false, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

function descendants(root: number): number[] {
  const rows = spawnSync("ps", ["-axo", "pid=,ppid="]).stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const found: number[] = [];
  for (let level = [root]; level.length;) { level = rows.filter(([, parent]) => level.includes(parent!)).map(([pid]) => pid!); found.push(...level); }
  return found;
}
const rssMb = (pid: number) => Math.round(Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)]).stdout.toString()) / 1024);

class Lab {
  readonly dir: string; readonly hostDir: string; readonly serverDir: string;
  host!: ChildProcess; server?: ChildProcess;
  private ids = 0;
  constructor(readonly name: string) {
    this.dir = path.join(STATE, `${name}-${Date.now()}`); this.hostDir = path.join(this.dir, "host"); this.serverDir = path.join(this.dir, "server");
    mkdirSync(this.hostDir, { recursive: true }); mkdirSync(this.serverDir);
  }
  private run(file: string, args: string[], log: string, env: Record<string, string> = {}): ChildProcess {
    const out = openSync(path.join(this.dir, log), "a");
    const child = spawn(process.execPath, [path.join(import.meta.dir, file), ...args], { detached: true, stdio: ["ignore", out, out], env: { ...ENV, ...env } });
    recordPid(child.pid!, `${this.name} ${file}`);
    return child;
  }
  async startHost() { this.host = this.run("host.ts", ["--dir", this.hostDir], "host.log"); await until("host", () => existsSync(path.join(this.hostDir, "host.pid")) && readFileSync(path.join(this.hostDir, "host.pid"), "utf8") === String(this.host.pid)); }
  async startServer(crash = "") { this.server = this.run("server.ts", ["--dir", this.serverDir, "--host-dir", this.hostDir], "server.log", crash ? { CRASH: crash } : {}); await until("server database", () => { try { this.serverDb((db) => db.query("SELECT 1 FROM skipped").all()); return true; } catch { return false; } }); }
  async killServer() { process.kill(this.server!.pid!, "SIGKILL"); await this.serverGone(); }
  async serverGone() { await until("server to die", () => this.server!.exitCode !== null || this.server!.signalCode !== null); }
  private open<T>(file: string, use: (db: Database) => T): T { const db = new Database(file); db.exec("PRAGMA busy_timeout = 5000"); try { return use(db); } finally { db.close(); } }
  serverDb<T>(use: (db: Database) => T): T { return this.open(path.join(this.serverDir, "server.sqlite"), use); }
  hostDb<T>(use: (db: Database) => T): T { return this.open(path.join(this.hostDir, "host.sqlite"), use); }
  queue(message: Record<string, unknown>): string {
    const requestId = `${this.name}-r${++this.ids}`;
    this.serverDb((db) => db.query("INSERT INTO outbox (message) VALUES (?)").run(JSON.stringify({ requestId, ...message })));
    return requestId;
  }
  reply(requestId: string) {
    const row = this.serverDb((db) => db.query("SELECT reply, sends FROM outbox WHERE json_extract(message, '$.requestId') = ?").get(requestId)) as { reply: string | null; sends: number };
    return row.reply ? { ...(JSON.parse(row.reply) as Extract<ToServer, { type: "reply" }>), sends: row.sends } : null;
  }
  async ok(requestId: string, timeoutMs = 60_000) {
    const reply = await until(`reply to ${requestId}`, () => this.reply(requestId), timeoutMs);
    if (reply.error) throw new Error(`${requestId}: ${JSON.stringify(reply.error)}`);
    return reply;
  }
  hostTurn(turnId: string) { return (this.hostDb((db) => db.query("SELECT status FROM turns WHERE id = ?").get(turnId)) as { status: string } | null)?.status; }
  received(turnId?: string) {
    const rows = this.serverDb((db) => db.query("SELECT number, body FROM received ORDER BY id").all()) as { number: number; body: string }[];
    return rows.map(({ number, body }) => ({ number, ...(JSON.parse(body) as Omit<HostEvent, "type" | "number">) })).filter((row) => !turnId || row.turnId === turnId);
  }
  finished(turnId: string) { return this.received(turnId).find((row) => row.event.kind === "turnFinished")?.event as Extract<HostEvent["event"], { kind: "turnFinished" }> | undefined; }
  /** Compares every event the server saved, in the order it saved them, with everything the host wrote. */
  async compare() {
    const audit = () => this.hostDb((db) => db.query("SELECT number, body FROM audit ORDER BY number").all()) as { number: number; body: string }[];
    await until("the server to catch up", () => { const wrote = audit().at(-1)?.number ?? 0; return (this.received().at(-1)?.number ?? 0) >= wrote; });
    const wrote = audit();
    const saved = this.serverDb((db) => db.query("SELECT number, body FROM received ORDER BY id").all()) as { number: number; body: string }[];
    const numbers = new Set(saved.map((row) => row.number)), bodies = new Map(wrote.map((row) => [row.number, JSON.stringify(JSON.parse(row.body))]));
    return {
      hostEvents: wrote.length, serverEvents: saved.length,
      missing: wrote.filter((row) => !numbers.has(row.number)).length,
      repeated: saved.length - numbers.size,
      different: saved.filter((row) => bodies.get(row.number) !== row.body).length,
      outOfOrder: saved.filter((row, i) => i > 0 && row.number <= saved[i - 1]!.number).length,
    };
  }
  async stop() {
    if (this.server && this.server.exitCode === null && this.server.signalCode === null) await this.killServer();
    const family = descendants(this.host.pid!);
    for (const pid of family) recordPid(pid, `${this.name} agent process`);
    if (alive(this.host.pid!)) process.kill(this.host.pid!, "SIGTERM");
    await until("host and agents to stop", () => ![this.host.pid!, ...family].some(alive), 15_000).catch(() => {
      const left = [this.host.pid!, ...family].filter(alive);
      print("cleanup", { lab: this.name, killed: left });
      for (const pid of left) process.kill(pid, "SIGKILL");
    });
  }
}

const lines = (file: string, text: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() === text).length : 0;

async function fakeLab(name: string): Promise<Lab> {
  const lab = new Lab(name);
  await lab.startHost(); await lab.startServer();
  await lab.ok(lab.queue({ type: "ensureSession", sessionId: "s", agent: "fake", cwd: REPO }));
  return lab;
}
const fakeTurn = (lab: Lab, script: object) => lab.queue({ type: "startTurn", sessionId: "s", prompt: JSON.stringify(script) });
/** The agent numbers its chunks, so this checks the whole path and not only the two files. */
function chunksComplete(lab: Lab, turnId: string, count: number): boolean {
  const text = lab.received(turnId).flatMap(({ event }) => event.kind === "update" ? [(event.update as { text?: string }).text ?? ""] : []).join("").trim();
  return text.split(/\s+/).join(" ") === Array.from({ length: count }, (_, i) => String(i)).join(" ");
}

/** Kill the server mid-turn, wait, start it again, and check the turn. */
async function killMidTurn(lab: Lab, turnId: string, killAfterMs: number, awayMs: number, timeoutMs = 120_000) {
  await until("the turn to start", () => lab.received(turnId).length > 0);
  await sleep(killAfterMs);
  const before = lab.received(turnId).length, killedAt = Date.now(), midTurn = lab.hostTurn(turnId) === "running";
  await lab.killServer();
  await sleep(awayMs);
  const backAt = Date.now(), stillRunning = lab.hostTurn(turnId) === "running";
  await lab.startServer();
  const end = await until("the turn to finish", () => lab.finished(turnId), timeoutMs);
  return { midTurn, stillRunning, before, whileAway: lab.received(turnId).filter((row) => row.at > killedAt && row.at < backAt).length, result: end.result.status };
}

async function crash(lab: Lab, point: string, message: Record<string, unknown>, timeoutMs = 60_000) {
  await lab.killServer();
  const turnId = lab.queue(message);
  await lab.startServer(point);
  await lab.serverGone();
  await lab.startServer();
  const reply = await lab.ok(turnId);
  await until("the turn to finish", () => lab.finished(turnId), timeoutMs);
  return { turnId, sends: reply.sends, repeated: reply.repeated };
}

const tests: Record<string, (agent: string) => Promise<void>> = {
  async "fake-30s"() {
    await Promise.all(Array.from({ length: 5 }, async (_, i) => {
      const lab = await fakeLab(`fake30-${i}`);
      const turn = fakeTurn(lab, { events: 1500, delayMs: 28 });
      const kill = await killMidTurn(lab, turn, between(2000, 6000), 30_000);
      print("fake-30s", { ...kill, ...await lab.compare(), chunksComplete: chunksComplete(lab, turn, 1500) });
      await lab.stop();
    }));
  },

  async "fake-kills"() {
    const rounds = 20;
    await Promise.all([
      (async () => {
        const lab = await fakeLab("midturn");
        const kills = [];
        for (let i = 0; i < rounds; i++) {
          const turn = fakeTurn(lab, { events: 300, delayMs: 4 });
          const kill = await killMidTurn(lab, turn, between(0, 900), 200);
          kills.push({ ...kill, complete: chunksComplete(lab, turn, 300) });
        }
        print("fake-kills mid-turn", { rounds, midTurn: kills.filter((k) => k.midTurn).length, completed: kills.filter((k) => k.result === "completed" && k.complete).length, ...await lab.compare() });
        await lab.stop();
      })(),
      ...["before-save", "after-save"].map(async (point) => {
        const lab = await fakeLab(point);
        let complete = 0, resent = 0;
        for (let i = 0; i < rounds; i++) {
          const { turnId } = await crash(lab, `${point}:${between(1, 40)}`, { type: "startTurn", sessionId: "s", prompt: JSON.stringify({ events: 50, delayMs: 2 }) });
          if (chunksComplete(lab, turnId, 50)) complete++;
        }
        resent = lab.serverDb((db) => (db.query("SELECT count(*) AS n FROM skipped").get() as { n: number }).n);
        print(`fake-kills ${point}`, { rounds, complete, resentAndSkipped: resent, ...await lab.compare() });
        await lab.stop();
      }),
      ...["before-send", "after-send", "after-reply"].map(async (point) => {
        const lab = await fakeLab(point);
        const file = path.join(lab.dir, "ran.txt");
        let once = 0, alreadyAccepted = 0;
        for (let i = 0; i < rounds; i++) {
          const { sends, repeated } = await crash(lab, `${point}:1`, { type: "startTurn", sessionId: "s", prompt: JSON.stringify({ mark: { file, text: `run-${i}` }, events: 5 }) });
          if (lines(file, `run-${i}`) === 1 && sends === 2) once++;
          if (repeated) alreadyAccepted++;
        }
        print(`fake-kills ${point}`, { rounds, promptRanOnce: once, hostAlreadyHadIt: alreadyAccepted, ...await lab.compare() });
        await lab.stop();
      }),
    ]);
  },

  async "fake-no-reader"() {
    const run = async (kind: "reading" | "nobody" | "stuck", script: { events: number; bytes?: number; delayMs?: number }) => {
      const lab = await fakeLab(`reader-${kind}-${script.events}`);
      const done = path.join(lab.dir, "done.txt");
      const rssBefore = rssMb(lab.host.pid!), startedAt = Date.now();
      const turn = fakeTurn(lab, { ...script, done });
      await lab.ok(turn);
      let stuck: net.Socket | undefined;
      if (kind !== "reading") await lab.killServer();
      if (kind === "stuck") {
        // Connected and subscribed, but never reads again. Short path: see host.ts.
        const cwd = process.cwd(); process.chdir(lab.hostDir);
        stuck = net.connect("host.sock"); process.chdir(cwd);
        await new Promise<void>((resolve) => stuck!.on("connect", resolve));
        const from = lab.hostDb((db) => Number((db.query("SELECT value FROM meta WHERE key = 'confirmed'").get() as { value: string }).value));
        stuck.write(JSON.stringify({ type: "hello", protocols: [1] }) + "\n" + JSON.stringify({ type: "eventsAfter", number: from }) + "\n");
        stuck.pause();
      }
      let peak = rssBefore;
      await until("the agent to finish", () => { peak = Math.max(peak, rssMb(lab.host.pid!)); return existsSync(done); }, 180_000);
      const agentMs = Number(readFileSync(done, "utf8")) - startedAt;
      await until("the host to finish the turn", () => lab.hostTurn(turn) !== "running", 180_000);
      const hostMs = Date.now() - startedAt;
      stuck?.destroy();
      if (kind !== "reading") await lab.startServer();
      await until("the server to catch up", () => (lab.serverDb((db) => (db.query("SELECT max(number) AS n FROM received").get() as { n: number }).n) ?? 0) >= lab.hostDb((db) => (db.query("SELECT max(number) AS n FROM audit").get() as { n: number }).n), 120_000);
      print("fake-no-reader", { kind, ...script, agentMs, hostMs, rssBefore, rssPeak: peak, ...await lab.compare() });
      await lab.stop();
    };
    for (const kind of ["reading", "nobody", "stuck"] as const) await run(kind, { events: 20_000, bytes: 1000 });
    await run("nobody", { events: 600, delayMs: 100 });
  },

  async "fake-questions"() {
    await Promise.all((["permission", "elicitation"] as const).map(async (ask) => {
      const lab = await fakeLab(`ask-${ask}`);
      const turn = fakeTurn(lab, { ask });
      print("fake-questions", await answerLate(lab, turn, 75_000, ask === "permission" ? { outcome: "allow_once" } : { action: "accept", content: { colour: "green" } }));
      // A question nobody answers must still end when the turn is cancelled.
      const second = fakeTurn(lab, { ask });
      await until("the question", () => lab.received(second).some((row) => row.event.kind === "question"));
      await lab.ok(lab.queue({ type: "cancel", sessionId: "s" }));
      const end = await until("the cancelled turn", () => lab.finished(second));
      print("fake-questions cancel", { ask, result: end.result.status, ...await lab.compare() });
      await lab.stop();
    }));
  },

  async launchd() {
    const lab = new Lab("launchd");
    const uid = process.getuid!(), service = `gui/${uid}/${LABEL}`, plist = path.join(lab.dir, `${LABEL}.plist`);
    const ctl = (...args: string[]) => { const run = spawnSync("launchctl", args); return { ok: run.status === 0, output: run.stdout.toString() + run.stderr.toString() }; };
    if (ctl("print", service).ok) throw new Error(`${LABEL} is already loaded`);
    const control = path.join(lab.dir, "control.pid");
    // The control child shares the server's process group; the host doesn't.
    const command = `/bin/sleep 600 & echo $! >> '${control}'; exec '${process.execPath}' '${import.meta.dir}/server.ts' --dir '${lab.serverDir}' --host-dir '${lab.hostDir}' --start-host`;
    const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${xml(command)}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(ENV).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(lab.dir)}/server.log</string><key>StandardErrorPath</key><string>${xml(lab.dir)}/server.log</string>
</dict></plist>
`);
    const pidIn = (file: string) => Number(readFileSync(file, "utf8").trim().split("\n").at(-1));
    const serverPid = () => pidIn(path.join(lab.serverDir, "server.pid"));
    const loaded = ctl("bootstrap", `gui/${uid}`, plist);
    if (!loaded.ok) throw new Error(loaded.output);
    let hostPid = 0;
    try {
      await until("the host the service started", () => existsSync(path.join(lab.hostDir, "host.pid")));
      hostPid = pidIn(path.join(lab.hostDir, "host.pid"));
      recordPid(hostPid, "launchd host.ts");
      await lab.ok(lab.queue({ type: "ensureSession", sessionId: "s", agent: "fake", cwd: REPO }));
      const turn = fakeTurn(lab, { events: 2200, delayMs: 28 });
      await until("the turn to start", () => lab.received(turn).length > 0);
      const kicks = [];
      for (let i = 0; i < 5; i++) {
        await sleep(1500);
        const oldServer = serverPid(), oldControl = pidIn(control), at = Date.now();
        const kick = ctl("kickstart", "-k", service);
        await until("a new server", () => serverPid() !== oldServer);
        kicks.push({ ok: kick.ok, restartMs: Date.now() - at, midTurn: lab.hostTurn(turn) === "running", oldServerGone: !alive(oldServer), sameGroupChildGone: !alive(oldControl), hostAlive: alive(hostPid) });
      }
      await until("the turn to finish", () => lab.finished(turn), 90_000);
      print("launchd kickstart -k", { kicks, result: lab.finished(turn)!.result.status, chunksComplete: chunksComplete(lab, turn, 2200), ...await lab.compare() });
    } finally {
      ctl("bootout", service);
      await until("the service to unload", () => !ctl("print", service).ok, 20_000);
      await sleep(1000);
      print("launchd bootout", { serviceGone: !ctl("print", service).ok, serverGone: !alive(serverPid()), hostAlive: hostPid ? alive(hostPid) : null });
      if (hostPid && alive(hostPid)) {
        const family = descendants(hostPid);
        process.kill(hostPid, "SIGTERM");
        await until("the host to stop", () => ![hostPid, ...family].some(alive), 15_000);
      }
    }
  },

  async real(agent) {
    const lab = await realLab(agent);
    try {
      const count = (n: number) => lab.queue({ type: "startTurn", sessionId: "s", prompt: `Run exactly this one shell command in the foreground, wait for it to finish, then reply with only its last line: sh count.sh ${n}` });
      const first = count(40);
      print(`real ${agent} 30s`, { ...await killMidTurn(lab, first, 6000, 30_000), ...await lab.compare(), answer: said(lab, first) });
      for (let i = 0; i < 4; i++) {
        const turn = count(8);
        print(`real ${agent} mid-turn`, { ...await killMidTurn(lab, turn, between(500, 7000), 3000), answer: said(lab, turn), ...await lab.compare() });
      }
      for (const point of ["after-save", "after-send"]) for (let i = 0; i < 5; i++) {
        const mark = `${point}-${i}`, at = point === "after-save" ? between(1, 5) : 1;
        const done = await crash(lab, `${point}:${at}`, { type: "startTurn", sessionId: "s", prompt: `Run exactly this one shell command once, then reply with only OK: echo ${mark} >> ran-${agent}.txt` }, 120_000);
        print(`real ${agent} ${point}`, { at, sends: done.sends, hostAlreadyHadIt: done.repeated, commandRan: lines(path.join(REPO, `ran-${agent}.txt`), mark), result: lab.finished(done.turnId)!.result.status, ...await lab.compare() });
      }

      await lab.ok(lab.queue({ type: "ensureSession", sessionId: "s", agent, cwd: REPO, mode: askMode[agent] }));
      const asking = lab.queue({ type: "startTurn", sessionId: "s", prompt: agent === "codex"
        ? "Run exactly this one shell command, asking for approval to use the network, then reply with only its output: curl -s -o /dev/null -w '%{http_code}' https://example.com"
        : "Run exactly this one shell command, then reply with only OK: touch asked-claude.txt" });
      print(`real ${agent} question`, await answerLate(lab, asking, 90_000, { outcome: "allow_once" }));
      await lab.ok(lab.queue({ type: "ensureSession", sessionId: "s", agent, cwd: REPO, mode: freeMode[agent] }));
      await hostDeath(lab, agent, count(25));
    } finally { await lab.stop(); }
  },
};

/** Not in the issue, but RA-46 needs to know: do agents outlive a host that is killed mid-turn? */
async function hostDeath(lab: Lab, agent: string, turn: string) {
    await until("the turn to start", () => lab.received(turn).length > 0);
    await until("the command to run", () => descendants(lab.host.pid!).some((pid) => spawnSync("ps", ["-o", "command=", "-p", String(pid)]).stdout.toString().includes("count.sh 25")), 60_000);
    const family = descendants(lab.host.pid!);
    for (const pid of family) recordPid(pid, `${lab.name} agent process`);
    process.kill(lab.host.pid!, "SIGKILL");
    const left: Record<string, string[]> = {};
    for (const seconds of [1, 5, 30]) {
      await sleep((seconds - (seconds === 1 ? 0 : seconds === 5 ? 1 : 5)) * 1000);
      left[`after${seconds}s`] = family.filter(alive).map((pid) => spawnSync("ps", ["-o", "command=", "-p", String(pid)]).stdout.toString().trim().slice(0, 90));
    }
    for (const pid of family.filter(alive)) process.kill(pid, "SIGKILL");
    await lab.startHost();
    const end = await until("the turn to be reported", () => lab.finished(turn));
    print(`real ${agent} host death`, { processes: family.length, left, result: end.result.status, ...await lab.compare() });
}

const freeMode: Record<string, string> = { codex: "agent-full-access", claude: "bypassPermissions" };
const askMode: Record<string, string> = { codex: "read-only", claude: "default" };

/** What the agent said in its reply, without its thoughts. */
const said = (lab: Lab, turnId: string) => lab.received(turnId).flatMap(({ event }) => {
  const update = event.kind === "update" ? event.update as { type: string; stream?: string; text?: string } : null;
  return update?.type === "text_delta" && update.stream !== "thought" ? [update.text] : [];
}).join("").slice(-80);

async function realLab(agent: string): Promise<Lab> {
  if (agent !== "codex" && agent !== "claude") throw new Error("say codex or claude");
  const lab = new Lab(`real-${agent}`);
  await lab.startHost(); await lab.startServer();
  const model = agent === "codex" ? process.env.RA40_CODEX_MODEL : "haiku";
  const reply = await lab.ok(lab.queue({ type: "ensureSession", sessionId: "s", agent, cwd: REPO, mode: freeMode[agent], ...(model ? { model } : {}) }), 120_000)
    .catch(async (error) => { await lab.stop(); throw error; });
  writeFileSync(path.join(lab.dir, "session.json"), JSON.stringify(reply.result, null, 2));
  return lab;
}

/** Leaves a question open, restarts the server while it waits, then answers. */
async function answerLate(lab: Lab, turn: string, waitMs: number, answer: object) {
  const asked = await until("the question", () => lab.received(turn).find((row) => row.event.kind === "question"), 90_000);
  const { questionId, questionKind } = asked.event as Extract<HostEvent["event"], { kind: "question" }>;
  await sleep(waitMs / 3); await lab.killServer(); await sleep(waitMs / 3); await lab.startServer(); await sleep(waitMs / 3);
  const stillOpen = lab.hostTurn(turn) === "running" && !lab.received(turn).some((row) => row.event.kind === "questionClosed");
  await lab.ok(lab.queue({ type: "answer", questionId, answer }));
  const end = await until("the turn to finish", () => lab.finished(turn), 90_000);
  const closed = lab.received(turn).find((row) => row.event.kind === "questionClosed")!;
  return { questionKind, waitedMs: closed.at - asked.at, stillOpen, result: end.result.status, updates: said(lab, turn), ...await lab.compare() };
}

const [name = "", agent = ""] = process.argv.slice(2);
if (!tests[name]) throw new Error(`Tests: ${Object.keys(tests).join(", ")}`);
await tests[name]!(agent);
process.exit(0);
