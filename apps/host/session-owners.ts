import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** `<process ID> <start time>`, which tells a process from a later one with the same ID. */
type ProcessKey = string;
interface Owner {
  /** Null once its agent was closed. */
  owner: ProcessKey | null;
  /** What to wait for before another agent starts. */
  processes: string;
}

async function runningProcesses(): Promise<Map<number, { key: ProcessKey; parent: number }>> {
  const ps = Bun.spawn(["ps", "-axo", "pid=,ppid=,stat=,lstart="], { env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stderr: "ignore" });
  const output = await new Response(ps.stdout).text();
  if (await ps.exited !== 0) throw new Error("The running processes can't be listed");
  return new Map(output.trim().split("\n").flatMap((line) => {
    const [pid, parent, state, ...startedAt] = line.trim().split(/\s+/);
    return state!.startsWith("Z") ? [] : [[Number(pid), { key: `${pid} ${startedAt.join(" ")}`, parent: Number(parent) }]];
  }));
}

/** Which host runs each session's agent, for all the hosts that share acpx's sessions. A host takes the session before it
 * starts the agent, and another can only take it once that host closed the agent or died, and the agent's processes are gone.
 *
 * Those are saved while it runs. acpx only knows the first one, often a wrapper that dies before the real agent does, and
 * once it's dead nothing connects the rest to it. A process the agent left running on purpose no longer has it as an
 * ancestor, so it isn't included. */
export class SessionOwners {
  private readonly db?: Database;
  private me?: ProcessKey;

  /** A server that runs its agents itself never shares them, so it only `reads` what hosts left behind. */
  constructor(stateDir: string, private readonly options: { reads?: boolean; oldHostFolder: string }) {
    const file = path.join(stateDir, "owners.sqlite");
    if (options.reads && !existsSync(file)) return;
    mkdirSync(stateDir, { recursive: true });
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      -- agent is what it consisted of before it ran any commands.
      CREATE TABLE IF NOT EXISTS owners (sessionId TEXT PRIMARY KEY, owner TEXT, processes TEXT NOT NULL DEFAULT '[]', agent TEXT);
    `);
  }

  async claim(sessionId: string): Promise<void> {
    if (this.options.reads) return this.assertFree(sessionId);
    const running = await runningProcesses();
    this.me ??= running.get(process.pid)!.key;
    const last = this.read(sessionId);
    if (last?.owner === this.me) return;
    this.assertGone(last, running);
    const { changes } = this.db!.query(`INSERT INTO owners (sessionId, owner) VALUES ($sessionId, $me)
      ON CONFLICT DO UPDATE SET owner = $me, processes = '[]', agent = NULL WHERE owner IS $last`).run({ sessionId, me: this.me, last: last?.owner ?? null });
    if (!changes) throw new Error("Another agent host just took this session");
  }

  /** After its agent was closed. Commands it ran are over by then, or meant to go on. */
  release(sessionId: string): void {
    if (this.me) this.db!.query("UPDATE owners SET owner = NULL, processes = COALESCE(agent, '[]') WHERE sessionId = ? AND owner = ?").run(sessionId, this.me);
  }

  /** `agents` has the first process of each session's agent. */
  async save(agents: Map<string, number>): Promise<void> {
    const running = await runningProcesses();
    for (const [sessionId, first] of agents) {
      if (!running.has(first)) continue; // What it consisted of may still be running.
      const tree = new Set([first]);
      // Sets also visit what's added on the way.
      for (const parent of tree) for (const [pid, process] of running) if (process.parent === parent) tree.add(pid);
      const processes = JSON.stringify([...tree].map((pid) => running.get(pid)!.key));
      this.db!.query("UPDATE owners SET processes = $processes, agent = COALESCE(agent, $processes) WHERE sessionId = $sessionId AND owner = $me AND processes != $processes")
        .run({ sessionId, processes, me: this.me ?? null });
    }
  }

  /** Throws while another host has the session, or anything its agent consisted of is alive. */
  async assertFree(sessionId: string): Promise<void> {
    const last = this.read(sessionId);
    if (last && last.owner !== this.me) this.assertGone(last, await runningProcesses());
  }

  private assertGone(last: Owner | null, running: Awaited<ReturnType<typeof runningProcesses>>): void {
    if (!last) return;
    const isRunning = (key: ProcessKey) => running.get(Number.parseInt(key))?.key === key;
    if (last.owner && isRunning(last.owner)) throw new Error(`Agent host ${Number.parseInt(last.owner)} still runs this session`);
    const left = (JSON.parse(last.processes) as ProcessKey[]).filter(isRunning);
    if (left.length) throw new Error(`Processes of the last agent are still alive: ${left.map((key) => Number.parseInt(key)).join(", ")}`);
  }

  private read(sessionId: string): Owner | null {
    return this.db?.query("SELECT owner, processes FROM owners WHERE sessionId = ?").get(sessionId) as Owner | null | undefined ?? this.readOldHost(sessionId);
  }

  /** The first version of the host saved the processes in its own folder. */
  private readOldHost(sessionId: string): Owner | null {
    const file = path.join(this.options.oldHostFolder, "agents.json");
    if (!existsSync(file)) return null;
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, Array<{ pid: number; startedAt: string }>>;
    return { owner: null, processes: JSON.stringify((saved[sessionId] ?? []).map(({ pid, startedAt }) => `${pid} ${startedAt}`)) };
  }
}
