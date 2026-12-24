import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** The start time tells a process from a later one with the same ID. */
interface SavedProcess { pid: number; startedAt: string }
type SavedProcesses = Record<string, SavedProcess[]>;
interface RunningProcess extends SavedProcess { parent: number }

async function runningProcesses(): Promise<Map<number, RunningProcess>> {
  const ps = Bun.spawn(["ps", "-axo", "pid=,ppid=,stat=,lstart="], { env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stderr: "ignore" });
  const output = await new Response(ps.stdout).text();
  if (await ps.exited !== 0) throw new Error("The running processes can't be listed");
  return new Map(output.trim().split("\n").flatMap((line) => {
    const [pid, parent, state, ...startedAt] = line.trim().split(/\s+/);
    return state!.startsWith("Z") ? [] : [[Number(pid), { pid: Number(pid), parent: Number(parent), startedAt: startedAt.join(" ") }]];
  }));
}

/** Which processes each agent consists of, saved while it runs. acpx only knows the first one, often a wrapper that dies
 * before the real agent does, and once it's dead nothing connects the rest to it. A process the agent left running
 * on purpose no longer has it as an ancestor, so it isn't included. */
export class AgentProcesses {
  /** The last host's, until they're gone. */
  private readonly earlier: SavedProcesses;
  private readonly own: SavedProcesses = {};

  constructor(private readonly file: string) {
    this.earlier = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  /** `agents` has the first process of each, by acpx record ID. */
  async save(agents: Map<string, number>): Promise<void> {
    const running = await runningProcesses();
    const before = JSON.stringify(this.own);
    for (const [recordId, first] of agents) {
      if (!running.has(first)) continue; // What it consisted of may still be running.
      const tree = new Set([first]);
      // Sets also visit what's added on the way.
      for (const parent of tree) for (const process of running.values()) if (process.parent === parent) tree.add(process.pid);
      this.own[recordId] = [...tree].map((pid) => ({ pid, startedAt: running.get(pid)!.startedAt }));
    }
    if (JSON.stringify(this.own) === before) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...this.earlier, ...this.own }), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Throws while any of what the last host's agent consisted of is alive. */
  async assertEarlierStopped(recordId: string): Promise<void> {
    const saved = this.earlier[recordId];
    if (!saved) return;
    const running = await runningProcesses();
    const left = saved.filter(({ pid, startedAt }) => running.get(pid)?.startedAt === startedAt).map(({ pid }) => pid);
    if (left.length) throw new Error(`Processes of the last agent are still alive: ${left.join(", ")}`);
    delete this.earlier[recordId];
  }
}
