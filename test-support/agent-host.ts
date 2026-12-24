import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentHostFolder, agentHostIsRunning, FIRST_AGENT_HOST } from "../lib/agent-host.ts";
import { processLockPath } from "../lib/process-lock.ts";

/** A real agent host for a test's server. It outlives the server, so stop it. */
export async function startAgentHost(input: { installRoot: string; acpxStateDir: string; id?: string; preload?: string }) {
  const folder = agentHostFolder(input.installRoot, input.id ?? FIRST_AGENT_HOST);
  const child = Bun.spawn([process.execPath, "--no-env-file", ...(input.preload ? ["--preload", input.preload] : []), path.resolve(import.meta.dir, "../apps/host/main.ts"),
    "--folder", folder, "--acpx-state", input.acpxStateDir, "--install-root", input.installRoot], {
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8" },
  });
  while (child.exitCode === null && !(await agentHostIsRunning(folder))) await Bun.sleep(20);
  if (child.exitCode !== null) throw new Error(`The agent host exited ${child.exitCode}`);
  return {
    folder,
    pid: child.pid,
    exited: child.exited,
    async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
      child.kill(signal);
      await child.exited;
    },
  };
}

/** Stands in for launchd. Its process is in the host's lock. */
export async function uninstallTestHost(folder: string): Promise<void> {
  const lock = processLockPath("host", [folder]);
  if (!existsSync(lock)) return;
  const pid = Number(readFileSync(lock, "utf8"));
  try {
    process.kill(pid, "SIGTERM");
    while (process.kill(pid, 0)) await Bun.sleep(20);
  } catch { /* It's gone. */ }
}
