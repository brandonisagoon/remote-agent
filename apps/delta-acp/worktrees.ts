import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { DeltaCli } from "./delta-cli.ts";

const MOUNT_TIMEOUT_MS = 10 * 60_000;

function envFile(cwd: string): string | undefined {
  const file = path.join(path.dirname(cwd), "env.json");
  return existsSync(file) ? file : undefined;
}

/** Never runs `delta worktree mount` itself: it can silently delete edits, which workspace:mount protects. */
export async function mountEnv(cwd: string, logDirectory: string): Promise<void> {
  if (!envFile(cwd)) return;
  mkdirSync(logDirectory, { recursive: true });
  // A file, not a pipe: the mounts it leaves running would keep a pipe open forever.
  const log = Bun.file(path.join(logDirectory, "workspace-mount.log"));
  await Bun.write(log, "");
  const child = Bun.spawn(["bun", "run", "workspace:mount"], {
    cwd,
    stdin: "ignore",
    stdout: log,
    stderr: log,
    timeout: MOUNT_TIMEOUT_MS,
  });
  if ((await child.exited) !== 0) {
    throw new Error(`\`bun run workspace:mount\` failed in ${cwd}:\n${(await log.text()).trim().slice(-2000)}`);
  }
}

export async function attachWorktrees(delta: DeltaCli, cwd: string, thread: string, ownFiles = false): Promise<void> {
  for (const reference of await references(delta, cwd, ownFiles)) {
    await delta.run(["worktree", "attach", reference, "--thread", thread]);
  }
}

async function references(delta: DeltaCli, cwd: string, ownFiles: boolean): Promise<string[]> {
  const file = ownFiles ? undefined : envFile(cwd);
  if (file) {
    const { repos } = JSON.parse(readFileSync(file, "utf8")) as { repos?: { reference: string }[] };
    if (!repos) throw new Error(`${file} has no repos`);
    return repos.map((repo) => repo.reference);
  }
  const git = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stderr: "ignore" });
  if (!git.success) return [];
  const { reference } = await delta.run<{ reference: string }>([
    "worktree", "create", ...(ownFiles ? [] : ["--reuse-checkout"]), git.stdout.toString().trim(),
  ]);
  return [reference];
}
