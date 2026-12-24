import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";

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
      const link = {
        runtimeSessionId: sessionId,
        provider: "delta",
        connectionId: "local", // Delta has no connection; the column is required.
        resourceType: "thread",
        externalId: threadId,
        relationship: "runs",
      };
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
