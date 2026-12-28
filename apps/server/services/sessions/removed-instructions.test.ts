import { afterEach, beforeEach, expect, test } from "bun:test";
import { createFakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { deliverInstructions, queueInstruction } from "./inbox.ts";
import { continueInterruptedTurns, recoverCrashedTurns } from "./interrupted-turns.ts";
import { CLEANUP_MARKER } from "./removed-instructions.ts";

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await db.prisma.runtimeSession.create({ data: { id: "one", scopeKey: "one", agentCommand: "codex", repositoryId: "repo", machineId: "air", role: "primary", lifecycle: "persistent", cwd: "/tasks/one", status: "idle" } });
});
afterEach(async () => { await db.cleanup(); });
const state = async (id: string) => (await db.prisma.runtimeInstruction.findUniqueOrThrow({ where: { id } })).state;
const markCleanup = (id: string) => db.prisma.runtimeMetadataEvent.create({ data: { ...CLEANUP_MARKER, runtimeSessionId: "one", key: id, value: "{}" } });
const removed = ["compute-offer:lease", "configuration-repair:operation", "runtime-health:observation", "cleanup"];

test.each(removed)("an instruction left by a removed feature (%s) never reaches an agent, and the next message still does", async (id) => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  await queueInstruction(db.prisma, { sessionId: "one", requestId: id, text: "Left over" });
  if (id === "cleanup") await markCleanup(id);
  await queueInstruction(db.prisma, { sessionId: "one", requestId: "message", text: "From the owner" });
  for (let i = 0; i < 100 && await state("message") !== "completed"; i++) {
    await deliverInstructions(db.prisma, runtime);
    await Bun.sleep(5);
  }
  expect(await state("message")).toBe("completed");
  expect(await state(id)).toBe("cancelled");
  expect(runtime.sentMessages.map(({ text }) => text)).toEqual(["From the owner"]);
});

test.each(removed)("a turn of a removed feature (%s) cut off by a crash is not continued", async (id) => {
  const runtime = createFakeAgentRuntime([{ id: "one" }]);
  await db.prisma.runtimeInstruction.create({ data: { id, sessionId: "one", text: "Left over", state: "dispatching" } });
  await db.prisma.runtimeLifecycleEvent.create({ data: { id: "started", runtimeSessionId: "one", requestId: id, phase: "started", occurredAt: new Date() } });
  if (id === "cleanup") await markCleanup(id);
  await recoverCrashedTurns(db.prisma);
  await continueInterruptedTurns(db.prisma, runtime, testConfig());
  await deliverInstructions(db.prisma, runtime);
  await Bun.sleep(20);
  expect(await db.prisma.interruptedTurn.findMany()).toMatchObject([{ state: "dismissed" }]);
  expect(await state(id)).toBe("cancelled");
  expect(runtime.sentMessages).toEqual([]);
});
