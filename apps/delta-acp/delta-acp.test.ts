import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as acp from "@agentclientprotocol/sdk";

import { DeltaCli } from "./delta-cli.ts";

const MAIN = path.join(import.meta.dir, "main.ts");
const FAKE_DELTA = path.join(import.meta.dir, "../../test-support/fake-delta.ts");

let root: string;
let fake: string;
let stateDir: string;
let project: string;
let clients: { kill: () => Promise<void> }[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "delta-acp-")));
  fake = path.join(root, "fake");
  stateDir = path.join(root, "state");
  project = path.join(root, "env", "project");
  mkdirSync(fake);
  mkdirSync(project, { recursive: true });
  clients = [];
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.kill()));
  rmSync(root, { recursive: true, force: true });
});

function start(deltaCli = FAKE_DELTA, environment = {}) {
  const child = Bun.spawn(["bun", MAIN, "--delta-cli", deltaCli, "--state-dir", stateDir], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, REMOTE_AGENT_SESSION_ID: undefined, FAKE_DELTA_DIR: fake, DELTA_CURRENT_THREAD_ID: "someone-elses-thread", ...environment },
  });
  const updates: acp.SessionUpdate[] = [];
  const connection = acp
    .client({ name: "test" })
    .onNotification("session/update", ({ params }) => void updates.push(params.update))
    .connect(
      acp.ndJsonStream(
        new WritableStream({ write: (chunk) => void (child.stdin.write(chunk), child.stdin.flush()) }),
        child.stdout as unknown as ReadableStream<Uint8Array>,
      ),
    );
  const { request, notify } = {
    request: connection.agent.request.bind(connection.agent),
    notify: connection.agent.notify.bind(connection.agent),
  };
  const client = {
    updates,
    initialize: () => request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }),
    newSession: async (cwd = project) => (await request("session/new", { cwd, mcpServers: [] })).sessionId,
    adopt: async (thread: string) => {
      const child = Bun.spawn(["bun", MAIN, "--delta-cli", deltaCli, "--state-dir", stateDir, "--adopt", thread, "--cwd", project], {
        stdout: "pipe", env: { ...process.env, FAKE_DELTA_DIR: fake },
      });
      return JSON.parse(await new Response(child.stdout).text()) as { sessionId: string; threadId: string; error?: { code: string; message: string } };
    },
    load: (sessionId: string) => request("session/load", { sessionId, cwd: project, mcpServers: [] }),
    resume: (sessionId: string, cwd = project) => request("session/resume", { sessionId, cwd }),
    prompt: (sessionId: string, text: string) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    cancel: (sessionId: string) => notify("session/cancel", { sessionId }),
    text: (kind = "agent_message_chunk") =>
      updates.map((update) => (update.sessionUpdate === kind && "content" in update ? (update.content as { text: string }).text : "")).join(""),
    kill: async () => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
  clients.push(client);
  return client;
}

