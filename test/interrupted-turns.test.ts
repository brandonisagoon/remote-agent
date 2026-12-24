import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deployLocked, type DeployContext } from "../management/deploy.ts";
import { installLayout } from "../management/paths.ts";
import { pauseServer, resumeServer } from "../management/pause.ts";
import { runOrThrow } from "../management/run.ts";
import { syncTree } from "../management/sync-tree.ts";
import { queueInstruction } from "../apps/server/services/sessions/inbox.ts";
import { testConfig } from "../test-support/config.ts";
import { isolatedServer } from "../test-support/isolated-server.ts";

/** Real servers, stopped and killed while a fake agent or a fake Delta is in the middle of a turn. */
const support = path.resolve(import.meta.dir, "../test-support");
const LIMIT = 60_000;
let server: Awaited<ReturnType<typeof isolatedServer>>;
let agent: string;
let delta: string;

beforeEach(async () => {
  server = await isolatedServer();
  agent = path.join(server.root, "agent");
  delta = path.join(server.root, "delta");
  for (const directory of [agent, delta, path.join(server.root, "install")]) mkdirSync(directory);
  const deltaCli = path.join(server.root, "delta-cli");
  writeFileSync(deltaCli, `#!/bin/sh\nFAKE_DELTA_DIR='${delta}' exec '${process.execPath}' '${support}/fake-delta.ts' "$@"\n`);
  chmodSync(deltaCli, 0o755);
  const config = JSON.parse(readFileSync(server.configFile, "utf8"));
  config.machine.acpx.maxConcurrentTurns = 4;
  config.providers.codex.command = [process.execPath, path.join(support, "interruptible-agent.ts"), agent];
  config.providers.delta = { command: ["/usr/bin/env", "REMOTE_AGENT_SESSION_ID=delta", process.execPath, path.resolve(support, "../apps/delta-acp/main.ts"), "--delta-cli", deltaCli, "--state-dir", path.join(server.root, "install", "delta-acp")] };
  writeFileSync(server.configFile, JSON.stringify(config));
  await server.start();
});
afterEach(() => server.cleanup());

const addSession = (id: string, agentCommand = "codex") => server.db.prisma.runtimeSession.create({ data: {
  id, scopeKey: id, agentCommand, repositoryId: "fixture", machineId: "isolated-workflow", role: "primary", lifecycle: "persistent",
  cwd: path.join(server.root, "repo"), status: "idle",
} });
const queue = (sessionId: string, requestId: string, text: string) => queueInstruction(server.db.prisma, { sessionId, requestId, text });
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const prompts = () => lines(path.join(agent, "prompts.jsonl")).map(({ text }) => text as string);
const state = async (id: string) => (await server.db.prisma.runtimeInstruction.findUnique({ where: { id } }))?.state;
const started = (requestId: string) => until(async () =>
  Boolean(await server.db.prisma.runtimeLifecycleEvent.findFirst({ where: { requestId: { startsWith: requestId }, phase: "started" } })), `${requestId} to start`);
const isContinue = expect.stringContaining("The server restarted while you were working");

