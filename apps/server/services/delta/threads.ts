import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import { PROVIDERS } from "../../../../lib/providers.ts";

const POLL_MS = 200;

/** Where the server has delta-acp keep its session files. */
export function deltaStateDir(config: Pick<ServerConfig, "installRoot">): string {
  return path.join(config.installRoot, "delta-acp");
}

async function readThreadId(config: Pick<ServerConfig, "installRoot">, acpSessionId: string): Promise<string | null> {
  try {
    const file = path.join(deltaStateDir(config), `${encodeURIComponent(acpSessionId)}.json`);
    return (JSON.parse(await readFile(file, "utf8")) as { threadId?: string }).threadId ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Delta has no connection; the column is required. */
export const deltaThreadLink = (threadId: string) =>
  ({ provider: "delta", connectionId: "local", resourceType: "thread", externalId: threadId, relationship: "runs" });

/** Has delta-acp make a session for a thread that already exists, without starting its agent. Throws if it isn't there. */
export async function adoptDeltaThread(input: {
  config: Pick<ServerConfig, "installRoot">;
  command: string[];
  threadId: string;
  cwd: string;
}): Promise<{ sessionId: string }> {
  const child = Bun.spawn([...input.command, "--adopt", input.threadId, "--cwd", input.cwd], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, [PROVIDERS.delta.bundledAgent!.stateDirVariable]: deltaStateDir(input.config) },
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let result: { sessionId?: string; threadId?: string; error?: { message: string } } = {};
  try {
    result = JSON.parse(stdout);
  } catch {}
  if (result.error) throw new Error(result.error.message);
  if (!result.sessionId) throw new Error(`delta-acp couldn't open the thread. ${stderr.trim().slice(-500)}`.trim());
  if (result.threadId !== input.threadId) throw new Error(`Use the thread's own ID: ${result.threadId}`);
  return { sessionId: result.sessionId };
}

/**
 * Saves the session's Delta thread as a resource link, and returns the thread's ID.
 *
 * delta-acp creates the thread with the first prompt, so this waits for it until `signal` aborts or the
 * session fails. The ID comes from delta-acp's session file because acpx drops the `_meta` that also has it.
 */
export async function linkDeltaThread(input: {
  prisma: PrismaClient;
  config: Pick<ServerConfig, "installRoot">;
  sessionId: string;
  signal: AbortSignal;
}): Promise<string | null> {
  const { prisma, config, sessionId, signal } = input;
  while (true) {
    const lastTry = signal.aborted;
    const session = await prisma.runtimeSession.findUnique({ where: { id: sessionId } });
    if (session?.agentCommand !== "delta") return null;
    const threadId = session.acpxSessionId ? await readThreadId(config, session.acpxSessionId) : null;
    if (threadId) {
      const link = { runtimeSessionId: sessionId, ...deltaThreadLink(threadId) };
      await prisma.runtimeSessionResourceLink.upsert({
        where: { runtimeSessionId_provider_connectionId_resourceType_externalId_relationship: link },
        create: link,
        update: {},
      });
      return threadId;
    }
    if (lastTry || session.status === "error" || session.status === "closed") return null;
    await Bun.sleep(POLL_MS);
  }
}

/** The session moved to another provider, so it no longer runs in its Delta thread. */
export async function endDeltaThreadLinks(prisma: PrismaClient, sessionId: string): Promise<void> {
  await prisma.runtimeSessionResourceLink.updateMany({
    where: { runtimeSessionId: sessionId, provider: "delta", endedAt: null },
    data: { endedAt: new Date() },
  });
}