const emit = (...events: object[]) =>
  appendFileSync(path.join(fake, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
const running = { type: "turn", state: "running", turn_id: "t" };
const idle = { type: "turn", state: "idle", turn_id: null };
const item = (id: string, kind: string, content: object) => ({ type: "item", item: { id, kind, content } });
const says = (id: string, text: string) => item(id, "agent_message", { text });
const append = (id: string, text: string) => ({ type: "item.append", id, text });

const calls = (command: string): { args: string[]; stdin: string }[] => {
  const file = path.join(fake, "calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((call) => call.args.join(" ").startsWith(command));
};
const state = () => JSON.parse(readFileSync(path.join(stateDir, readdirSync(stateDir).find((name) => name.endsWith(".json"))!), "utf8"));

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
/** The nth message we sent is in the thread, so what the test emits next answers it. */
const sent = (count = 1) =>
  until(() => existsSync(path.join(fake, "events.jsonl")) && readFileSync(path.join(fake, "events.jsonl"), "utf8").includes(`"sent-${count}"`), `message ${count}`);

async function answer(client: ReturnType<typeof start>, sessionId: string, count: number, text: string) {
  const reply = client.prompt(sessionId, `question ${count}`);
  await sent(count);
  emit(running, says(`answer-${count}`, text), idle);
  return reply;
}

describe("a conversation", () => {
  test("creates one thread, streams text and tool calls, then continues in the same thread", async () => {
    const client = start();
    expect((await client.initialize()).agentCapabilities?.loadSession).toBe(true);
    const sessionId = await client.newSession();
    expect(calls("thread create")).toEqual([]);

    const reply = client.prompt(sessionId, "Fix the bug\nplease");
    await sent();
    const tool = (status: string, extra = {}) =>
      item("tool", "tool_call", {
        toolCallId: "call-1", name: "terminal", kind: "execute", status,
        content: [{ type: "terminal", terminalId: "x" }], rawInput: { command: "ls" }, ...extra,
      });
    emit(
      running,
      item("thought", "agent_thought", { text: "hmm" }),
      tool("pending"),
      tool("completed", { title: "ls", rawOutput: "README" }),
      says("a", "Do"),
      append("a", "ne"),
      idle,
      // Delta repeats the finished item, sometimes after the turn has ended.
      says("a", "Done."),
    );
    expect(await reply).toMatchObject({ stopReason: "end_turn", _meta: { delta: { threadId: "main-thread" } } });

    expect(client.text()).toBe("Done.");
    expect(client.text("agent_thought_chunk")).toBe("hmm");
    expect(client.updates.filter((update) => update.sessionUpdate.startsWith("tool_call"))).toMatchObject([
      { sessionUpdate: "tool_call", toolCallId: "call-1", title: "terminal", status: "pending", content: [] },
      { sessionUpdate: "tool_call_update", toolCallId: "call-1", title: "ls", status: "completed", rawOutput: "README" },
    ]);
    expect(client.text("user_message_chunk")).toBe("");

    await answer(client, sessionId, 2, " Again.");
    expect(client.text()).toBe("Done. Again.");
    expect(calls("thread create").map((call) => call.args[2])).toEqual(["--title=Fix the bug", "--source"]);
    // Without these, the thread stays on this computer and its link opens nowhere else.
    for (const { args } of calls("thread create")) expect(args.slice(-4)).toEqual(["--organization", "org_mine", "--visibility", "private"]);
    expect(calls("thread send").map((call) => call.args)).toEqual(Array(2).fill(["thread", "send", "main-thread", "--from", "sender-thread"]));
    expect(calls("thread send").map((call) => call.stdin)).toEqual(["Fix the bug\nplease", "question 2"]);
    // Only the sender leaves the sidebar.
    expect(calls("thread archive").map((call) => call.args)).toEqual([["thread", "archive", "sender-thread"]]);
    expect(state()).toMatchObject({ threadId: "main-thread", senderThreadId: "sender-thread", sentItemIds: ["sent-1", "sent-2"], turnRunning: false });
  });

  test("starts watching before it sends", async () => {
    const client = start();
    await answer(client, await client.newSession(), 1, "hi");
    const order = calls("thread").map((call) => call.args[1]);
    expect(order.indexOf("watch")).toBeLessThan(order.indexOf("send"));
  });

  test("restarts a watch that dies, without losing or repeating text", async () => {
    const client = start();
    const reply = client.prompt(await client.newSession(), "go");
    await sent();
    emit(running, says("a", "one "));
    await until(() => client.text() === "one ", "the first text");
    process.kill(Number(readFileSync(path.join(fake, "watch.pid"), "utf8")), "SIGKILL");
    emit(append("a", "two "), says("b", "three"), idle);
    expect((await reply).stopReason).toBe("end_turn");
    expect(client.text()).toBe("one two three");
  });
});

describe("killed mid-turn", () => {
  async function killMidTurn() {
    const first = start();
    const sessionId = await first.newSession();
    first.prompt(sessionId, "go").catch(() => {});
    await sent();
    emit(running, says("a", "one "));
    await until(() => first.text() === "one ", "the first text");
    await first.kill();
    emit(append("a", "two "));
    return sessionId;
  }

  test("session/resume sends only what the client hasn't had", async () => {
    const sessionId = await killMidTurn();
    const second = start();
    await second.resume(sessionId);
    emit(append("a", "three"), says("a", "one two three"), idle);
    await until(() => second.text().endsWith("three"), "the rest");
    expect(second.text()).toBe("two three");
    expect(second.text("user_message_chunk")).toBe("");
    await answer(second, sessionId, 2, "!");
    expect(second.text()).toBe("two three!");
  });

  test("session/load replays the whole conversation once, then carries on", async () => {
    const sessionId = await killMidTurn();
    const second = start();
    await second.load(sessionId);
    expect(second.text("user_message_chunk")).toBe("go");
    expect(second.text()).toBe("one two ");
    emit(append("a", "three"), idle);
    await until(() => second.text().endsWith("three"), "the rest");
    expect(second.text()).toBe("one two three");
  });

  test("/reattach returns the whole answer once, without sending anything", async () => {
    const sessionId = await killMidTurn();
    const second = start(FAKE_DELTA, { REMOTE_AGENT_SESSION_ID: "session" });
    await second.resume(sessionId);
    expect(second.updates).toEqual([]);
    const reply = second.prompt(sessionId, "/reattach");
    await until(() => second.text() === "one two ", "what it had said");
    emit(append("a", "three"), idle);
    expect((await reply).stopReason).toBe("end_turn");
    expect(second.text()).toBe("one two three");

    // It also works when the turn is already over.
    expect((await second.prompt(sessionId, "/reattach")).stopReason).toBe("end_turn");
    expect(second.text()).toBe("one two threeone two three");
    expect(calls("thread send")).toHaveLength(1);
    await answer(second, sessionId, 2, "!");
    expect(second.text().endsWith("three!")).toBe(true);
  });

  test("/reattach returns only its own turn when the thread has moved on", async () => {
    const client = start();
    const { sessionId } = await client.adopt("main-thread");
    await client.resume(sessionId);
    const turn = (id: string, event: { item: object }) => ({ ...event, item: { ...event.item, turn_id: id } });
    client.prompt(sessionId, "from Linear").catch(() => {});
    await sent();
    emit(running, turn("t", says("a", "our answer")));
    await until(() => client.text() === "our answer", "the turn");
    client.kill();

    const next = { ...running, turn_id: "next" };
    emit(idle, item("theirs", "user_message", { text: "private question" }), next, turn("next", says("b", "private answer")));
    const second = start(FAKE_DELTA, { REMOTE_AGENT_SESSION_ID: "session" });
    await second.resume(sessionId);
    // Answers although the owner's turn is still running.
    expect((await second.prompt(sessionId, "/reattach")).stopReason).toBe("end_turn");
    emit(append("b", " continued"), idle);
    await Bun.sleep(300);
    expect(second.text()).toBe("our answer");
  });

  test("/reattach fails if the last message never reached Delta", async () => {
    const client = start();
    await expect(client.prompt(await client.newSession(), "/reattach")).rejects.toThrow("the last message didn't reach Delta");
  });

  test("the turn can still be cancelled", async () => {
    const sessionId = await killMidTurn();
    const second = start();
    await second.resume(sessionId);
    await second.cancel(sessionId);
    await until(() => calls("thread stop").length === 1, "thread stop");
  });
});

describe("cancel", () => {
  test("stops the turn and answers `cancelled`", async () => {
    const client = start();
    const sessionId = await client.newSession();
    const reply = client.prompt(sessionId, "sleep");
    await sent();
    emit(running, says("a", "sleeping"));
    await until(() => client.text() === "sleeping", "the turn");
    await client.cancel(sessionId);
    expect((await reply).stopReason).toBe("cancelled");
    expect(calls("thread stop")).toHaveLength(1);
    await answer(client, sessionId, 2, " awake");
    expect(client.text()).toBe("sleeping awake");
  });

  test("works before the turn has started", async () => {
    const client = start();
    const sessionId = await client.newSession();
    const reply = client.prompt(sessionId, "sleep");
    await sent();
    await client.cancel(sessionId);
    await until(() => calls("thread stop").length > 0, "the first stop");
    emit(running);
    expect((await reply).stopReason).toBe("cancelled");
  });

  test("leaves a turn started in the Delta app alone", async () => {
    const client = start();
    const sessionId = await client.newSession();
    await answer(client, sessionId, 1, "hi");
    emit(item("app", "user_message", { text: "from the app" }), running, says("b", "working"));
    await until(() => client.text().endsWith("working"), "the app's turn");
    await client.cancel(sessionId);
    await Bun.sleep(300);
    expect(calls("thread stop")).toEqual([]);
  });
});

test("a message from the Delta app during a turn is shown and isn't recorded as ours", async () => {
  const client = start();
  const reply = client.prompt(await client.newSession(), "go");
  await sent();
  emit(running, says("a", "one "), item("app", "user_message", { text: "also this" }), says("b", "two"), idle);
  expect((await reply).stopReason).toBe("end_turn");
  expect(client.text()).toBe("one two");
  expect(client.text("user_message_chunk")).toBe("also this");
  expect(state().sentItemIds).toEqual(["sent-1"]);
});

test("a prompt waits for the Delta app's turn to end, and only its own answer is sent", async () => {
  const client = start();
  const sessionId = await client.newSession();
  await answer(client, sessionId, 1, "hi");
  emit(item("app", "user_message", { text: "from the app" }), running);
  await until(() => client.text("user_message_chunk") === "from the app", "the app's message");
  const reply = client.prompt(sessionId, "me too");
  await Bun.sleep(500); // The prompt has to arrive first.
  emit(says("b", " theirs"));
  await Bun.sleep(400);
  expect(calls("thread send")).toHaveLength(1);
  emit(idle);
  await sent(2);
  emit(running, says("c", " ours"), idle);
  expect((await reply).stopReason).toBe("end_turn");
  expect(client.text()).toBe("hi ours");
});

test("cancelling a waiting prompt sends nothing and leaves the Delta app's turn alone", async () => {
  const client = start();
  const sessionId = await client.newSession();
  await answer(client, sessionId, 1, "hi");
  emit(item("app", "user_message", { text: "from the app" }), running);
  await until(() => client.text("user_message_chunk") === "from the app", "the app's message");
  const reply = client.prompt(sessionId, "me too");
  await Bun.sleep(300);
  await client.cancel(sessionId);
  expect((await reply).stopReason).toBe("cancelled");
  expect(calls("thread send")).toHaveLength(1);
  expect(calls("thread stop")).toEqual([]);
});

describe("adopting a thread that already exists", () => {
  const old = [item("old-user", "user_message", { text: "old question" }), running, says("old", "old answer")];

  test("only reads it, then answers in it without repeating what was there", async () => {
    emit(...old, idle);
    const client = start();
    const { sessionId, threadId } = await client.adopt("main-thread");
    expect(threadId).toBe("main-thread");
    expect(calls("thread").map(({ args }) => args[1])).toEqual(["watch"]);

    // The owner carries on before our first message.
    emit(running, says("later", "later answer"), idle);
    await client.resume(sessionId);
    await answer(client, sessionId, 1, "new answer");
    expect(client.text()).toBe("new answer");
    expect(client.text("user_message_chunk")).toBe("");
    expect(state().delivered).toMatchObject({ "old-user": 12, old: 10, later: 12 });
    expect(calls("thread create").every(({ args }) => args.includes("--source"))).toBe(true);
    expect(calls("worktree")).toEqual([]);

    // Nor does a restart repeat what was said while we were stopped.
    await client.kill();
    emit(running, says("away", "said while away"), idle);
    const second = start();
    await second.resume(sessionId);
    await answer(second, sessionId, 2, "second answer");
    expect(second.text()).toBe("second answer");
  });

  test("waits when its owner is in the middle of a turn", async () => {
    emit(...old);
    const client = start();
    const { sessionId } = await client.adopt("main-thread");
    await client.resume(sessionId);
    const reply = client.prompt(sessionId, "from Linear");
    emit(append("old", " continued"));
    await Bun.sleep(400);
    expect(calls("thread send")).toEqual([]);
    emit(idle);
    await sent();
    emit(running, says("new", "new answer"), idle);
    await reply;
    expect(client.text()).toBe("new answer");
  });

  test("session/load still gives the whole conversation", async () => {
    emit(...old, idle);
    const client = start();
    await client.load((await client.adopt("main-thread")).sessionId);
    expect(client.text("user_message_chunk") + client.text()).toBe("old questionold answer");
  });

  test("resuming in another folder moves the session there", async () => {
    const client = start();
    const { sessionId } = await client.adopt("main-thread");
    await client.resume(sessionId, path.join(root, "env"));
    expect(state().cwd).toBe(path.join(root, "env"));
  });

  test("says when the thread isn't there or Delta is signed out", async () => {
    expect((await start().adopt("no-thread")).error).toMatchObject({ code: "thread_not_found", message: expect.stringContaining("Couldn't open Delta thread no-thread") });
    writeFileSync(path.join(fake, "signed-out"), "");
    expect((await start().adopt("main-thread")).error).toMatchObject({ code: "authentication_required" });
    expect(existsSync(stateDir)).toBe(false);
  });
});

describe("Delta unavailable", () => {
  test("not installed", async () => {
    await expect(start("/nowhere/delta").initialize()).rejects.toThrow("Couldn't run Delta (/nowhere/delta)");
  });

  test("signed out", async () => {
    writeFileSync(path.join(fake, "signed-out"), "");
    await expect(start().initialize()).rejects.toThrow("Delta is signed out");
  });

  test("not responding", async () => {
    const hanging = path.join(root, "hanging-delta");
    writeFileSync(hanging, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const delta = new DeltaCli(hanging, { commandMs: 200, watchReadyMs: 200 });
    await expect(delta.checkReady()).rejects.toThrow("Delta didn't answer `delta auth status`");
    await expect(delta.watch("main-thread", new AbortController().signal).next()).rejects.toThrow("Delta didn't respond");
  });

  test("closed before a prompt", async () => {
    const client = start();
    const sessionId = await client.newSession();
    writeFileSync(path.join(fake, "closed"), "");
    await expect(client.prompt(sessionId, "go")).rejects.toThrow("could not reach the Delta app");
  });

  test("closed during a turn, then opened again", async () => {
    const client = start();
    const sessionId = await client.newSession();
    const reply = client.prompt(sessionId, "go");
    await sent();
    emit(running, says("a", "one "));
    await until(() => client.text() === "one ", "the turn");
    writeFileSync(path.join(fake, "closed"), "");
    await expect(reply).rejects.toThrow("could not reach the Delta app");
    rmSync(path.join(fake, "closed"));
    emit(idle);
    await answer(client, sessionId, 2, "two");
    expect(client.text()).toBe("one two");
  }, 20_000);
});

describe("worktrees", () => {
  test("an env's worktrees are mounted by its own script, then attached", async () => {
    writeFileSync(
      path.join(root, "env", "env.json"),
      JSON.stringify({ repos: [{ name: "project", reference: "wt-1#t=a" }, { name: "web", reference: "wt-2#t=b" }] }),
    );
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { "workspace:mount": "pwd > ../mounted" } }));
    const client = start();
    await answer(client, await client.newSession(), 1, "hi");
    expect(readFileSync(path.join(root, "env", "mounted"), "utf8").trim()).toBe(project);
    expect(calls("worktree").map((call) => call.args)).toEqual([
      ["worktree", "attach", "wt-1#t=a", "--thread", "main-thread"],
      ["worktree", "attach", "wt-2#t=b", "--thread", "main-thread"],
    ]);
  });

  test("a failed mount stops the prompt before a thread is made", async () => {
    writeFileSync(path.join(root, "env", "env.json"), JSON.stringify({ repos: [] }));
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { "workspace:mount": "echo needs merging; exit 1" } }));
    const client = start();
    await expect(client.prompt(await client.newSession(), "go")).rejects.toThrow("needs merging");
    expect(calls("thread")).toEqual([]);
  });

  test("any other git checkout gets a Delta worktree of its own", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: project });
    const client = start();
    await answer(client, await client.newSession(), 1, "hi");
    expect(calls("worktree").map((call) => call.args)).toEqual([
      ["worktree", "create", "--reuse-checkout", project],
      ["worktree", "attach", "wt-created", "--thread", "main-thread"],
    ]);
  });
});
