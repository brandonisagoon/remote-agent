import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createFakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { deliverInstructions, queueInstruction } from "./inbox.ts";
import { continuationFor, continueInterruptedTurns, currentAttempt, firstAttempt, recoverCrashedTurns, sessionsToWaitFor } from "./interrupted-turns.ts";
import { CLEANUP_MARKER } from "./removed-instructions.ts";

let db: TestDatabase;
beforeEach(async () => { db = await createTestDatabase(); });
afterEach(async () => { await db.cleanup(); });
const config = testConfig();

const addSession = (id: string, status = "idle") => db.prisma.runtimeSession.create({ data: {
  id, scopeKey: id, agentCommand: "codex", repositoryId: "repo", machineId: "air", role: "primary", lifecycle: "persistent", cwd: `/tasks/${id}`, status,
} });
const addTask = (id: string, data: { ownerPaused?: boolean; phase?: string } = {}) => db.prisma.remoteTask.create({ data: {
  requestKey: id, repositoryId: "repo", machineId: "air", branchName: `codex/${id}`, worktreePath: `/tasks/${id}`, primarySessionId: id,
  toolingRoot: "/tools", toolingRevision: "a".repeat(40), ...data,
} });
/** A turn that had started when the server was killed. */
async function cutOff(sessionId: string, id = `${sessionId}-work`) {
  await db.prisma.runtimeInstruction.create({ data: { id, sessionId, text: "original", state: "dispatching" } });
  await db.prisma.runtimeLifecycleEvent.create({ data: { id: `${id}:started`, runtimeSessionId: sessionId, requestId: id, phase: "started", occurredAt: new Date() } });
}
const instruction = (id: string) => db.prisma.runtimeInstruction.findUniqueOrThrow({ where: { id } });
const states = async () => (await db.prisma.interruptedTurn.findMany({ orderBy: { createdAt: "asc" } })).map(({ state }) => state);

test("a session that is owner-paused or closed is never continued", async () => {
  const runtime = createFakeAgentRuntime([{ id: "paused", cwd: "/tasks/paused" }, { id: "over", cwd: "/tasks/over" }, { id: "closed" }]);
  await Promise.all([addSession("paused"), addSession("over"), addSession("closed", "closed")]);
  await addTask("paused", { ownerPaused: true });
  await addTask("over", { phase: "closed" });
  for (const id of ["paused", "over", "closed"]) await cutOff(id);
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  expect(await states()).toEqual(["dismissed", "dismissed", "dismissed"]);
  expect((await instruction("paused-work")).state).toBe("cancelled");

  // Nor when the owner lifts the pause later.
  await db.prisma.remoteTask.updateMany({ data: { ownerPaused: false } });
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  expect(runtime.sentMessages).toEqual([]);
});

test("a message the agent never got is sent as it was", async () => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  runtime.turnWasSent = async () => false;
  await addSession("one");
  await db.prisma.runtimeInstruction.create({ data: { id: "work", sessionId: "one", text: "original", state: "dispatching" } });
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  await Bun.sleep(50);
  expect(runtime.sentMessages).toMatchObject([{ requestId: "work", text: "original" }]);
  expect(await db.prisma.interruptedTurn.count()).toBe(0);
});

test("with an agent host, a message the agent never got is sent with a new turn ID each time", async () => {
  const runtime = Object.assign(createFakeAgentRuntime([{ id: "one" }]), { turnsOutliveServer: true });
  runtime.turnWasSent = async () => false;
  await addSession("one");
  await db.prisma.runtimeSourceMessage.create({ data: { id: "source", provider: "linear", connectionId: "fixture", repositoryId: "repo", machineId: "air", resourceId: "issue", resourceIdentifier: "DRA-1",
    commentId: "comment", threadRootId: "comment", authorId: "owner", body: "original", presentation: {}, sessionId: "one", requestId: "work", state: "processing" } });
  await db.prisma.runtimeInstruction.create({ data: { id: "work", sessionId: "one", text: "original", state: "dispatching", executionRequestId: "work" } });
  const attempts: string[] = [];
  for (let lost = 0; lost < 3; lost++) {
    await recoverCrashedTurns(db.prisma);
    await continueInterruptedTurns(db.prisma, runtime, config);
    expect(await instruction("work")).toMatchObject({ state: "queued", executionRequestId: null });
    const attempt = await currentAttempt(db.prisma, "work");
    expect(attempt).toMatch(/^work:retry:[^:]+:resend$/);
    expect(await firstAttempt(db.prisma, attempt)).toBe("work");
    attempts.push(attempt);
    await db.prisma.runtimeInstruction.update({ where: { id: "work" }, data: { state: "dispatching", executionRequestId: attempt } });
  }
  expect(new Set(attempts).size).toBe(3);
  // It never ran, so it isn't stopped for crashing twice.
  expect((await db.prisma.interruptedTurn.findMany()).map(({ state, attempts }) => [state, attempts])).toEqual([["continued", 0], ["continued", 0], ["continued", 0]]);

  // Once it did run, it's continued as usual.
  runtime.turnWasSent = async () => true;
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, config);
  expect(await continuationFor(db.prisma, await instruction("work"))).toMatchObject({ requestId: expect.stringMatching(/^work:retry:[^:]+$/), text: expect.stringContaining("The server restarted") });
});

