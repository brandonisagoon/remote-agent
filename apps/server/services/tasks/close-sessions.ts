import type { PrismaClient, RemoteTask } from "../../../../generated/prisma/client.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";

/** Close every session in a closed task's worktree and drop its queued messages. */
export async function closeTaskSessions(prisma: PrismaClient, runtime: AgentSessionRuntime, task: RemoteTask, input: { reason: string; cancelled: string }) {
  if (!task.worktreePath) return;
  const sessions = await runtime.listSessions({ cwd: task.worktreePath });
  for (const session of sessions) {
    if (session.cwd !== task.worktreePath || session.repositoryId !== task.repositoryId || session.machineId !== task.machineId) continue;
    if (session.status !== "closed") await runtime.close(session.id, input.reason);
    await prisma.runtimeInstruction.updateMany({ where: { sessionId: session.id, state: "queued" }, data: { state: "cancelled", detail: input.cancelled } });
  }
}
