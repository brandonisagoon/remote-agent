import { afterEach, beforeEach, expect, test } from "bun:test";

import { createFakeAgentRuntime } from "../../../test-support/agent-runtime.ts";
import { createTestDatabase } from "../../../test-support/db.ts";
import type { AgentRuntimeEvent } from "../../../types/runtime/index.ts";
import { beginRuntimeSession } from "../services/sessions/runtime-registry.ts";
import { missingText, TurnFollower, type Received } from "./turn-follower.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => { database = await createTestDatabase(); });
afterEach(() => database.cleanup());

async function fixture() {
  const { prisma } = database;
  const { id: sessionId } = await beginRuntimeSession(prisma, { sessionKey: "one", agent: "codex", cwd: "/tmp/repo", repositoryId: "test-repository", machineId: "macbook-air" });
  const runtime = createFakeAgentRuntime();
  let emit!: (event: AgentRuntimeEvent) => void;
  runtime.subscribeAll = (listener) => { emit = (event) => void listener(event); return () => true; };
  let running: string | null = "turn";
  runtime.observeSessionActivity = () => running ? { state: "executing", observedAt: 0, requestId: running } : { state: "unknown", observedAt: 0 };
  const turns = new TurnFollower(prisma, runtime);
  let text = "";
  const cancel = new AbortController();
  return {
    prisma, runtime, sessionId, cancel,
    text: () => text,
    say: (index: number, words: string) => emit({ kind: "update", id: `turn:${index}`, sessionId, requestId: "turn", createdAt: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } } }),
    async finish() {
      await prisma.runtimeLifecycleEvent.create({ data: { id: "end", runtimeSessionId: sessionId, requestId: "turn", phase: "completed", occurredAt: new Date() } });
      running = null;
      emit({ kind: "turn", id: "end", phase: "completed", sessionId, requestId: "turn", createdAt: 0 });
    },
    neverSent: () => { running = null; },
    follow: (received: Received) => turns.follow({ sessionId, requestId: "turn", prompt: "go", received, cancelled: cancel.signal, closed: new AbortController().signal,
      onElicitation: async () => ({ action: "cancel" }),
      onUpdate: async ({ update }) => { if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text; } }),
  };
}

test("a turn that's still running goes on from the client's last update", async () => {
  const f = await fixture();
  f.say(0, "One ");
  f.say(1, "two ");
  f.say(2, "three ");
  const result = f.follow({ turnId: "turn", index: 1, text: "One two " });
  await Bun.sleep(50);
  f.say(3, "four");
  await f.finish();
  expect(await result).toMatchObject({ status: "completed" });
  expect(f.text()).toBe("three four");
});

test("a turn that ended while the client was away sends the rest", async () => {
  const f = await fixture();
  f.say(0, "One ");
  f.say(1, "two");
  await f.finish();
  expect(await f.follow({ turnId: null, index: -1, text: "" })).toMatchObject({ status: "completed" });
  expect(f.text()).toBe("One two");
});

test("a turn that the last server finished sends the rest from the saved conversation", async () => {
  const f = await fixture();
  f.runtime.history = async () => [{ role: "user", text: "go" }, { role: "agent", text: "One two" }] as Awaited<ReturnType<typeof f.runtime.history>>;
  await f.finish();
  expect(await f.follow({ turnId: "turn", index: 0, text: "One" })).toMatchObject({ status: "completed" });
  expect(f.text()).toBe(" two");
});

test("a prompt that never arrived is left to be sent", async () => {
  const f = await fixture();
  f.neverSent();
  expect(await f.follow({ turnId: null, index: -1, text: "" })).toEqual({ sendAs: "turn" });
});

test("a running turn can be cancelled by a client that came back", async () => {
  const f = await fixture();
  const result = f.follow({ turnId: null, index: -1, text: "" });
  f.cancel.abort();
  while (!f.runtime.cancelledSessionIds.length) await Bun.sleep(10);
  await f.finish();
  await result;
  expect(f.runtime.cancelledSessionIds).toEqual([f.sessionId]);
});

test("missing text ignores spacing, and is nothing when the texts differ", () => {
  expect(missingText("One\n\ntwo three", "One two")).toBe(" three");
  expect(missingText("One two", "One two")).toBe("");
  expect(missingText("One two", "")).toBe("One two");
  expect(missingText("Other text", "One")).toBe("");
});
