import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyPragmas } from "../apps/server/prisma.ts";
import { queueInstruction } from "../apps/server/services/sessions/inbox.ts";
import { isResend } from "../apps/server/services/sessions/turn-ids.ts";
import { AgentHostClient } from "../apps/server/transports/agent-host/client.ts";
import { HostStore } from "../apps/host/store.ts";
import { agentHostFolder, agentHostPointer, agentHostStore, FIRST_AGENT_HOST, type NumberedHostEvent } from "../lib/agent-host.ts";
import type { AgentHostServerInput } from "../test-support/agent-host-server.ts";
import { startAgentHost } from "../test-support/agent-host.ts";
import { createTestDatabase, type TestDatabase } from "../test-support/db.ts";
import { openEditor } from "../test-support/editor.ts";
import { isolatedServer } from "../test-support/isolated-server.ts";

/** Real servers and hosts, stopped and killed while a fake agent is in the middle of a turn. */
const LIMIT = 60_000;
const dies = path.resolve(import.meta.dir, "../test-support/agent-host-dies.ts");
const support = path.resolve(import.meta.dir, "../test-support");
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }, LIMIT);

const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const promptsIn = (directory: string) => lines(path.join(directory, "prompts.jsonl")).map(({ text }) => text as string);
const numbers = (to: number) => Array.from({ length: to }, (_, index) => `${index + 1} `);
const isContinue = expect.stringContaining("The server restarted while you were working");

