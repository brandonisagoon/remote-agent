import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { RepositoryConfig } from "../../../../lib/config.ts";

async function run(command: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${command[0]} failed (${code}): ${stderr.trim()}`);
  return stdout.trim();
}

const ProcessId = z.number().int().positive();
const LockOwner = z.strictObject({ version: z.literal(1), pid: ProcessId, attempt: z.string().uuid(), startedAt: z.string() });

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Exclusive preparation lock with an owner record. An abandoned lock is
 * recovered only when its recorded process provably no longer exists; a live,
 * reused or unreadable owner is never stolen. Recovered locks are retained as
 * evidence beside the checkout rather than deleted. */
export function acquirePreparationLock(destination: string, isAlive = processExists): () => void {
  const lock = `${destination}.lock`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const owner = { version: 1 as const, pid: process.pid, attempt: randomUUID(), startedAt: new Date().toISOString() };
    let created = false;
    try {
      mkdirSync(lock, { mode: 0o700 });
      created = true;
      writeFileSync(path.join(lock, "owner.json"), JSON.stringify(owner), { mode: 0o600, flag: "wx" });
      return () => {
        const current = readFileSync(path.join(lock, "owner.json"), "utf8");
        if (LockOwner.parse(JSON.parse(current)).attempt !== owner.attempt) throw new Error(`Tooling preparation lock ${lock} changed owner`);
        rmSync(lock, { recursive: true });
      };
    } catch (error) {
      if (created) { rmSync(lock, { recursive: true, force: true }); throw error; }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const busy = new Error(`Tooling preparation lock exists: ${lock}. Its owner is live or unproven; reconcile the prior attempt before retrying.`);
    const stat = lstatSync(lock);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw busy;
    let raw: string, recorded: z.infer<typeof LockOwner>;
    try { raw = readFileSync(path.join(lock, "owner.json"), "utf8"); recorded = LockOwner.parse(JSON.parse(raw)); }
    catch { throw busy; }
    if (isAlive(recorded.pid)) throw busy;
    // One recoverer owns the abandoned directory until it moves it aside.
    const recovering = path.join(lock, "recovering");
    try { mkdirSync(recovering, { mode: 0o700 }); } catch { throw busy; }
    try {
      if (readFileSync(path.join(lock, "owner.json"), "utf8") !== raw || isAlive(recorded.pid)) throw busy;
      renameSync(lock, `${destination}.lock-abandoned-${recorded.attempt}`);
    } catch (error) { rmSync(recovering, { recursive: true, force: true }); throw error; }
  }
  throw new Error(`Tooling preparation lock ${lock} was acquired by another attempt during recovery`);
}

function samePath(candidate: string, real: string): boolean {
  try { return realpathSync(candidate) === real; } catch { return false; }
}

/** Lock the registered linked worktree against `git worktree prune`. An older
 * checkout that is not a registered worktree is left as-is. */
async function lockWorktree(root: string, destination: string, revision: string) {
  const listing = await run(["git", "worktree", "list", "--porcelain"], root);
  const real = realpathSync(destination);
  const entry = listing.split(/\n\n+/).find(block => {
    const line = block.split("\n").find(value => value.startsWith("worktree "));
    return line !== undefined && samePath(line.slice("worktree ".length), real);
  });
  if (!entry) return;
  if (!entry.split("\n").some(line => line === "locked" || line.startsWith("locked "))) {
    await run(["git", "worktree", "lock", "--reason", `remote-agent tooling release ${revision}`, destination], root);
  }
}

const preparing = new Map<string, Promise<string>>();

/** One immutable source checkout per revision. Dependencies are installed in
 * the tooling checkout, never added to the product. An abandoned lock is
 * recovered only when its owner process provably exited. */
export async function prepareTooling(repository: RepositoryConfig, installRoot: string): Promise<string> {
  if (!repository.tooling) return repository.root;
  const source = repository.tooling;
  const destination = path.join(installRoot, "tooling", repository.id, source.revision);
  const existing = preparing.get(destination);
  if (existing) return existing;
  const operation = (async () => {
    mkdirSync(path.dirname(destination), { recursive: true });
    const release = acquirePreparationLock(destination);
    try {
      if (!existsSync(destination)) {
        await run(["git", "worktree", "add", "--detach", destination, source.revision], source.root);
      }
      const actual = await run(["git", "rev-parse", "HEAD"], destination);
      if (actual !== source.revision) throw new Error("Tooling checkout revision does not match its receipt");
      if (await run(["git", "status", "--porcelain", "--untracked-files=normal"], destination)) throw new Error("Pinned tooling checkout has local changes; preserve and reconcile them before reuse");
      await lockWorktree(source.root, destination, source.revision);
      if (!existsSync(`${destination}.ready`)) {
        await run([process.execPath, "install", "--frozen-lockfile"], destination);
        writeFileSync(`${destination}.ready`, `${source.revision}\n`, { mode: 0o600 });
      } else if (readFileSync(`${destination}.ready`, "utf8").trim() !== source.revision) {
        throw new Error("Tooling installation receipt does not match its revision");
      }
      return destination;
    } finally { release(); }
  })();
  preparing.set(destination, operation);
  try { return await operation; } finally { preparing.delete(destination); }
}
