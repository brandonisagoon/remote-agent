import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactCredentials } from "../../../../lib/redact.ts";

/** Setup can install dependencies and create databases. */
export const REPOSITORY_COMMAND_TIMEOUT_MS = 15 * 60_000;
const TAIL_LINES = 20;
const STOP_MS = 5000;

const running = new Set<Bun.Subprocess>();

/** The command leads its own group, so its children stop with it. */
function signalGroup(child: Bun.Subprocess, signal: "SIGTERM" | "SIGKILL") {
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}

function groupIsRunning(child: Bun.Subprocess): boolean {
  try { return process.kill(-child.pid, 0); } catch { return false; }
}

async function groupStops(child: Bun.Subprocess): Promise<boolean> {
  const deadline = Date.now() + STOP_MS;
  while (groupIsRunning(child)) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/** For shutdown: a command left running, or anything it started, would overlap with its own retry. */
export async function stopRepositoryCommands(): Promise<void> {
  await Promise.all([...running].map(async (child) => {
    signalGroup(child, "SIGTERM");
    if (!await groupStops(child)) {
      signalGroup(child, "SIGKILL");
      await groupStops(child);
    }
    await child.exited;
  }));
}

async function tail(file: string): Promise<string> {
  const content = Bun.file(file);
  const text = await content.slice(Math.max(0, content.size - 16_384)).text();
  return redactCredentials(Bun.stripANSI(text)).split(/[\r\n]+/).filter((line) => line.trim()).slice(-TAIL_LINES).join("\n");
}

/** `output` is the last lines the command printed, without credentials. */
export class RepositoryCommandError extends Error {
  constructor(message: string, readonly output: string, readonly timedOut: boolean) { super(message); }
}

interface CommandOptions {
  cwd: string; env?: Record<string, string>; timeoutMs?: number; progressMs?: number; onOutput?: (output: string) => Promise<unknown>;
}

/** Run a repository-owned command without a shell and return its last lines.
 * A failure carries those lines. `onOutput` receives them as they change. */
export async function runRepositoryCommand(command: string[], options: CommandOptions): Promise<string> {
  return (await run(command, options)).last;
}

/** The same for a command whose stdout is its answer. Returns all of it, with nothing removed:
 * it can hold a secret, so it must not be logged. A failure carries the last lines of stderr. */
export async function readRepositoryCommand(command: string[], options: CommandOptions): Promise<string> {
  return (await run(command, options, "separate")).stdout;
}

async function run(command: string[], options: CommandOptions, stdout?: "separate"): Promise<{ last: string; stdout: string }> {
  const directory = mkdtempSync(path.join(tmpdir(), "remote-agent-command-"));
  const log = path.join(directory, "output.log");
  // A file, not a pipe: the command may leave services running that inherited
  // its output. They must neither keep this call open nor die of a closed pipe.
  const output = openSync(log, "a");
  const answerFile = path.join(directory, "stdout.log");
  const answer = stdout ? openSync(answerFile, "a") : undefined;
  const timeoutMs = options.timeoutMs ?? REPOSITORY_COMMAND_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined, progress: ReturnType<typeof setInterval> | undefined;
  try {
    const child = Bun.spawn(command, { cwd: options.cwd, env: { ...Bun.env, ...options.env }, detached: true, stdin: "ignore", stdout: answer ?? output, stderr: output });
    running.add(child);
    void child.exited.finally(() => running.delete(child));
    let timedOut = false, reported = "", reporting: Promise<unknown> | undefined;
    timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, "SIGKILL");
    }, timeoutMs);
    if (options.onOutput) progress = setInterval(() => {
      reporting ??= tail(log).then(async (current) => {
        if (current && current !== reported) await options.onOutput!(reported = current);
      }).catch(() => {}).finally(() => { reporting = undefined; });
    }, options.progressMs ?? 2000);
    const code = await child.exited;
    clearInterval(progress);
    await reporting;
    const last = await tail(log);
    if (timedOut || code !== 0) {
      throw new RepositoryCommandError(`${timedOut ? `Command timed out after ${Math.round(timeoutMs / 1000)}s` : `Command failed (${code})`}: ${command.join(" ")}${last ? `\n${last}` : ""}`, last, timedOut);
    }
    return { last, stdout: stdout ? await Bun.file(answerFile).text() : "" };
  } finally {
    clearTimeout(timer);
    clearInterval(progress);
    closeSync(output);
    if (answer !== undefined) closeSync(answer);
    rmSync(directory, { recursive: true, force: true });
  }
}