async function until(condition: () => unknown, what: string | (() => unknown)) {
  for (let i = 0; i < 1_200; i++) {
    if (await condition()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${typeof what === "string" ? what : await what()}`);
}

const facts = (db: TestDatabase) => ({
  state: async (id: string) => (await db.prisma.runtimeInstruction.findUnique({ where: { id } }))?.state,
  phases: async (requestId: string) => (await db.prisma.runtimeLifecycleEvent.findMany({ where: { requestId }, orderBy: { sequence: "asc" } })).map(({ phase }) => phase),
  output: async (requestId: string) => (await db.prisma.runtimeLifecycleEvent.findFirst({ where: { requestId, phase: "completed" } }))?.output,
  queue: (requestId: string, text: string, sessionId = "one") => queueInstruction(db.prisma, { sessionId, requestId, text }),
  hostOf: async (id: string) => (await db.prisma.runtimeSession.findUnique({ where: { id } }))?.hostId,
});

/** A host with small servers that crash where they're told. */
async function smallServers() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "ra-host-")));
  const db = await createTestDatabase();
  await applyPragmas(db.prisma);
  const paths = { installRoot: directory, acpxStateDir: path.join(directory, "acpx") };
  let host = await startAgentHost(paths);
  let server: Bun.Subprocess | undefined;
  const log = path.join(directory, "servers.log");
  const appendTo = openSync(log, "a");
  const kill = async () => {
    server?.kill("SIGKILL");
    await server?.exited;
  };
  cleanups.push(async () => {
    await kill();
    await host.stop();
    await db.cleanup();
    closeSync(appendTo);
    rmSync(directory, { recursive: true, force: true });
  });
  await db.prisma.runtimeSession.create({ data: {
    id: "one", scopeKey: "one", agentCommand: "codex", repositoryId: "test-repository", machineId: "macbook-air", role: "primary", lifecycle: "persistent", cwd: directory, status: "idle",
  } });
  const servers = {
    ...facts(db), db, directory, kill, log,
    prompts: () => promptsIn(directory),
    updates: () => lines(path.join(directory, "updates.jsonl")) as Array<{ id: string; text: string }>,
    serve(crashAt?: AgentHostServerInput["crashAt"]) {
      const input: AgentHostServerInput = { directory, databaseUrl: db.databaseUrl, crashAt };
      server = Bun.spawn([process.execPath, "--no-env-file", path.join(support, "agent-host-server.ts"), JSON.stringify(input)], { stdin: "ignore", stdout: appendTo, stderr: appendTo });
      return server;
    },
    async replaceHost(signal: "SIGTERM" | "SIGKILL", preload?: string) {
      await host.stop(signal);
      host = await startAgentHost({ ...paths, preload });
    },
    hostDied: () => host.exited,
    owner(sessionId = "one") {
      const owners = new Database(path.join(paths.acpxStateDir, "owners.sqlite"), { readonly: true });
      try {
        const row = owners.query("SELECT owner, processes FROM owners WHERE sessionId = ?").get(sessionId) as { owner: string | null; processes: string };
        return { pid: Number.parseInt(row.owner ?? ""), processes: JSON.parse(row.processes) as string[] };
      } finally { owners.close(); }
    },
    /** Starts a second host and makes it the current one, as an update does. The next server uses it. */
    async updateHost() {
      const old = host;
      const next = await startAgentHost({ ...paths, id: "2" });
      const hosts = { old, next };
      cleanups.push(() => Promise.all([hosts.old.stop(), hosts.next.stop()]));
      writeFileSync(agentHostPointer(directory, "current"), "2");
      return {
        hosts,
        /** As launchd would, unless the server has uninstalled it. */
        async killHost(which: "old" | "next") {
          await hosts[which].stop("SIGKILL");
          const id = which === "old" ? FIRST_AGENT_HOST : "2";
          if (!existsSync(agentHostFolder(directory, id))) return;
          hosts[which] = await startAgentHost({ ...paths, id });
        },
        oldIsGone: () => until(() => !existsSync(old.folder), () => `the old host to be removed: ${readFileSync(log, "utf8")}`),
      };
    },
    /** Changes what the host saved while it's down. */
    async editStore(edit: (store: HostStore) => void) {
      await host.stop();
      const store = new HostStore(agentHostStore(host.folder));
      edit(store);
      store.close();
      host = await startAgentHost(paths);
    },
  };
  // Outside this test, a session gets its agent before its first message. This is events 1 to 3.
  servers.serve();
  await servers.queue("hello", "hello");
  await until(async () => await servers.state("hello") === "completed", () => readFileSync(log, "utf8"));
  await kill();
  for (const file of ["prompts.jsonl", "updates.jsonl"]) rmSync(path.join(directory, file));
  return servers;
}
type SmallServers = Awaited<ReturnType<typeof smallServers>>;

/** Nothing lost, nothing repeated. An update may arrive twice, but then it has the same ID. */
async function expectOneWholeTurn({ updates, prompts, phases, output, state, db, log }: SmallServers, to: number) {
  await until(async () => await state("first") === "completed", async () => `the turn to be settled: ${JSON.stringify([
    await db.prisma.runtimeInstruction.findMany(), await db.prisma.interruptedTurn.findMany(), await db.prisma.runtimeSession.findMany({ select: { status: true, recoveryDetail: true } }),
  ])}\n${readFileSync(log, "utf8")}`);
  const text = `count to ${to}`;
  expect(prompts()).toEqual([text]);
  expect([...new Map(updates().map((update) => [update.id, update.text])).values()]).toEqual(numbers(to));
  // A server that died before handing over the message leaves it to be sent with a new turn ID.
  const { executionRequestId } = await db.prisma.runtimeInstruction.findUniqueOrThrow({ where: { id: "first" } });
  expect(await phases(executionRequestId!)).toEqual(["started", "completed"]);
  expect(await output(executionRequestId!)).toBe(numbers(to).join("").trim());
  // One that died between saving the turn's end and settling its message leaves a dismissed row.
  expect((await db.prisma.interruptedTurn.findMany()).filter(({ state, continuationTurnId }) => state !== "dismissed" && !isResend(continuationTurnId))).toEqual([]);
}

test("a server that dies at any step of a turn loses and repeats nothing", async () => {
  // Event 9 is its fifth update.
  await Promise.all((["startTurn", "started", 9, "finished"] as const).map(async (crashAt) => {
    const servers = await smallServers();
    await servers.queue("first", "count to 20");
    await servers.serve(crashAt).exited;
    servers.serve();
    await expectOneWholeTurn(servers, 20);
  }));
}, LIMIT);

test("servers killed again and again at any moment lose and repeat nothing", async () => {
  await Promise.all(Array.from({ length: 4 }, async (_, run) => {
    const servers = await smallServers();
    await servers.queue("first", "count to 200");
    for (let kills = 0; kills < 5; kills++) {
      servers.serve();
      await Bun.sleep(400 + 97 * run + Math.random() * 500);
      await servers.kill();
    }
    servers.serve();
    await expectOneWholeTurn(servers, 200);
  }));
}, LIMIT);

test("a turn whose host dies is continued by the next host", async () => {
  await Promise.all((["SIGKILL", "SIGTERM"] as const).map(async (signal) => {
    const { serve, queue, replaceHost, state, phases, prompts, db } = await smallServers();
    serve();
    await queue("first", "hang on this");
    await until(async () => (await phases("first")).includes("started"), "the turn to start");
    await replaceHost(signal);
    await until(async () => await state("first") === "completed", "the turn to be continued");
    expect(prompts()).toEqual(["hang on this", isContinue]);
    expect(await phases("first")).toEqual(["started"]);
    expect(await db.prisma.interruptedTurn.findMany()).toMatchObject([{ turnId: "first", reason: "crash", state: "continued" }]);
  }));
}, LIMIT);

test("a turn whose host and server both die is continued once", async () => {
  const { serve, kill, queue, replaceHost, state, phases, prompts } = await smallServers();
  serve();
  await queue("first", "hang on this");
  await until(async () => (await phases("first")).includes("started"), "the turn to start");
  await kill();
  await replaceHost("SIGKILL");
  serve();
  await until(async () => await state("first") === "completed", "the turn to be continued");
  expect(prompts()).toEqual(["hang on this", isContinue]);
}, LIMIT);

test.each(["stays", "dies too"])("a message that a host accepted but its agent never got is sent again when the server %s", async (server) => {
  const { serve, kill, queue, replaceHost, hostDied, state, prompts, db } = await smallServers();
  await replaceHost("SIGTERM", dies);
  serve();
  await queue("first", "do this");
  await hostDied();
  if (server === "dies too") await kill();
  await replaceHost("SIGKILL");
  if (server === "dies too") serve();
  await until(async () => await state("first") === "completed", "the message to be sent again");
  expect(prompts()).toEqual(["do this"]);
  const { executionRequestId } = await db.prisma.runtimeInstruction.findUniqueOrThrow({ where: { id: "first" } });
  expect(executionRequestId).toMatch(/^first:retry:.*:resend$/);
  expect((await db.prisma.runtimeLifecycleEvent.findMany({ where: { requestId: executionRequestId!, phase: { not: "started" } } })).map(({ phase }) => phase)).toEqual(["completed"]);
  expect((await db.prisma.runtimeSession.findUniqueOrThrow({ where: { id: "one" } })).status).toBe("idle");
}, LIMIT);

test("a turn isn't continued while a process of the old agent is still alive", async () => {
  const { serve, queue, replaceHost, prompts, state, directory, owner } = await smallServers();
  serve();
  await queue("first", "hang, outlived by a child");
  // The agent and its child, and what that runs.
  await until(() => owner().processes.length > 1, "the child to be saved");
  await replaceHost("SIGKILL");
  await until(() => prompts().length > 1, "the turn to be continued");
  expect(existsSync(path.join(directory, "gone"))).toBe(true);
  await until(async () => await state("first") === "completed", "the continued turn");
  expect(prompts()).toEqual(["hang, outlived by a child", isContinue]);
}, LIMIT);

test("two open turns of one session are both saved", async () => {
  const { editStore, serve, queue, state, phases, db, updates } = await smallServers();
  for (const turnId of ["first", "second"]) {
    await queue(turnId, turnId);
    await db.prisma.runtimeInstruction.update({ where: { id: turnId }, data: { state: "dispatching", executionRequestId: turnId } });
  }
  await editStore((store) => {
    const event = { sessionId: "one", at: Date.now() };
    for (const turnId of ["first", "second"]) {
      store.addTurn(turnId, "one");
      store.addEvent({ ...event, kind: "turnStarted", turnId });
      store.addEvent({ ...event, kind: "update", turnId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turnId } } });
      store.addEvent({ ...event, kind: "turnFinished", turnId, result: { status: "completed", session: { configOptions: [] } } });
    }
  });
  serve();
  await queue("third", "and this");
  await until(async () => await state("third") === "completed", "the message after them");
  for (const turnId of ["first", "second"]) {
    expect(await phases(turnId)).toEqual(["started", "completed"]);
    expect(await state(turnId)).toBe("completed");
  }
  expect(updates().map(({ text }) => text)).toEqual(["first", "second", "done"]);
  await editStore((store) => expect(store.openTurns()).toEqual([]));
}, LIMIT);

test("a host ignores confirmations of another host's events", () => {
  const store = new HostStore(":memory:");
  store.addEvent({ kind: "questionClosed", questionId: "one", sessionId: "one", at: 0 });
  const [{ number, hostId }] = store.eventsAfter(0) as [NumberedHostEvent];
  store.confirm({ hostId: "another", numbers: [number] });
  expect(store.eventsAfter(0)).toHaveLength(1);
  store.confirm({ hostId, numbers: [number] });
  expect(store.eventsAfter(0)).toEqual([]);
  store.close();
});

test("an update moves an idle session at once and a busy one when its turn is over", async () => {
  const { serve, kill, queue, state, updateHost, hostOf, prompts, owner, db, directory, ...servers } = await smallServers();
  await db.prisma.runtimeSession.create({ data: {
    id: "two", scopeKey: "two", agentCommand: "codex", repositoryId: "test-repository", machineId: "macbook-air", role: "primary", lifecycle: "persistent", cwd: directory, status: "idle",
  } });
  serve();
  await queue("idle", "hello", "two");
  await until(async () => await state("idle") === "completed", "the second session's agent");
  await queue("first", "count to 600");
  await until(() => prompts().length === 2, "the long turn");
  // Unlike a server that stops, it leaves the idle agent running.
  await kill();
  const { hosts, oldIsGone } = await updateHost();
  serve();
  await until(async () => await hostOf("two") === "2", "the idle session to move");
  expect(await hostOf("one")).toBe("1");
  expect((await db.prisma.hostInstance.findMany({ orderBy: { id: "asc" } })).map(({ id, state }) => [id, state])).toEqual([["1", "draining"], ["2", "active"]]);
  await queue("moved", "hello again", "two");
  await queue("second", "then this");
  await until(async () => await state("moved") === "completed", "the idle session's next message");
  expect(owner("two").pid).toBe(hosts.next.pid);
  expect(owner("one").pid).toBe(hosts.old.pid);
  expect(await state("first")).toBe("dispatching");

  await until(async () => await state("second") === "completed", () => readFileSync(servers.log, "utf8"));
  expect(prompts()).toEqual(["hello", "count to 600", "hello again", "then this"]);
  expect(await servers.output("first")).toBe(numbers(600).join("").trim());
  expect(await hostOf("one")).toBe("2");
  expect(owner("one").pid).toBe(hosts.next.pid);
  await oldIsGone();
  await hosts.old.exited;
  await until(async () => await db.prisma.hostInstance.count() === 1, "its row to go");
}, LIMIT);

test.each(["closing", "closed", "handedOver"] as const)("a server that dies while a session changes hosts, once it's %s, leaves it with one of them", async (crashAt) => {
  const { serve, queue, state, kill, updateHost, hostOf, prompts, owner, phases } = await smallServers();
  serve();
  await queue("first", "count to 100");
  await until(() => prompts().length === 1, "the turn");
  await kill();
  const { hosts, oldIsGone } = await updateHost();
  const dying = serve(crashAt);
  await queue("second", "sent during the move");
  await dying.exited;
  serve();
  await until(async () => await state("second") === "completed", "the message to be delivered");
  expect(prompts()).toEqual(["count to 100", "sent during the move"]);
  expect(await phases("first")).toEqual(["started", "completed"]);
  expect(await hostOf("one")).toBe("2");
  expect(owner().pid).toBe(hosts.next.pid);
  await oldIsGone();
}, LIMIT);

test("killing the server or either host at any moment of an update loses nothing", async () => {
  await Promise.all((["server", "old", "next"] as const).map(async (which) => {
    const { serve, queue, state, kill, updateHost, hostOf, prompts, owner, log } = await smallServers();
    serve();
    await queue("first", "count to 100");
    await until(() => prompts().length === 1, "the turn");
    await kill();
    const { hosts, killHost, oldIsGone } = await updateHost();
    serve();
    await queue("second", "count to 50");
    // The first turn ends after about a second.
    await Bun.sleep(Math.random() * 2_000);
    if (which === "server") {
      await kill();
      serve();
    } else await killHost(which);
    await until(async () => await state("first") === "completed" && await state("second") === "completed", () => `both turns: ${readFileSync(log, "utf8")}`);
    // A turn whose host died is continued. Nothing is sent twice.
    expect(prompts().filter((text) => text.startsWith("count"))).toEqual(["count to 100", "count to 50"]);
    expect(await hostOf("one")).toBe("2");
    expect(owner().pid).toBe(hosts.next.pid);
    await oldIsGone();
  }));
}, LIMIT);

test("a request that's sent twice is done once, and a second server takes over from the first", async () => {
  const { directory } = await smallServers();
  const folder = path.join(directory, "hosts", "1");
  const first = await AgentHostClient.connect(folder);
  const session = { sessionId: "one", agent: "codex", agentCommands: { codex: [process.execPath, path.join(support, "interruptible-agent.ts"), directory] }, mcpServers: [], askPermission: false } as const;
  const started = await first.startSession({ requestId: "session", cwd: directory, scopeKey: "one", ...session } as never);
  const turn = { requestId: "turn", sessionId: "one", text: "hang", mode: "prompt", askInput: false } as const;
  await first.startTurn(turn);
  const second = await AgentHostClient.connect(folder);
  expect(second.openTurns).toEqual([{ sessionId: "one", turnId: "turn" }]);
  await second.startTurn(turn);
  expect(await second.startSession({ requestId: "session", cwd: directory, scopeKey: "one", ...session } as never)).toEqual(started);
  await until(() => promptsIn(directory).length > 0, "the prompt");
  expect(promptsIn(directory)).toEqual(["hang"]);
  first.close();
  second.close();
}, LIMIT);

/** The whole server, with the setting on. */
async function wholeServer() {
  const server = await isolatedServer();
  cleanups.push(() => server.cleanup());
  const agent = path.join(server.root, "agent");
  mkdirSync(agent);
  const config = JSON.parse(readFileSync(server.configFile, "utf8"));
  config.machine.acpx.agentHost = true;
  config.providers.codex.command = [process.execPath, path.join(support, "interruptible-agent.ts"), agent];
  const save = () => writeFileSync(server.configFile, JSON.stringify(config));
  save();
  const paths = { installRoot: config.machine.installation.root, acpxStateDir: config.machine.acpx.stateDir };
  let host = await startAgentHost(paths);
  cleanups.push(async () => {
    // First, or it waits three seconds for the host.
    await server.stop();
    await host.stop();
  });
  await server.start();
  await server.db.prisma.runtimeSession.create({ data: {
    id: "one", scopeKey: "one", agentCommand: "codex", repositoryId: "fixture", machineId: "isolated-workflow", role: "primary", lifecycle: "persistent", cwd: path.join(server.root, "repo"), status: "idle",
  } });
  return {
    ...facts(server.db), server, config, save, prompts: () => promptsIn(agent),
    stopHost: () => host.stop(),
    hostDied: () => host.exited,
    async startHost(preload?: string) { host = await startAgentHost({ ...paths, preload }); },
  };
}

test("a turn goes on through a restart and a crash, and what was queued behind it waits", async () => {
  const { server, queue, state, phases, output, prompts } = await wholeServer();
  await queue("first", "count to 700");
  await until(async () => (await phases("first")).includes("started"), "the turn to start");
  await queue("second", "then this");
  // Even one that may be merging doesn't hold up a restart.
  await server.db.prisma.runtimeMetadataEvent.create({ data: { runtimeSessionId: "one", action: "workflow-dispatch", key: "first", source: "test", value: JSON.stringify({ state: "Merge" }) } });
  expect(await (await server.request("/api/server/pause", { method: "POST" })).json()).toEqual({ paused: true, waitingFor: [] });

  await replaceServer(server, "restart");
  await Bun.sleep(1_500);
  expect(await state("first")).toBe("dispatching");
  expect(await state("second")).toBe("queued");
  await replaceServer(server, "crash");

  await until(async () => await state("second") === "completed", () => `the queued message\n${server.output.slice(-3000)}`);
  expect(prompts()).toEqual(["count to 700", "then this"]);
  expect(await state("first")).toBe("completed");
  expect(await phases("first")).toEqual(["started", "completed"]);
  expect(await output("first")).toBe(numbers(700).join("").trim());
  expect(await server.db.prisma.interruptedTurn.count()).toBe(0);
}, LIMIT);

test("a question asked while the server is down is answered by the next one", async () => {
  const { server, queue, state, output, prompts } = await wholeServer();
  await queue("first", "count to 1");
  await until(async () => await state("first") === "completed", "the first turn");
  await queue("second", "ask");
  await until(() => prompts().length === 2, "the question");
  await replaceServer(server, "crash");
  await until(async () => await state("second") === "completed", "the answer");
  expect(await output("second")).toBe("told yes");
}, LIMIT);

/** Both ways a server can go away. */
async function replaceServer(server: Awaited<ReturnType<typeof isolatedServer>>, how: "crash" | "restart") {
  if (how === "crash") process.kill(server.pid!, "SIGKILL");
  await server.stop();
  await server.start();
}

test("an editor gets every update once while servers come and go", async () => {
  const { server, prompts } = await wholeServer();
  const { bridge, text, prompt } = await openEditor({ configFile: server.configFile, cwd: path.join(server.root, "repo") });
  cleanups.push(() => bridge.kill());
  const answer = prompt("count to 700");
  await until(() => text() !== "", "the first update");
  await replaceServer(server, "crash");
  await until(() => text().length > 300, "more updates");
  await replaceServer(server, "restart");
  expect((await answer).stopReason).toBe("end_turn");
  expect(text()).toBe(numbers(700).join(""));
  expect(prompts()).toEqual(["count to 700"]);

  // This one ends while there's no server.
  const second = prompt("count to 60");
  await until(() => prompts().length === 2, "the second prompt");
  process.kill(server.pid!, "SIGKILL");
  await server.stop();
  await Bun.sleep(1_500);
  await server.start();
  expect((await second).stopReason).toBe("end_turn");
  expect(text()).toBe([...numbers(700), ...numbers(60)].join(""));
}, LIMIT);

test.each(["stays", "dies too"])("an editor's prompt that a host accepted but its agent never got is sent again when the server %s", async (how) => {
  const { server, prompts, stopHost, startHost, hostDied } = await wholeServer();
  const { bridge, text, prompt } = await openEditor({ configFile: server.configFile, cwd: path.join(server.root, "repo") });
  cleanups.push(() => bridge.kill());
  await stopHost();
  await startHost(dies);
  const answer = prompt("do this");
  await hostDied();
  if (how === "dies too") {
    process.kill(server.pid!, "SIGKILL");
    await server.stop();
  }
  await startHost();
  if (how === "dies too") await server.start();
  expect((await answer).stopReason).toBe("end_turn");
  expect(text()).toBe("done");
  expect(prompts()).toEqual(["do this"]);
}, LIMIT);

test("turning the host off continues its turns in the server, and forgets them in the host", async () => {
  const { server, config, save, prompts, stopHost, startHost, queue, state, phases } = await wholeServer();
  await queue("first", "hang on this");
  await until(async () => (await phases("first")).includes("started"), "the turn to start");
  const { bridge, text, prompt } = await openEditor({ configFile: server.configFile, cwd: path.join(server.root, "repo") });
  cleanups.push(() => bridge.kill());
  await server.stop();
  config.machine.acpx.maxConcurrentTurns = 4;
  save();
  await server.start();
  const answer = prompt("hang half way");
  await until(() => text() !== "", "the editor's turn");
  // What `syncAgentHost` does.
  await server.stop();
  await stopHost();
  config.machine.acpx.agentHost = false;
  save();
  await server.start();
  expect((await answer).stopReason).toBe("end_turn");
  expect(text()).toBe("Half of it. done");
  await until(async () => await state("first") === "completed", "the instruction to be continued");
  expect(prompts().slice(2)).toEqual([isContinue, isContinue]);
  expect((await server.db.prisma.interruptedTurn.findMany()).map(({ reason }) => reason)).toEqual(["update", "update"]);

  await server.stop();
  await startHost();
  const client = await AgentHostClient.connect(agentHostFolder(config.machine.installation.root, FIRST_AGENT_HOST));
  expect(client.openTurns).toEqual([]);
  client.close();
}, LIMIT);

test("a question is asked again when the server comes back, and its answer reaches the agent", async () => {
  for (const how of ["crash", "restart"] as const) {
    const { server } = await wholeServer();
    let asked = 0;
    const { bridge, text, prompt } = await openEditor({ configFile: server.configFile, cwd: path.join(server.root, "repo"), createElicitation: async ({ message }) => {
      // The person hasn't answered yet when the server goes away.
      if (++asked === 1) await new Promise(() => {});
      return { action: "accept", content: { name: `answer to ${message}` } };
    } });
    cleanups.push(() => bridge.kill());
    const answer = prompt("choose");
    await until(() => asked === 1, "the question");
    await replaceServer(server, how);
    expect((await answer).stopReason).toBe("end_turn");
    expect(text()).toBe("told answer to Which?");
    expect(asked).toBe(2);
  }
}, LIMIT);

test("a server that runs agents itself refuses to start next to a host", async () => {
  const { server, config, save } = await wholeServer();
  await server.stop();
  config.machine.acpx.agentHost = false;
  save();
  await expect(server.start()).rejects.toThrow("An agent host is still running");
}, LIMIT);
