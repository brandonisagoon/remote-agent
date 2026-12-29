import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ServerConfig } from "../../../../lib/config.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { SharedTurns, type SharedUpdate } from "../../acp/shared-turns.ts";
import { createApp } from "../../app.ts";
import { createAcpxSessionRuntime } from "../../transports/acpx/session-runtime.ts";
import { startInstructionDelivery } from "../sessions/inbox.ts";
import { startRuntimeEventProjection } from "../sessions/runtime-events/projection.ts";
import { startDeltaThreadWatchers } from "./thread-watcher.ts";

/** The server's real parts, acpx and delta-acp. Only the Delta CLI and Linear's API are fake. */
const FAKE_DELTA = path.resolve(import.meta.dir, "../../../../test-support/fake-delta.ts");
const VARIABLES = ["DELTA_CLI", "FAKE_DELTA_DIR"] as const;
const LIMIT = 30_000;

let root: string;
let fake: string;
let db: TestDatabase;
let config: ServerConfig;
let runtime: AgentSessionRuntime;
let stop: () => Promise<void>;
/** What open clients are sent, by turn. */
let shown: SharedUpdate[];
let environment: Array<string | undefined>;
let linear: { comments: Map<string, string>; down: boolean; mock: { mockRestore(): void } };

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "thread-watcher-")));
  fake = path.join(root, "fake");
  for (const name of ["fake", "project", "second"]) mkdirSync(path.join(root, name));
  for (const name of ["project", "second"]) Bun.spawnSync(["git", "init", "-q", "-b", "fix"], { cwd: path.join(root, name) });
  environment = VARIABLES.map((name) => process.env[name]);
  process.env.DELTA_CLI = FAKE_DELTA;
  process.env.FAKE_DELTA_DIR = fake;
  db = await createTestDatabase();
  config = testConfig({ installRoot: root, acpxStateDir: path.join(root, "acpx") });
  config.repository = { ...config.repository, root, worktreeRoot: root };
  config.repositories = { [config.repository.id]: config.repository };
  linear = fakeLinear();
  start();
});

afterEach(async () => {
  await stop();
  linear.mock.mockRestore();
  await db.cleanup();
  VARIABLES.forEach((name, index) => {
    if (environment[index] === undefined) delete process.env[name];
    else process.env[name] = environment[index];
  });
  rmSync(root, { recursive: true, force: true });
});

function start() {
  runtime = createAcpxSessionRuntime(db.prisma, config);
  const shared = new SharedTurns(db.prisma, runtime);
  shown = [];
  shared.subscribe((update) => shown.push(update));
  const stops = [
    startDeltaThreadWatchers({ prisma: db.prisma, config, runtime, shared }),
    startInstructionDelivery(db.prisma, runtime, config),
    startRuntimeEventProjection({ prisma: db.prisma, config, runtime }),
  ];
  stop = async () => {
    for (const each of stops) await each();
    await runtime.shutdown();
  };
}

function fakeLinear() {
  const comments = new Map<string, string>();
  const state = { id: "started", name: "On Course", type: "started" };
  const issue = { id: "issue", identifier: "ART-1", title: "Bug", description: "", state, team: { id: "team", key: "ART", states: { nodes: [state] } }, labels: { nodes: [] } };
  const mock = spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init: RequestInit) => {
    if (linear.down) throw new Error("offline");
    const { query, variables } = JSON.parse(String(init.body));
    if (!query.includes("commentCreate")) return Response.json({ data: { issue } });
    comments.set(variables.input.id, variables.input.body);
    return Response.json({ data: { commentCreate: { success: true, comment: { id: variables.input.id } } } });
  }) as unknown as typeof fetch);
  return { comments, down: false, mock };
}

