import { DeltaError, type DeltaCli } from "./delta-cli.ts";
import type { SessionState, SessionStore } from "./session-store.ts";

/** Makes a session for a thread that already exists. It only reads the thread. */
export async function adoptThread({ delta, store, thread, cwd }: {
  delta: DeltaCli;
  store: SessionStore;
  thread: string;
  cwd: string;
}): Promise<SessionState> {
  await delta.checkReady();
  const threadId = await openThread(delta, thread);
  // The thread has its own files, so there's nothing to attach.
  const state = { ...store.create(cwd), threadId, worktreesAttached: true, adopted: true };
  store.save(state);
  return state;
}

async function openThread(delta: DeltaCli, thread: string): Promise<string> {
  try {
    for await (const event of delta.watch(thread, new AbortController().signal)) {
      if (event.type === "ready") return event.thread_id;
    }
  } catch (error) {
    if (!(error instanceof DeltaError) || error.retryable) throw error;
    throw new DeltaError(`Couldn't open Delta thread ${thread}. ${error.message}`, "thread_not_found");
  }
  throw new DeltaError(`Couldn't open Delta thread ${thread}.`, "failed");
}
