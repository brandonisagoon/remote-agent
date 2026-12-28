/** When a process started, or undefined once it's gone. With its ID, that tells it from a later one with the same ID. */
export async function processStartedAt(pid: number): Promise<string | undefined> {
  // UTC, because the answer is compared with one from before the Mac may have changed time zone.
  const ps = Bun.spawn(["ps", "-o", "stat=,lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdin: "ignore", stderr: "pipe" });
  const [output, problem, code] = await Promise.all([new Response(ps.stdout).text(), new Response(ps.stderr).text(), ps.exited]);
  // It exits with 1 and says nothing when there's no such process.
  if (code !== 0 && (output.trim() || problem.trim())) throw new Error(`Process ${pid} can't be looked up: ${problem.trim()}`);
  const [state, ...startedAt] = output.trim().split(/\s+/);
  return !state || state.startsWith("Z") ? undefined : startedAt.join(" ");
}
