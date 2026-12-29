/** The only code that runs the Delta CLI. */

const DEFAULT_TIMEOUTS = { commandMs: 60_000, watchReadyMs: 30_000 };

export class DeltaError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export interface DeltaItem {
  id: string;
  kind: string;
  /** Not set on messages. */
  turn_id?: string | null;
  /** In ms. An agent's item has the time its turn started. Older items may have none. */
  created_at?: number | null;
  content: Record<string, unknown>;
}

/** The `thread watch` events we use. Delta sends others, which are skipped. */
export type DeltaEvent =
  | { type: "ready"; thread_id: string }
  | { type: "live" }
  | { type: "item"; item: DeltaItem }
  | { type: "item.append"; id: string; text: string }
  | { type: "turn"; state: "idle" | "running"; turn_id: string | null };

export interface SendResult {
  message_id: string;
  wake?: { status: string; reason?: string };
}

export interface ProducerStatus {
  next_sequence: number;
  turn: { sequence: number; status: string } | null;
}

interface RunOptions {
  cwd?: string;
  stdin?: string;
}

function environment(): Record<string, string | undefined> {
  // delta-acp may itself be started from a Delta thread, which must not be taken for ours.
  const { DELTA_CURRENT_THREAD_ID, DELTA_CLI_INTEGRATION, DELTA_ACP_SESSION, ...env } = process.env;
  return env;
}

function parseError(stdout: string, stderr: string): DeltaError {
  for (const candidate of [stdout, stdout.trim().split("\n").at(-1) ?? ""]) {
    try {
      const { error } = JSON.parse(candidate);
      if (error?.message) return new DeltaError(`Delta: ${error.message}`, error.code, error.retryable);
    } catch {}
  }
  return new DeltaError(`Delta: ${stderr.trim() || "the CLI failed without a message"}`, "failed");
}

export class DeltaCli {
  constructor(
    private readonly command: string,
    private readonly timeouts = DEFAULT_TIMEOUTS,
  ) {}

  /** Throws unless Delta is installed and signed in. */
  async checkReady(): Promise<void> {
    const { exitCode, stdout, stderr } = await this.exec(["auth", "status"]);
    if (exitCode === 0) return;
    if (exitCode === 1) {
      throw new DeltaError("Delta is signed out. Sign in from the Delta app or run `delta auth login`.", "authentication_required");
    }
    throw parseError(stdout, stderr);
  }

  async run<T>(args: string[], options: RunOptions = {}): Promise<T> {
    const { exitCode, stdout, stderr } = await this.exec(args, options);
    if (exitCode !== 0) throw parseError(stdout, stderr);
    return JSON.parse(stdout) as T;
  }

  /** The organization that new threads go to, unless one was chosen. */
  async currentOrganization(): Promise<string> {
    const { organizations } = await this.run<{ organizations: { id: string; current: boolean }[] }>(["org", "list"]);
    const current = organizations.find((organization) => organization.current);
    if (!current) throw new DeltaError("Delta has no organization selected. Choose one in the Delta app.", "organization_required");
    return current.id;
  }

  /** Makes a thread that only its owner can open. Without an organization, Delta keeps it on this computer and its link opens nowhere else. */
  async createThread(args: string[], { cwd, organization }: { cwd?: string; organization?: string } = {}): Promise<string> {
    const { thread_id: threadId } = await this.run<{ thread_id: string }>(
      ["thread", "create", ...args, "--organization", organization || await this.currentOrganization(), "--visibility", "private"], { cwd },
    );
    return threadId;
  }

  /** Appends recording records, which answer with one JSON line each. */
  async append(thread: string, externalId: string, records: object[]): Promise<void> {
    const { exitCode, stdout, stderr } = await this.exec(
      ["thread", "append", thread, "--source", "delta-acp", "--external-id", externalId, "--acknowledge", "local"],
      { stdin: records.map((record) => `${JSON.stringify(record)}\n`).join("") },
    );
    if (exitCode !== 0) throw parseError(stdout, stderr);
  }

  /** Always ends by throwing, unless `signal` stopped it. */
  async *watch(thread: string, signal: AbortSignal): AsyncGenerator<DeltaEvent> {
    const child = this.spawn(["thread", "watch", thread], { stdin: "ignore", signal });
    const stderr = new Response(child.stderr).text();
    let timedOut = false;
    const readyTimer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, this.timeouts.watchReadyMs);

    let lastLine = "";
    let failed = false;
    try {
      for await (const line of lines(child.stdout)) {
        clearTimeout(readyTimer);
        lastLine = line;
        const event = JSON.parse(line);
        if (event.error) {
          failed = true;
          break;
        }
        yield event;
      }
    } finally {
      clearTimeout(readyTimer);
      child.kill();
    }
    if (signal.aborted) return;
    if (timedOut) throw new DeltaError("Delta didn't respond. Check that the Delta app is open.", "timeout", true);
    const exitCode = await child.exited;
    if (failed) throw parseError(lastLine, await stderr);
    throw new DeltaError(`Delta stopped watching the thread (exit ${exitCode}) ${(await stderr).trim()}`.trim(), "watch_ended", true);
  }

  private async exec(args: string[], { cwd, stdin }: RunOptions = {}) {
    const child = this.spawn(args, { cwd, stdin: new Blob([stdin ?? ""]) });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, this.timeouts.commandMs);
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      throw new DeltaError(`Delta didn't answer \`delta ${args.slice(0, 2).join(" ")}\`. Check that the Delta app is open.`, "timeout", true);
    }
    return { exitCode, stdout, stderr };
  }

  private spawn(args: string[], options: { cwd?: string; stdin: Blob | "ignore"; signal?: AbortSignal }) {
    try {
      return Bun.spawn([this.command, "--json", ...args], { ...options, stdout: "pipe", stderr: "pipe", env: environment() });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new DeltaError(`Couldn't run Delta (${this.command}). Install Delta, or set DELTA_CLI to its CLI.`, "not_installed");
    }
  }
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const complete = buffer.split("\n");
    buffer = complete.pop()!;
    yield* complete.filter(Boolean);
  }
  if (buffer.trim()) yield buffer;
}