async function until(condition: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 600; i++) {
    if (await condition()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}\n${server.output.slice(-3000)}`);
}
async function crash() {
  process.kill(server.pid!, "SIGKILL");
  await server.stop();
}

test("a restart continues a running turn once, before what was queued behind it", async () => {
  await addSession("one");
  await queue("one", "first", "hang on this");
  await started("first");
  await queue("one", "second", "then this");
  await server.stop();
  expect(await server.db.prisma.interruptedTurn.findMany()).toMatchObject([{ sessionId: "one", turnId: "first", reason: "update", attempts: 0, state: "pending" }]);
  await server.start();
  await until(async () => await state("second") === "completed", "the queued message");
  expect(prompts()).toEqual(["hang on this", isContinue, "then this"]);
  expect(await state("first")).toBe("completed");
  // The cut-off turn is never reported as over.
  expect((await server.db.prisma.runtimeLifecycleEvent.findMany({ where: { requestId: "first" } })).map(({ phase }) => phase)).toEqual(["started"]);
}, LIMIT);

test("kill -9 in the middle of a turn continues it, and killing that turn too stops it and asks", async () => {
  await addSession("one");
  writeFileSync(path.join(agent, "hang"), "");
  await queue("one", "first", "build it");
  await until(() => prompts().length === 1, "the first message");
  await started("first");
  await crash();
  await server.start();
  await started("first:retry:");
  await until(() => prompts().length === 2, "the continue message");
  expect(prompts()).toEqual(["build it", isContinue]);

  // A planned restart in between doesn't count.
  await server.stop();
  await server.start();
  await until(() => prompts().length === 3, "the second continue message");
  await until(async () => await server.db.prisma.runtimeLifecycleEvent.count({ where: { phase: "started" } }) === 3, "it to start");

  await crash();
  rmSync(path.join(agent, "hang"));
  await server.start();
  await until(async () => await server.db.prisma.interruptedTurn.count({ where: { state: "stopped" } }) === 1, "it to stop");
  expect((await server.db.prisma.interruptedTurn.findMany({ orderBy: { createdAt: "asc" } })).map(({ reason, attempts, state }) => [reason, attempts, state]))
    .toEqual([["crash", 1, "continued"], ["update", 1, "continued"], ["crash", 2, "stopped"]]);
  expect(await state("first")).toBe("cancelled");
  // This session has no linked issue, so the comment is kept for the owner instead.
  expect(await server.db.prisma.runtimeQuestion.findMany()).toMatchObject([{ runtimeSessionId: "one", body: expect.stringContaining("crashed twice in a row") }]);
  expect(prompts()).toEqual(["build it", isContinue, isContinue]);
}, LIMIT);

test("a Delta turn goes on without the server, which picks up its answer", async () => {
  const emit = (...events: object[]) => appendFileSync(path.join(delta, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const says = (id: string, text: string) => ({ type: "item", item: { id, kind: "agent_message", content: { text } } });
  const count = (command: string) => lines(path.join(delta, "calls.jsonl")).filter(({ args }) => args.join(" ").startsWith(command)).length;
  const output = async (requestId: string) => (await server.db.prisma.runtimeLifecycleEvent.findFirst({ where: { requestId: { startsWith: requestId }, phase: "completed" } }))?.output;
  const landed = (n: number) => until(() => lines(path.join(delta, "events.jsonl")).some((event) => event.item?.id === `sent-${n}`), `message ${n}`);
  await addSession("delta", "delta");

  // It finishes while the server is down.
  await queue("delta", "first", "question 1");
  await landed(1);
  emit({ type: "turn", state: "running", turn_id: "t" }, says("a", "Half"));
  await started("first");
  await Bun.sleep(500);
  await server.stop();
  emit({ type: "item.append", id: "a", text: " and whole." }, { type: "turn", state: "idle", turn_id: null });
  await server.start();
  await until(async () => await state("first") === "completed", "the first answer");
  expect(await output("first:retry:")).toBe("Half and whole.");

  // It is still running when the server is back from a crash.
  await queue("delta", "second", "question 2");
  await landed(2);
  emit({ type: "turn", state: "running", turn_id: "u" }, says("b", "Slow"));
  await started("second");
  await crash();
  await server.start();
  await started("second:retry:");
  await Bun.sleep(500);
  expect(await state("second")).toBe("dispatching");
  emit({ type: "item.append", id: "b", text: " answer." }, { type: "turn", state: "idle", turn_id: null });
  await until(async () => await state("second") === "completed", "the second answer");
  expect(await output("second:retry:")).toBe("Slow answer.");

  expect(count("thread send")).toBe(2);
  expect(count("thread stop")).toBe(0);
}, LIMIT);

/** The real deploy steps on a temp folder. Only the build commands are fake, and this server is the service. */
function deployment(options: { typeError?: boolean; unhealthy?: boolean }) {
  const layout = installLayout(path.join(server.root, "install"));
  mkdirSync(path.join(layout.repo, "lib"), { recursive: true });
  mkdirSync(layout.state, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", layout.repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const commits = ["previous", "target"].map((version) => {
    writeFileSync(path.join(layout.repo, "version.txt"), version);
    git("add", ".");
    git("commit", "-qm", version);
    return git("rev-parse", "HEAD");
  });
  git("update-ref", "refs/remotes/origin/main", commits[1]!);
  git("reset", "--hard", "-q", commits[0]!);
  const version = () => readFileSync(path.join(layout.app, "version.txt"), "utf8");
  const logs: string[] = [];
  const config = JSON.parse(readFileSync(server.configFile, "utf8")).machine.server;
  const databasePath = config.databaseUrl.slice("file:".length);
  const context: DeployContext = {
    config: testConfig({ installRoot: layout.root, databaseUrl: config.databaseUrl, serviceName: "isolated-deploy", port: config.listen.port, apiKey: config.apiKey }),
    layout, branch: "main", health: "unused", bun: "fake-bun", databasePath, snapshot: null, serverStartedSinceSnapshot: false,
    definition: { label: "isolated-deploy", command: [], workingDirectory: layout.app, environment: {}, logFile: layout.serviceLog },
    log: (line) => logs.push(line),
    effects: {
      run: async (executable, args, runOptions) => {
        if (executable === "git") return args.includes("fetch") ? "" : runOrThrow(executable, args, runOptions);
        if (args[1]?.endsWith("sqlite-snapshot.ts")) return runOrThrow(process.execPath, args, runOptions);
        if (args.includes("tsc") && options.typeError && version() === "target") throw new Error("error TS2322");
        return "";
      },
      sync: syncTree, greet: async () => {}, settle: async () => {}, pause: pauseServer, resume: resumeServer,
      supervisor: () => ({
        install: async () => {}, uninstall: async () => {}, registered: async () => true,
        stop: () => server.stop(),
        restart: () => server.start(),
      }),
      health: async () => !(options.unhealthy && version() === "target"),
    },
  };
  return { deploy: () => deployLocked(context, true), logs, version };
}

test("an update with a type error never stops the server", async () => {
  await addSession("one");
  await queue("one", "first", "hang on this");
  await started("first");
  const pid = server.pid;
  const { deploy, version, logs } = deployment({ typeError: true });
  expect(await deploy()).toBe("failed");
  expect(logs.join("\n")).toContain("the server kept running");
  expect(server.pid).toBe(pid);
  expect(version()).toBe("previous");
  expect(await state("first")).toBe("dispatching");
  // It takes new turns again.
  await addSession("two");
  await queue("two", "other", "hello");
  await until(async () => await state("other") === "completed", "a new turn");
  expect(await server.db.prisma.interruptedTurn.count()).toBe(0);
}, LIMIT);

test("a failed health check rolls back, and the interrupted turn still continues", async () => {
  // Prisma doesn't close its connection for certain, and a restore refuses an open one. So the
  // server moves to a copy that this test only opens for a moment at a time.
  await server.stop();
  await addSession("one");
  await queue("one", "first", "hang on this");
  const copy = path.join(server.root, "copy.sqlite");
  await server.db.prisma.$executeRawUnsafe(`VACUUM INTO '${copy}'`);
  const config = JSON.parse(readFileSync(server.configFile, "utf8"));
  config.machine.server.databaseUrl = `file:${copy}`;
  writeFileSync(server.configFile, JSON.stringify(config));
  const read = (sql: string) => {
    const db = new Database(copy);
    try { return db.query(sql).get(); } finally { db.close(); }
  };
  await server.start();
  await until(() => read("SELECT 1 FROM RuntimeLifecycleEvent WHERE phase = 'started'") !== null, "the turn to start");

  const { deploy, version, logs } = deployment({ unhealthy: true });
  expect(await deploy()).toBe("failed");
  expect(logs.at(-1)).toContain("rolled back");
  expect(version()).toBe("previous");
  await until(() => read("SELECT 1 FROM RuntimeInstruction WHERE id = 'first' AND state = 'completed'") !== null, "the turn to continue");
  expect(prompts().filter((text) => text === "hang on this")).toHaveLength(1);
  expect(prompts().at(-1)).toEqual(isContinue);
}, LIMIT);

test("an update waits for a merge, and only for that", async () => {
  await addSession("merging");
  await addSession("other");
  await queue("merging", "merge", "hang on this merge");
  await queue("other", "work", "hang on this");
  await server.db.prisma.runtimeMetadataEvent.create({ data: { runtimeSessionId: "other", action: "workflow-dispatch", key: "elsewhere", source: "test", value: JSON.stringify({ state: "Merge" }) } });
  await Promise.all([started("merge"), started("work")]);
  const pause = async () => (await server.request("/api/server/pause", { method: "POST" })).json();
  await server.db.prisma.runtimeMetadataEvent.create({ data: { runtimeSessionId: "merging", action: "workflow-dispatch", key: "merge", source: "test", value: JSON.stringify({ state: "Merge" }) } });
  expect(await pause()).toEqual({ paused: false, waitingFor: ["merging"] });
  await server.db.prisma.runtimeMetadataEvent.deleteMany({ where: { key: "merge" } });
  expect(await pause()).toEqual({ paused: true, waitingFor: [] });

  await addSession("later");
  await queue("later", "held", "hello");
  await Bun.sleep(2_000);
  expect(await state("held")).toBe("queued");
  await server.request("/api/server/resume", { method: "POST" });
  await until(async () => await state("held") === "completed", "the held message");
}, LIMIT);
