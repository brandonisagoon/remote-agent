import { existsSync, rmSync } from "node:fs";
import os from "node:os";
import type { InterruptedTurn, Prisma, PrismaClient, RuntimeInstruction } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import { agentHostStore } from "../../../../lib/agent-host.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { HostStore } from "../../../host/store.ts";
import { deltaPromptWasSent } from "../delta/threads.ts";
import { CLEANUP_INSTRUCTION } from "../tasks/cleanup-inbox.ts";
import { askSessionQuestion } from "./questions.ts";
import { isResend, RESEND } from "./turn-ids.ts";

/** IDs of continue messages that aren't a second attempt at an earlier instruction. */
export const FRESH_CONTINUATION = "continue:";
/** delta-acp answers this with what became of the last message, without sending anything. */
const REATTACH = "/reattach";
const CONTINUE = "The server restarted while you were working, so your last turn was cut off. Some of it may already be done. "
  + "Check `git status`, your recent messages and the issue, then carry on from there. Don't repeat anything that's finished.";
const STOPPED = "The server crashed twice in a row while I was working on this, so I've stopped. Some of the work may be done. Reply here if you want me to carry on.";
const MAX_CRASHES = 2;

type Store = Pick<Prisma.TransactionClient, "interruptedTurn" | "runtimeInstruction" | "runtimeSourceMessage">;
const UNSETTLED = ["dispatching", "unknown"];

export async function recordInterruptedTurns(prisma: PrismaClient, turns: Array<{ sessionId: string; turnId: string }>, reason: "update" | "crash") {
  for (const { sessionId, turnId } of turns) {
    const [interruptedBefore, instruction] = await Promise.all([
      prisma.interruptedTurn.findUnique({ where: { continuationTurnId: turnId } }),
      prisma.runtimeInstruction.findFirst({ where: { sessionId, state: { in: UNSETTLED }, OR: [{ executionRequestId: turnId }, { id: turnId, executionRequestId: null }] } }),
    ]);
    await prisma.interruptedTurn.upsert({ where: { turnId }, update: {}, create: {
      sessionId, turnId, reason, instructionId: instruction?.id,
      attempts: (interruptedBefore?.attempts ?? 0) + (reason === "crash" ? 1 : 0),
    } });
  }
}

/** Once, before anything is delivered: a delivery without an outcome was cut off by the last server's crash,
 * unless its turn is still open in the agent host. */
export async function recoverCrashedTurns(prisma: PrismaClient, openTurnIds: string[] = []) {
  for (const instruction of await prisma.runtimeInstruction.findMany({ where: { state: { in: UNSETTLED } } })) {
    const turnId = instruction.executionRequestId ?? instruction.id;
    if (openTurnIds.includes(turnId)) continue;
    // Steering that was cut off has its own notice, and joined a turn that is recorded itself.
    if (await prisma.runtimeMessageControl.findUnique({ where: { id: turnId } })) continue;
    await recordInterruptedTurns(prisma, [{ sessionId: instruction.sessionId, turnId }], "crash");
  }
}

/** Once the agent host has been turned off, for turns it still had. Also the ones from an editor, which have no
 * instruction. Its file goes, or turning it on again would replay them. */
export async function takeOverFromHost(prisma: PrismaClient, folder: string) {
  const file = agentHostStore(folder);
  if (!existsSync(file)) return;
  const store = new HostStore(file);
  const turns = store.openTurns();
  store.close();
  await recordInterruptedTurns(prisma, turns, "update");
  for (const suffix of ["-wal", "-shm", ""]) rmSync(`${file}${suffix}`, { force: true });
}

/** What to send for a queued instruction whose last turn was interrupted. */
export async function continuationFor(store: Pick<Store, "interruptedTurn">, receipt: Pick<RuntimeInstruction, "id" | "executionRequestId">) {
  const row = receipt.executionRequestId ? await store.interruptedTurn.findUnique({ where: { turnId: receipt.executionRequestId } }) : null;
  if (row?.state !== "continued" || row.instructionId !== receipt.id || !row.continuationTurnId) return null;
  return { requestId: row.continuationTurnId, text: row.reattach ? REATTACH : CONTINUE, reattach: row.reattach };
}

/** The ID to send `turnId`'s message with, which changes each time a host accepted it but the agent never got it. */
export async function currentAttempt(store: Pick<Store, "interruptedTurn">, turnId: string): Promise<string> {
  const row = await store.interruptedTurn.findUnique({ where: { turnId } });
  return row?.state === "continued" && isResend(row.continuationTurnId) ? currentAttempt(store, row.continuationTurnId!) : turnId;
}

/** The ID that `turnId`'s message was first sent with. */
export async function firstAttempt(store: Pick<Store, "interruptedTurn">, turnId: string): Promise<string> {
  const row = isResend(turnId) ? await store.interruptedTurn.findUnique({ where: { continuationTurnId: turnId } }) : null;
  return row ? firstAttempt(store, row.turnId) : turnId;
}

