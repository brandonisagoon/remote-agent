import type { PrismaClient } from "../../../../generated/prisma/client.ts";

type Store = Pick<PrismaClient, "runtimeInstruction" | "runtimeMetadataEvent">;

/** Marks the task cleanup turns that earlier versions queued. */
export const CLEANUP_MARKER = { source: "cleanup-inbox", action: "finalization-cleanup-instruction" };
const REMOVED_PREFIXES = ["compute-offer:", "configuration-repair:", "runtime-health:"];

/** A database can still hold instructions queued by features this server no longer has. Only that
 * feature could check whether one was still allowed to run, so an agent never gets them. */
export async function isRemovedInstruction(store: Store, instruction: { id: string; sessionId: string }) {
  return REMOVED_PREFIXES.some((prefix) => instruction.id.startsWith(prefix))
    || Boolean(await store.runtimeMetadataEvent.findFirst({ where: { ...CLEANUP_MARKER, runtimeSessionId: instruction.sessionId, key: instruction.id } }));
}

export async function cancelRemovedInstruction(store: Store, instruction: { id: string; sessionId: string }) {
  await store.runtimeInstruction.updateMany({
    where: { id: instruction.id, sessionId: instruction.sessionId, state: "queued" },
    data: { state: "cancelled", detail: "Queued by a feature this version of Remote Agent no longer has. It was not delivered." },
  });
}
