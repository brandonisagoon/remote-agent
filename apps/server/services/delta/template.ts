import { DeltaError, type DeltaCli } from "../../../delta-acp/delta-cli.ts";
import { createSender, sendMessage } from "../../../delta-acp/sender.ts";

const TIMEOUTS = { createMs: 30_000, answerMs: 120_000 };
const RETRY_MS = 500;
/** Only has to outlast the creation, which stops it. */
const WAKE = "Run exactly this command and then reply OK: sleep 20";

export interface DeltaTemplate {
  thread: string;
  email: string;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Starts a thread that has the template's agent and runs on this computer, and waits for its first answer.
 *
 * Delta has no option for either. A thread gets both from the one it's started from, if that one's agent is in the
 * middle of a turn. One at a time, because they share the template.
 */
export function startFromTemplate(delta: DeltaCli, input: { template: DeltaTemplate; organization?: string; title: string; prompt: string }): Promise<string> {
  const result = queue.then(() => start(delta, input));
  queue = result.catch(() => undefined);
  return result;
}

async function start(delta: DeltaCli, { template, organization, title, prompt }: Parameters<typeof startFromTemplate>[1]): Promise<string> {
  const threadId = await create(delta, template, organization, ["thread", "create", `--title=${title}`, `--prompt=${prompt}`, "--from", template.thread, "--start"]);
  try {
    // Delta refuses to change the thread's files until its agent has started.
    await firstAnswer(delta, threadId);
    await upload(delta, threadId, template.email);
    return threadId;
  } catch (error) {
    await archive(delta, threadId);
    throw error;
  }
}

async function create(delta: DeltaCli, { thread }: DeltaTemplate, organization: string | undefined, command: string[]): Promise<string> {
  const sender = await createSender(delta, `template:${thread}`, organization);
  const { wake } = await sendMessage(delta, sender, thread, WAKE);
  try {
    for (const deadline = Date.now() + TIMEOUTS.createMs; ; await Bun.sleep(RETRY_MS)) {
      try {
        return (await delta.run<{ thread_id: string }>(command)).thread_id;
      } catch (error) {
        // The template's turn hasn't started yet. Nothing was made.
        if (!(error instanceof DeltaError) || error.code !== "invalid_invocation") throw error;
        if (Date.now() < deadline) continue;
        throw new DeltaError(`Delta's template thread didn't start${wake?.reason ? ` (${wake.reason})` : ""}. Open it in Delta on the server's computer and check that its agent answers there. ${error.message}`, "template_unavailable");
      }
    }
  } finally {
    await delta.run(["thread", "stop", thread]).catch((error) => console.warn("Couldn't stop Delta's template thread:", error));
    // The message took it out of the archive.
    await archive(delta, thread);
  }
}

async function firstAnswer(delta: DeltaCli, thread: string): Promise<void> {
  const timeout = AbortSignal.timeout(TIMEOUTS.answerMs);
  let answered = false;
  let idle = false;
  for await (const event of delta.watch(thread, timeout)) {
    if (event.type === "item" && event.item.kind === "agent_message") answered = true;
    if (event.type === "turn") idle = event.state === "idle";
    if (answered && idle) return;
  }
  throw new DeltaError("The agent in the new Delta thread didn't answer. Check that it's signed in on the server's computer.", "not_answered");
}

/** Delta can't upload a thread as it starts one, but inviting someone uploads it as private. Its owner is already in it. */
async function upload(delta: DeltaCli, thread: string, email: string): Promise<void> {
  const { share_id: shareId } = await delta.run<{ share_id?: string | null }>(["thread", "invite", thread, email]);
  if (!shareId) throw new DeltaError("Delta didn't upload the thread, so its link would open only on the server's computer.", "not_uploaded");
}

async function archive(delta: DeltaCli, thread: string): Promise<void> {
  await delta.run(["thread", "archive", thread]).catch((error) => console.warn(`Couldn't archive Delta thread ${thread}:`, error));
}