const link = async (folder = "project") => {
  const response = await createApp({ config, prisma: db.prisma, agentRuntime: runtime }).request("/api/sessions/link", {
    method: "POST",
    headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ issue: "ART-1", provider: "delta", nativeSessionId: "main-thread", worktreePath: path.join(root, folder), branch: "fix", machine: config.machine }),
  });
  return { status: response.status, ...((await response.json()) as { sessionId: string }) };
};
const emit = (...events: object[]) => appendFileSync(path.join(fake, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
const item = (id: string, kind: string, text: string, turn_id: string | null = null) =>
  ({ type: "item", item: { id, kind, turn_id, created_at: Date.now(), content: { text } } });
const running = (turn_id: string) => ({ type: "turn", state: "running", turn_id });
const idle = { type: "turn", state: "idle", turn_id: null };
/** Someone types in the Delta app, and the agent starts to answer. */
const typed = (turn: string, text: string) => emit(item(`${turn}-user`, "user_message", text), running(turn), item(`${turn}-1`, "agent_message", "Looking…", turn));
const answered = (turn: string, text: string) => emit(item(`${turn}-2`, "agent_message", text, turn), idle);

async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const status = async (id: string) => (await runtime.getSession(id))?.status;
const has = (id: string, wanted: string) => until(async () => (await status(id)) === wanted, `the session to be ${wanted}`);
const posted = (count: number) => until(() => linear.comments.size >= count, `${count} comments`);
const commands = (name: string) => readFileSync(path.join(fake, "calls.jsonl"), "utf8").trim().split("\n")
  .map((line) => (JSON.parse(line).args as string[]).join(" ")).filter((args) => args.startsWith(name));
const texts = () => shown.map(({ first, update }) => [first ? "asked" : "answered", "content" in update && update.content && "text" in update.content ? update.content.text : update.sessionUpdate]);
/** Long enough for anything unwanted to have happened. */
const quiet = () => Bun.sleep(2_500);

test("a turn from the Delta app is posted once, and a comment that arrives during it is answered after", async () => {
  emit(item("old-user", "user_message", "old question"), item("old", "agent_message", "old answer", "old"));
  await Bun.sleep(5);
  const { sessionId } = await link();
  typed("a", "Fix the\nflaky test");
  await has(sessionId, "active");
  await runtime.enqueue({ sessionId, text: "a comment", requestId: "comment" });
  await quiet();
  expect(commands("thread send")).toEqual([]);
  expect(linear.comments.size).toBe(0);

  emit({ type: "item", item: { id: "tool", kind: "tool_call", turn_id: "a", content: { title: "bun test" } } }, item("a-2", "agent_message", "Fix", "a"));
  emit({ type: "item.append", id: "a-2", text: "ed it." }, idle);
  await until(() => readFileSync(path.join(fake, "events.jsonl"), "utf8").includes('"sent-1"'), "the comment to be sent");
  emit(running("b"), item("b-1", "agent_message", "Answer to the comment", "b"), idle);
  await until(async () => (await db.prisma.runtimeInstruction.findUnique({ where: { id: "comment" } }))?.state === "completed", "the comment's answer");
  expect(await runtime.output(sessionId)).toBe("Answer to the comment");

  await quiet();
  expect([...linear.comments.values()]).toEqual(["> **Asked in Delta:** Fix the flaky test\n\nFixed it."]);
  expect(commands("thread send")).toHaveLength(1);
  expect(await status(sessionId)).toBe("idle");
  const turns = await db.prisma.runtimeLifecycleEvent.findMany({ orderBy: { sequence: "asc" } });
  expect(turns.map(({ requestId, phase }) => [requestId.split(":")[0], phase])).toEqual([["delta-app", "started"], ["delta-app", "completed"], ["comment", "started"], ["comment", "completed"]]);
}, LIMIT);

test("open clients see a turn from the Delta app and one from a comment as they happen", async () => {
  emit(item("old-user", "user_message", "old question"), item("old", "agent_message", "old answer", "old"));
  await Bun.sleep(5);
  const { sessionId } = await link();
  typed("a", "Fix it");
  await until(() => shown.length === 2, "the start of the turn");
  expect(texts()).toEqual([["asked", "Fix it"], ["answered", "Looking…"]]);

  emit(item("a-2", "agent_message", "Fix", "a"));
  await until(() => shown.length === 3, "the next message");
  emit({ type: "item.append", id: "a-2", text: "ed it." }, idle);
  await has(sessionId, "idle");
  expect(texts().slice(2).map(([, text]) => text).join("")).toBe("\n\nFixed it.");

  shown.length = 0;
  await runtime.enqueue({ sessionId, text: "a comment", requestId: "comment" });
  await until(() => readFileSync(path.join(fake, "events.jsonl"), "utf8").includes('"sent-1"'), "the comment to be sent");
  emit(running("b"), item("b-1", "agent_message", "Answer to the comment", "b"), idle);
  await until(() => texts().some(([, text]) => text === "Answer to the comment"), "the comment's answer");
  await quiet();
  expect(texts().filter(([, text]) => !String(text).includes("_update"))).toEqual([["asked", "a comment"], ["answered", "Answer to the comment"]]);
}, LIMIT);

test("a restart during a turn from the Delta app posts its reply once", async () => {
  const { sessionId } = await link();
  typed("a", "First");
  await has(sessionId, "active");
  await stop();
  answered("a", "One");
  // This one starts and ends while the server is down.
  typed("b", "Second");
  answered("b", "Two");
  linear.down = true;
  start();
  await has(sessionId, "idle");
  await quiet();
  linear.down = false;
  await posted(2);

  await stop();
  start();
  await quiet();
  expect([...linear.comments.values()]).toEqual(["> **Asked in Delta:** First\n\nOne", "> **Asked in Delta:** Second\n\nTwo"]);
  expect(await db.prisma.interruptedTurn.count()).toBe(0);
  expect(commands("thread send")).toEqual([]);
}, LIMIT);

test("a session isn't left busy while Delta is closed, and its turn is still posted later", async () => {
  const { sessionId } = await link();
  typed("a", "Question");
  await has(sessionId, "active");
  writeFileSync(path.join(fake, "closed"), "");
  await has(sessionId, "idle");
  rmSync(path.join(fake, "closed"));
  await has(sessionId, "active");
  answered("a", "Answer");
  await posted(1);
  await has(sessionId, "idle");
}, LIMIT);

test("messages from other agents, and turns without a message, aren't posted", async () => {
  await link();
  emit(item("agent", "cross_agent_message", "hello"), running("a"), item("a-1", "agent_message", "Hello, agent", "a"), idle);
  await Bun.sleep(500);
  emit(running("b"), item("b-1", "agent_message", "The build finished", "b"), idle);
  await quiet();
  expect(linear.comments.size).toBe(0);
  expect(await db.prisma.runtimeLifecycleEvent.count()).toBe(0);
}, LIMIT);

test("a message typed during a turn doesn't get the next turn's answer", async () => {
  await link();
  typed("a", "Question");
  emit(item("steer", "user_message", "and hurry"));
  answered("a", "Answer");
  await posted(1);
  emit(running("b"), item("b-1", "agent_message", "The build finished", "b"), idle);
  await quiet();
  expect([...linear.comments.values()]).toEqual(["> **Asked in Delta:** Question\n\nAnswer"]);
}, LIMIT);

test("a turn from the Delta app can move its session, and closing the session leaves the turn and stops the watcher", async () => {
  const { sessionId } = await link();
  typed("a", "Question");
  await has(sessionId, "active");
  expect(await link("second")).toMatchObject({ status: 200, sessionId });

  const watcher = Number(readFileSync(path.join(fake, "watch.pid"), "utf8"));
  const app = createApp({ config, prisma: db.prisma, agentRuntime: runtime });
  expect((await app.request(`/api/sessions/${sessionId}/close`, { method: "POST", headers: { authorization: `Bearer ${config.apiKey}` } })).status).toBe(200);
  await until(() => {
    try { process.kill(watcher, 0); return false; } catch { return true; }
  }, "the watcher to stop");
  const watches = commands("thread watch").length;
  answered("a", "Answer");
  await quiet();
  expect(commands("thread watch")).toHaveLength(watches);
  expect(commands("thread stop")).toEqual([]);
  expect(linear.comments.size).toBe(0);
  // No agent was started for the session just to close it.
  expect(existsSync(path.join(root, "acpx", "sessions"))).toBe(false);
}, LIMIT);
