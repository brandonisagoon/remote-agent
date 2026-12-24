import type { PrismaClient } from "../../../../generated/prisma/client.ts";

/** The task's issue was closed and its env is waiting to be removed. The
 * running turn may finish; nothing queued behind it may start. */
export async function awaitsCloseCleanup(prisma: Pick<PrismaClient, "closeCleanup">, taskId: string): Promise<boolean> {
  return (await prisma.closeCleanup.findUnique({ where: { taskId }, select: { state: true } }))?.state === "queued";
}

export async function assertTaskOpen(prisma: PrismaClient, cwd: string): Promise<void> {
  const task = await prisma.remoteTask.findUnique({ where: { worktreePath: cwd }, select: { id: true, phase: true, ownerPaused: true } });
  if (task && (task.ownerPaused || task.phase === "closed")) throw new Error("Task is paused or closed");
  if (task && await awaitsCloseCleanup(prisma, task.id)) throw new Error("Task is waiting for its closed issue's cleanup");
}