test("a linked thread whose agent was still starting gets its first message again", async () => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  runtime.turnWasSent = async () => false;
  runtime.reconcileInterruptedSession = async () => { throw new Error("Provider process identity is unavailable"); };
  await addSession("one");
  await db.prisma.runtimeSession.update({ where: { id: "one" }, data: { agentCommand: "delta", acpxSessionId: "linked" } });
  await db.prisma.runtimeInstruction.create({ data: { id: "work", sessionId: "one", text: "original", state: "dispatching" } });
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  await Bun.sleep(50);
  expect(runtime.sentMessages).toMatchObject([{ requestId: "work", text: "original" }]);
  expect(await db.prisma.interruptedTurn.count()).toBe(0);
});

test("a turn whose agent may still be running waits, and holds the queue", async () => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  let alive = true;
  runtime.reconcileInterruptedSession = async () => {
    if (alive) throw new Error("still alive");
    return (await runtime.getSession("one"))!;
  };
  await addSession("one");
  await cutOff("one");
  await queueInstruction(db.prisma, { sessionId: "one", requestId: "later", text: "later" });
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  expect(runtime.sentMessages).toEqual([]);
  alive = false;
  await continueInterruptedTurns(db.prisma, runtime, config);
  await deliverInstructions(db.prisma, runtime);
  expect(runtime.sentMessages).toMatchObject([{ requestId: expect.stringMatching(/^one-work:retry:/), text: expect.stringContaining("The server restarted") }]);
});

test("the comment about two crashes is posted once, and again only if posting failed", async () => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  await addSession("one");
  await cutOff("one");
  await db.prisma.interruptedTurn.create({ data: { sessionId: "one", turnId: "one-work", reason: "crash", attempts: 2, instructionId: "one-work" } });
  const posted: string[] = [];
  let online = false;
  const comment = (async (input: { requestKey: string }) => {
    posted.push(input.requestKey);
    if (!online) throw new Error("offline");
  }) as unknown as NonNullable<Parameters<typeof continueInterruptedTurns>[3]>;
  const tick = () => continueInterruptedTurns(db.prisma, runtime, config, comment);
  await tick(); // Stops the work.
  await tick(); // Can't post.
  await tick(); // Too soon to try again.
  expect(posted).toHaveLength(1);
  expect(await states()).toEqual(["stopping"]);
  online = true;
  await db.prisma.$executeRawUnsafe(`UPDATE InterruptedTurn SET updatedAt = '2026-01-01T00:00:00.000Z'`);
  await tick();
  await tick();
  expect(posted).toHaveLength(2);
  expect(new Set(posted).size).toBe(1);
  expect(await states()).toEqual(["stopped"]);
  expect(runtime.sentMessages).toEqual([]);
});

test("an update waits for merges, cleanups and tasks approved for merging", async () => {
  const ids = ["merge", "cleanup", "approved", "review", "plain"];
  const runtime = createFakeAgentRuntime(ids.map((id) => ({ id, status: "active" as const })));
  for (const id of ids) {
    await addSession(id, "active");
    await db.prisma.runtimeInstruction.create({ data: { id: `${id}-work`, sessionId: id, text: "work", state: "dispatching" } });
  }
  const mark = (runtimeSessionId: string, action: string, source: string, value: object, key = `${runtimeSessionId}-work`) =>
    db.prisma.runtimeMetadataEvent.create({ data: { runtimeSessionId, action, source, key, value: JSON.stringify(value) } });
  await mark("merge", "workflow-dispatch", "linear", { state: "Merge" });
  await mark("cleanup", CLEANUP_MARKER.action, CLEANUP_MARKER.source, {});
  await mark("plain", "workflow-dispatch", "linear", { state: "In Progress" });
  for (const [id, boundary] of [["approved", "merge"], ["review", "review"]] as const) {
    const task = await addTask(id);
    await mark(id, "completion-contract", `owner:${task.id}`, { boundary }, "contract");
  }
  expect((await sessionsToWaitFor(db.prisma, runtime)).sort()).toEqual(["approved", "cleanup", "merge"]);
  // With an agent host, only when that stops too.
  const hosted = Object.assign(runtime, { turnsOutliveServer: true });
  expect(await sessionsToWaitFor(db.prisma, hosted)).toEqual([]);
  expect((await sessionsToWaitFor(db.prisma, hosted, true)).sort()).toEqual(["approved", "cleanup", "merge"]);
});

test("the migration leaves deliveries that were already unknown to the owner", async () => {
  await addSession("one");
  await db.prisma.runtimeInstruction.create({ data: { id: "old", sessionId: "one", text: "weeks ago", state: "unknown" } });
  const sql = readFileSync(path.resolve(import.meta.dir, "../../../../prisma/migrations/20261223180000_interrupted_turns/migration.sql"), "utf8");
  await db.prisma.$executeRawUnsafe(sql.slice(sql.indexOf("INSERT INTO")));
  await recoverCrashedTurns(db.prisma);
  expect(await db.prisma.interruptedTurn.findMany()).toMatchObject([{ turnId: "old", state: "dismissed" }]);
  expect((await instruction("old")).state).toBe("unknown");
});
