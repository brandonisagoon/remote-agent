import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";

/** Closes a session after the ones it delegated to. Returns how many were open, or null if there's no such session. */
export async function closeSession({ prisma, runtime, sessionId, reason }: {
  prisma: PrismaClient;
  runtime: AgentSessionRuntime;
  sessionId: string;
  reason: string;
}): Promise<number | null> {
  const session = await prisma.runtimeSession.findUnique({
    where: { id: sessionId },
    include: {
      incomingRelations: {
        where: { endedAt: null, relationship: { in: ["spawned-by", "delegates-to"] } },
        include: { source: true },
      },
    },
  });
  if (!session) return null;
  const ordered = [
    ...session.incomingRelations.map((relation) => relation.source.id),
    session.id,
  ];
  let closed = 0;
  for (const id of [...new Set(ordered)]) {
    const current = await runtime.getSession(id);
    if (!current || current.status === "closed") continue;
    if (current.status === "active") {
      await runtime.cancel(id, reason);
    }
    await runtime.close(id, reason);
    closed += 1;
  }
  return closed;
}