const reported = new Set<string>();

/** Runs before each delivery pass. A turn whose provider may still be running is tried again on the next one. */
export async function continueInterruptedTurns(prisma: PrismaClient, runtime: AgentSessionRuntime, config: ServerConfig, comment = askSessionQuestion) {
  const rows = await prisma.interruptedTurn.findMany({ where: { state: { in: ["pending", "stopping"] } }, orderBy: { createdAt: "desc" } });
  const continuing = new Set<string>();
  for (const row of rows) {
    try {
      if (row.state === "stopping") await reportStopped(prisma, config, row, comment);
      else if (continuing.has(row.sessionId)) await settle(prisma, row, "dismissed", "A later interrupted turn continues this session.");
      else {
        continuing.add(row.sessionId);
        await continueTurn(prisma, runtime, config, row);
      }
    } catch (error) {
      if (!reported.has(row.id)) console.warn(`Interrupted turn ${row.turnId} is waiting: ${error instanceof Error ? error.message : String(error)}`);
      reported.add(row.id);
    }
  }
}

async function continueTurn(prisma: PrismaClient, runtime: AgentSessionRuntime, config: ServerConfig, row: InterruptedTurn) {
  const session = await prisma.runtimeSession.findUnique({ where: { id: row.sessionId } });
  const task = session && await prisma.remoteTask.findUnique({ where: { worktreePath: session.cwd } });
  if (!session || session.status === "closed" || session.closedAt || task?.ownerPaused || task?.phase === "closed") {
    return settle(prisma, row, "dismissed", "Interrupted by a restart. Not continued, because the session is paused or closed.");
  }
  const events = await prisma.runtimeLifecycleEvent.findMany({ where: { runtimeSessionId: session.id, requestId: row.turnId } });
  if (events.some((event) => event.phase !== "started")) {
    // It ended just before the server did. The inbox settles its instruction from the same event.
    await prisma.interruptedTurn.update({ where: { id: row.id }, data: { state: "dismissed" } });
    return;
  }
  // A linked thread has a session ID before its agent first starts here. Without a record, it never did.
  const neverStarted = session.acpxSessionId && !session.acpxRecordId;
  if (!neverStarted) await runtime.reconcileInterruptedSession?.(session.id);

  const started = events[0]?.occurredAt;
  const isDelta = session.agentCommand === "delta";
  const sent = (started || await runtime.turnWasSent?.(session.id, row.turnId) !== false)
    && (!isDelta || await deltaPromptWasSent(config, session.acpxSessionId));
  if (!sent) return sendAgain(prisma, row, Boolean(runtime.turnsOutliveServer));
  if (row.reason === "crash" && row.attempts >= MAX_CRASHES) return settle(prisma, row, "stopping", "Stopped after two crashes in a row.");

  // Delta's app outlives the server, but not a reboot.
  const bootedAt = Date.now() - os.uptime() * 1000;
  const reattach = isDelta && (started ?? session.updatedAt).getTime() > bootedAt;
  await prisma.$transaction(async (tx) => {
    const instruction = row.instructionId ? await tx.runtimeInstruction.findUnique({ where: { id: row.instructionId } }) : null;
    if (instruction && !UNSETTLED.includes(instruction.state)) {
      // Someone resolved it in the meantime.
      await tx.interruptedTurn.update({ where: { id: row.id }, data: { state: "dismissed" } });
      return;
    }
    // Keeping the instruction keeps its place in the queue, its source comment and its merge or cleanup
    // authority. A compute offer can't be delivered twice, and a turn from an editor has no instruction.
    const keep = instruction && !instruction.id.startsWith("compute-offer:");
    const continuationTurnId = keep ? `${instruction.id}:retry:${row.id}` : `${FRESH_CONTINUATION}${row.id}`;
    if (keep) {
      await setInstruction(tx, instruction, { state: "queued", executionRequestId: row.turnId, detail: "Interrupted by a restart; continuing." }, "queued");
    } else {
      if (instruction) await setInstruction(tx, instruction, { state: "cancelled", detail: "Interrupted by a restart; a new message continues it." }, "attention");
      await tx.runtimeInstruction.create({ data: { id: continuationTurnId, sessionId: session.id, text: reattach ? REATTACH : CONTINUE } });
    }
    await tx.interruptedTurn.update({ where: { id: row.id }, data: {
      state: "continued", continuedAt: new Date(), continuationTurnId, reattach, instructionId: keep ? instruction.id : continuationTurnId,
    } });
  });
}

