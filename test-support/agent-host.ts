import path from "node:path";
import { agentHostFolder, agentHostIsRunning } from "../lib/agent-host.ts";

/** A real agent host for a test's server. It outlives the server, so stop it. */
export async function startAgentHost(input: { installRoot: string; acpxStateDir: string }) {
  const folder = agentHostFolder(input.installRoot);
  const child = Bun.spawn([process.execPath, "--no-env-file", path.resolve(import.meta.dir, "../apps/host/main.ts"),
    "--folder", folder, "--acpx-state", input.acpxStateDir, "--install-root", input.installRoot], {
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8" },
  });
  while (child.exitCode === null && !(await agentHostIsRunning(folder))) await Bun.sleep(20);
  if (child.exitCode !== null) throw new Error(`The agent host exited ${child.exitCode}`);
  return {
    folder,
    async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
      child.kill(signal);
      await child.exited;
    },
  };
}