/** The provider never got the message, so this puts back whatever was about to be sent. */
async function sendAgain(prisma: PrismaClient, row: InterruptedTurn, newId: boolean) {
  await prisma.$transaction(async (tx) => {
    const first = await firstAttempt(tx, row.turnId);
    const continued = await tx.interruptedTurn.findUnique({ where: { continuationTurnId: first } });
    const instruction = row.instructionId ? await tx.runtimeInstruction.findUnique({ where: { id: row.instructionId } }) : null;
    if (instruction && UNSETTLED.includes(instruction.state)) {
      await setInstruction(tx, instruction, { state: "queued", executionRequestId: continued?.turnId ?? null, detail: null }, "queued");
    }
    if (!newId) return void await tx.interruptedTurn.delete({ where: { id: row.id } });
    await tx.interruptedTurn.update({ where: { id: row.id }, data: {
      state: "continued", continuedAt: new Date(), continuationTurnId: `${first}:retry:${row.id}${RESEND}`,
      // The agent wasn't working on it yet, so this crash doesn't count.
      attempts: row.reason === "crash" ? row.attempts - 1 : row.attempts,
    } });
  });
}

async function settle(prisma: PrismaClient, row: InterruptedTurn, state: "dismissed" | "stopping", detail: string) {
  await prisma.$transaction(async (tx) => {
    const instruction = row.instructionId ? await tx.runtimeInstruction.findUnique({ where: { id: row.instructionId } }) : null;
    if (instruction && UNSETTLED.includes(instruction.state)) await setInstruction(tx, instruction, { state: "cancelled", detail }, "attention");
    await tx.interruptedTurn.update({ where: { id: row.id }, data: { state } });
  });
}

async function setInstruction(tx: Store, instruction: RuntimeInstruction, data: Prisma.RuntimeInstructionUpdateInput, sourceState: "queued" | "attention") {
  await tx.runtimeInstruction.update({ where: { id: instruction.id }, data });
  if (instruction.sourceMessageId) await tx.runtimeSourceMessage.update({ where: { id: instruction.sourceMessageId }, data: { state: sourceState, projectionPending: true } });
}

const COMMENT_RETRY_MS = 60_000;

/** Asked as a question, so a reply on the issue starts the session again. */
async function reportStopped(prisma: PrismaClient, config: ServerConfig, row: InterruptedTurn, comment: typeof askSessionQuestion) {
  const session = await prisma.runtimeSession.findUnique({ where: { id: row.sessionId } });
  const task = session && await prisma.remoteTask.findUnique({ where: { worktreePath: session.cwd } });
  const over = !session || session.status === "closed" || task?.phase === "closed";
  if (!over) {
    if (task?.ownerPaused || (reported.has(row.id) && Date.now() - row.updatedAt.getTime() < COMMENT_RETRY_MS)) return;
    // Counts as the last try if posting fails.
    await prisma.interruptedTurn.update({ where: { id: row.id }, data: { state: "stopping" } });
    await comment({ prisma, config, sessionId: row.sessionId, requestKey: `interrupted:${row.id}`, body: STOPPED });
  }
  await prisma.interruptedTurn.update({ where: { id: row.id }, data: { state: "stopped" } });
}

/** Sessions an update has to wait for, because they may be merging or cleaning up.
 *
 * Merge and cleanup instructions are marked. A turn can also merge because someone asked for it in a
 * comment, which nothing marks, so this counts every turn of a task the owner has approved for merging. */
export async function sessionsToWaitFor(prisma: PrismaClient, runtime: AgentSessionRuntime, stopsAgents = false): Promise<string[]> {
  if (runtime.turnsOutliveServer && !stopsAgents) return [];
  const delivering = await prisma.runtimeInstruction.findMany({ where: { state: "dispatching" } });
  const sessions = await prisma.runtimeSession.findMany({ where: { status: { not: "closed" }, OR: [{ status: "active" }, { id: { in: delivering.map(({ sessionId }) => sessionId) } }] } });
  const waitFor: string[] = [];
  for (const session of sessions) {
    if (runtime.observeSessionActivity?.(session.id).state === "unknown") continue; // Left active by an earlier crash.
    const marked = await prisma.runtimeMetadataEvent.findFirst({ where: {
      runtimeSessionId: session.id, key: { in: delivering.filter(({ sessionId }) => sessionId === session.id).map(({ id }) => id) },
      OR: [{ action: "workflow-dispatch", value: { contains: '"state":"Merge"' } }, { source: "cleanup-inbox", action: CLEANUP_INSTRUCTION }],
    } });
    if (marked || await approvedForMerging(prisma, session.cwd)) waitFor.push(session.id);
  }
  return waitFor;
}

async function approvedForMerging(prisma: PrismaClient, cwd: string) {
  const task = await prisma.remoteTask.findUnique({ where: { worktreePath: cwd } });
  if (!task?.primarySessionId) return false;
  const contract = await prisma.runtimeMetadataEvent.findFirst({ where: {
    runtimeSessionId: task.primarySessionId, source: `owner:${task.id}`, action: "completion-contract",
  }, orderBy: { sequence: "desc" } });
  return ["merge", "configuration-only"].includes(JSON.parse(contract?.value ?? "null")?.boundary);
}
