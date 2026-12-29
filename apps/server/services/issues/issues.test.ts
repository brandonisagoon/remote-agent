import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createFakeAgentRuntime, fakeRuntimeSession } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { repoRoot } from "../../../../test-support/repo.ts";
import type { IssueCommands } from "../../../../lib/config.ts";
import { createPrismaClient } from "../../prisma.ts";
import { createApp } from "../../app.ts";
import { StartIssueResponseSchema } from "../../contracts.ts";
import { stopRepositoryCommands } from "../launches/repository-command.ts";
import { startIssueThread } from "./thread.ts";
import { buildIssue, getAppLink, startIssueOpenings, type IssueRepository } from "./index.ts";

const fake = (command: string) => [process.execPath, path.join(repoRoot(), "test-support", "fake-issue-command.ts"), command];
const commands: IssueCommands = { status: fake("status"), open: fake("open"), app: fake("app") };

let db: TestDatabase, folder: string;
beforeAll(async () => { db = await createTestDatabase(); });
afterAll(() => db.cleanup());
beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "remote-agent-issues-")); });
afterEach(async () => {
  for (const pid of runs().flatMap((run) => run.split(" ")[2] ?? [])) try { process.kill(-Number(pid), "SIGKILL"); } catch { /* It ended. */ }
  await db.prisma.issueOpening.deleteMany();
  rmSync(folder, { recursive: true, force: true });
});

const put = (file: string) => writeFileSync(path.join(folder, file), "");
const runs = () => existsSync(path.join(folder, "runs")) ? readFileSync(path.join(folder, "runs"), "utf8").trim().split("\n") : [];

/** Closes sessions as the real one does, in the database. */
function fakeRuntime() {
  const runtime = createFakeAgentRuntime();
  runtime.getSession = async (id) => await db.prisma.runtimeSession.count({ where: { id, closedAt: null } }) ? fakeRuntimeSession({ id }) : null;
  runtime.close = async (id) => void await db.prisma.runtimeSession.update({ where: { id }, data: { status: "closed", closedAt: new Date() } });
  return runtime;
}

function setup(issues: IssueCommands | undefined = commands, prisma = db.prisma) {
  const base = testConfig().repository;
  const { issues: _, ...without } = { ...base, id: "proxy", root: folder } as IssueRepository;
  const repository = issues ? { ...without, issues } : without;
  const config = testConfig({ installRoot: path.join(folder, "install"), repository, repositories: { proxy: repository } });
  const app = createApp({ config, prisma, agentRuntime: fakeRuntime(), trustLocal: true });
  const call = async (method: string, route = "/api/issues/proxy/ART-1", action = "set_up") => {
    const response = await app.request(route, { method, ...(method === "POST" ? { body: JSON.stringify({ action }) } : {}) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { call, config, repository: repository as IssueRepository, start: (action: string) => call("POST", undefined, action) };
}

async function eventually(call: ReturnType<typeof setup>["call"], state: string) {
  for (let i = 0; i < 40; i++) {
    const { body } = await call("GET");
    if (body.issue.state === state) return body;
    await Bun.sleep(50);
  }
  throw new Error(`It never became ${state}: ${JSON.stringify((await call("GET")).body)}`);
}

test("an issue goes from new to ready", async () => {
  const { call } = setup();
  expect(await call("GET")).toEqual({ status: 200, body: {
    issue: { repositoryId: "proxy", identifier: "ART-1", title: "Title of ART-1", status: "Todo", url: "https://linear.example.com/ART-1", state: "new" },
    opening: null, worktree: null, canStartAgent: true, agentStarted: false, hasPreview: false,
    apps: [{ name: "Delta", action: "create_thread", url: null, promptUrl: null }, { name: "Zed", action: "set_up", url: null, promptUrl: null }],
  } });

  const started = await call("POST");
  expect([started.status, started.body.issue.state]).toEqual([202, "running"]);
  while (!(await call("GET")).body.opening.steps.length) await Bun.sleep(20);
  const { opening } = StartIssueResponseSchema.parse((await call("GET")).body);
  // The process is the server's own business.
  expect(Object.keys((await call("GET")).body.opening).sort()).toEqual(["action", "createdAt", "error", "id", "issueIdentifier", "repositoryId", "startedAt", "state", "steps", "updatedAt"]);
  expect(opening!.steps).toEqual([{ step: "env", message: "Making its env, api_key=[redacted]" }]);

  put("release");
  expect(await eventually(call, "ready")).toMatchObject({ opening: { state: "done" }, worktree: "fix", hasPreview: true, apps: [
    { name: "Delta", url: null }, { name: "Zed", url: `zed://file${realpathSync(folder)}`, promptUrl: "zed://agent?prompt=Work%20on%20ART-1" },
  ] });
  // Nothing is left to start, and its output is gone.
  expect((await call("POST")).body.issue.state).toBe("ready");
  expect(runs()).toHaveLength(1);
  expect(readdirSync(path.join(folder, "install", "issue-openings"))).toEqual([]);
});

test("a closed issue can't be started", async () => {
  put("closed");
  const { call } = setup();
  const { status, body } = await call("POST");
  expect([status, body.issue.state]).toEqual([202, "closed"]);
  expect(runs()).toEqual([]);
});

test("requests at the same time start it once", async () => {
  const { call } = setup();
  const answers = await Promise.all(Array.from({ length: 5 }, () => call("POST")));
  expect(answers.map(({ status, body }) => [status, body.issue.state])).toEqual(Array(5).fill([202, "running"]));
  while (!runs().length) await Bun.sleep(20);
  await Bun.sleep(200);
  expect(runs()).toHaveLength(1);
});

test("a failure is shown, and it can be tried again", async () => {
  const { call } = setup();
  put("fails"); put("release");
  await call("POST");
  expect(await eventually(call, "failed")).toMatchObject({ opening: { error: "The database is full", steps: [{ step: "env" }] } });

  // Held back, or it could be ready before the answer.
  for (const file of ["fails", "release"]) rmSync(path.join(folder, file));
  const again = await call("POST");
  expect([again.body.issue.state, again.body.opening.error]).toEqual(["running", null]);
  put("release");
  await eventually(call, "ready");
});

test("one that dies without a word has failed", async () => {
  const { call } = setup();
  await call("POST");
  while (!runs().length) await Bun.sleep(20);
  process.kill(Number(runs()[0]!.split(" ")[2]), "SIGKILL");
  expect((await eventually(call, "failed")).opening.error).toBe("It stopped before it finished.");
});

test("a restart of the server doesn't stop it or lose it", async () => {
  // Another process starts it and exits, as a server does.
  const script = path.join(folder, "server.ts");
  writeFileSync(script, `
    import { createPrismaClient } from ${JSON.stringify(path.join(repoRoot(), "apps/server/prisma.ts"))};
    import { stopRepositoryCommands } from ${JSON.stringify(path.join(repoRoot(), "apps/server/services/launches/repository-command.ts"))};
    import { startOpening } from ${JSON.stringify(path.join(repoRoot(), "apps/server/services/issues/opening.ts"))};
    const prisma = createPrismaClient(${JSON.stringify(db.databaseUrl)});
    await startOpening({ prisma, installRoot: ${JSON.stringify(path.join(folder, "install"))}, act: async () => {} }, { repositoryId: "proxy", issue: "ART-1" }, { last: null, action: "set_up", command: ${JSON.stringify([...commands.open, "ART-1"])}, cwd: ${JSON.stringify(folder)} });
    await stopRepositoryCommands();
    process.exit(0);
  `);
  const server = Bun.spawn([process.execPath, script], { stdout: "inherit", stderr: "inherit" });
  expect(await server.exited).toBe(0);

  const prisma = createPrismaClient(db.databaseUrl);
  try {
    const { call } = setup(commands, prisma);
    expect((await call("POST")).body.issue.state).toBe("running");
    put("release");
    await eventually(call, "ready");
    expect(runs()).toHaveLength(1);
  } finally {
    await prisma.$disconnect();
  }
});

test("another process with the same ID isn't mistaken for it", async () => {
  const { call } = setup();
  await db.prisma.issueOpening.create({ data: {
    repositoryId: "proxy", issueIdentifier: "ART-1", runId: "old", steps: [], startedAt: new Date(), processId: process.pid, processStartedAt: "Thu Jan 1 00:00:00 1970",
  } });
  expect((await call("GET")).body.issue.state).toBe("failed");
});

test("one the server never got to start doesn't block the issue", async () => {
  const { call } = setup();
  const create = (startedAt: Date) => db.prisma.issueOpening.create({ data: { repositoryId: "proxy", issueIdentifier: "ART-1", runId: "old", steps: [], startedAt } });
  await create(new Date());
  expect((await call("GET")).body.issue.state).toBe("running");
  await db.prisma.issueOpening.deleteMany();
  await create(new Date(Date.now() - 2 * 60_000));
  expect((await call("GET")).body.issue.state).toBe("failed");
});

test("a link goes to one request, and the others ask again", async () => {
  const { repository } = setup();
  const ask = (waitMs = 5000, signal?: AbortSignal) => getAppLink({ repository, issue: "ART-1", waitMs, signal });
  expect(await ask(10)).toEqual({ pending: true });
  // Someone who left doesn't take it either.
  const left = ask(5000, AbortSignal.abort()), waiting = [ask(), ask()];
  put("app-release");
  expect(await left).toEqual({ pending: true });
  const answers = await Promise.all(waiting);
  expect(answers.filter((answer) => "url" in answer)).toHaveLength(1);
  expect(answers.filter((answer) => "pending" in answer)).toHaveLength(1);
  expect(runs()).toEqual(["app ART-1"]);
  const next = await ask();
  expect("url" in next && !answers.some((answer) => "url" in answer && answer.url === next.url)).toBe(true);
});

test("the app route answers with the link, or that there's no app", async () => {
  put("app-release");
  const { status, body } = await setup().call("POST", "/api/issues/proxy/ART-1/app");
  expect([status, body.url]).toEqual([200, expect.stringContaining("https://app.example.com/")]);
  const { app: _, ...withoutApp } = commands;
  const { call } = setup(withoutApp);
  put("ready");
  expect((await call("GET")).body.hasPreview).toBe(false);
  expect((await call("POST", "/api/issues/proxy/ART-1/app")).status).toBe(404);
});

test("a failing command says why, without credentials", async () => {
  const { call } = setup({ ...commands, status: fake("broken"), app: fake("broken") });
  const failed = { status: 502, body: { error: "Linear says no: [redacted authorization]" } };
  expect(await call("GET")).toEqual(failed);
  expect(await call("POST")).toEqual(failed);
  expect(await call("POST", "/api/issues/proxy/ART-1/app")).toEqual(failed);
  expect((await setup({ ...commands, status: ["/nonexistent/command"] }).call("GET")).status).toBe(502);
});

test("output that isn't what was agreed is refused", async () => {
  const unsafe = await setup({ ...commands, status: fake("unsafe") }).call("GET");
  expect([unsafe.status, unsafe.body.error]).toEqual([502, expect.stringContaining("workspace.path: must be absolute")]);
  expect((await setup({ ...commands, status: fake("nothing") }).call("GET")).status).toBe(502);
});

test.each([
  "/api/issues/other/ART-1", "/api/issues/constructor/ART-1", "/api/issues/proxy/art-1", "/api/issues/proxy/ART", "/api/issues/proxy/--help",
  "/api/issues/proxy/ART-1%0A", "/api/issues/proxy/ART-1%20x", "/api/issues/proxy/ART-1%2F..", `/api/issues/proxy/ART-${"1".repeat(40)}`,
])("%s doesn't exist", async (route) => {
  const { call } = setup();
  expect((await call("GET", route)).status).toBe(404);
  expect((await call("POST", route)).status).toBe(404);
});

test("a request must say what to do", async () => {
  expect((await setup().call("POST", undefined, "merge")).status).toBe(400);
  expect(runs()).toEqual([]);
});

describe("in Delta", () => {
  const environment = { DELTA_CLI: process.env.DELTA_CLI, FAKE_DELTA_DIR: process.env.FAKE_DELTA_DIR };
  const delta = () => path.join(folder, "delta");
  const calls = (command: string) => existsSync(path.join(delta(), "calls.jsonl"))
    ? readFileSync(path.join(delta(), "calls.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line).args as string[])).filter((args) => args.join(" ").startsWith(command))
    : [];
  const instructions = () => db.prisma.runtimeInstruction.findMany();
  const done = async ({ call }: Pick<ReturnType<typeof setup>, "call">) => {
    const body = await eventually(call, "ready");
    expect(body.opening).toMatchObject({ state: "done", error: null });
    return body;
  };

  beforeEach(() => {
    mkdirSync(delta());
    Object.assign(process.env, { DELTA_CLI: path.join(repoRoot(), "test-support", "fake-delta.ts"), FAKE_DELTA_DIR: delta() });
    Bun.spawnSync(["git", "init", "-q", "-b", "fix"], { cwd: folder });
    put("release");
  });
  afterEach(async () => {
    for (const [name, value] of Object.entries(environment)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await db.prisma.runtimeInstruction.deleteMany();
    await db.prisma.runtimeSession.deleteMany();
  });

  test("opening it there sets it up, and leaves the prompt unsent", async () => {
    const issue = setup();
    await issue.start("create_thread");
    const body = await done(issue);
    expect(body).toMatchObject({ canStartAgent: true, agentStarted: false });
    expect(body.apps[0]).toEqual({ name: "Delta", action: "create_thread", url: "delta://thread/main-thread", promptUrl: null });
    expect(calls("thread create")).toEqual([["thread", "create", "--title=ART-1: Title of ART-1", "--prompt=Work on ART-1", "--organization", "org_mine", "--visibility", "private"]]);
    expect(calls("worktree attach")).toEqual([["worktree", "attach", "wt-created", "--thread", "main-thread"]]);
    expect(await instructions()).toEqual([]);

    // Neither a second time nor another app sets it up or makes a thread again.
    for (const action of ["create_thread", "set_up"]) await issue.start(action);
    await done(issue);
    expect([runs().length, calls("thread create").length]).toEqual([1, 1]);
  });

  test("the background agent gets the same prompt, once", async () => {
    const issue = setup();
    await issue.start("start_agent");
    const body = await done(issue);
    expect(body).toMatchObject({ canStartAgent: false, agentStarted: true, apps: [{ url: "delta://thread/main-thread" }, { name: "Zed", promptUrl: null }] });
    expect(calls("thread create")).toEqual([["thread", "create", "--title=ART-1: Title of ART-1", "--organization", "org_mine", "--visibility", "private"]]);
    await issue.start("start_agent");
    await done(issue);
    expect((await instructions()).map(({ text }) => text)).toEqual(["Work on ART-1"]);
  });

  test("starting it after opening it doesn't leave the prompt in a thread", async () => {
    const issue = setup();
    await issue.start("create_thread");
    await done(issue);
    await issue.start("start_agent");
    const body = await done(issue);
    expect(body.apps[0].url).toBe("delta://thread/main-thread-2");
    expect(calls("thread archive")).toEqual([["thread", "archive", "main-thread"]]);
    const [instruction] = await instructions();
    expect(await db.prisma.runtimeSessionResourceLink.findFirst({ where: { runtimeSessionId: instruction!.sessionId, provider: "delta" } })).toMatchObject({ externalId: "main-thread-2" });
    expect(runs()).toHaveLength(1);
  });

  describe("with a template", () => {
    const withTemplate = () => {
      const issue = setup();
      Object.assign(issue.config, { deltaTemplate: { thread: "template-thread", email: "me@example.com" } });
      return issue;
    };
    const order = () => calls("").map(([group, command, target]) => `${group} ${command}${target?.endsWith("-thread") ? ` ${target}` : ""}`);

    test("its agent is told the prompt and waits, then goes in the same thread", async () => {
      const issue = withTemplate();
      await issue.start("create_thread");
      expect(await done(issue)).toMatchObject({ canStartAgent: true, agentStarted: false, apps: [{ url: "delta://thread/main-thread" }, {}] });
      expect(calls("thread create --title")).toEqual(Array(2).fill([
        "thread", "create", "--title=ART-1: Title of ART-1", expect.stringMatching(/^--prompt=Work on ART-1\n\nDon't start yet\./), "--from", "template-thread", "--start",
      ]));
      // Delta needs the first answer before the files, and the template goes back in the archive.
      const made = order();
      expect(made.slice(made.indexOf("thread stop template-thread"), made.indexOf("worktree attach") + 1)).toEqual([
        "thread stop template-thread", "thread archive template-thread", "thread watch main-thread", "thread invite main-thread", "worktree create", "worktree attach",
      ]);
      expect(await instructions()).toEqual([]);

      for (let i = 0; i < 2; i++) {
        await issue.start("start_agent");
        expect(await done(issue)).toMatchObject({ agentStarted: true, apps: [{ url: "delta://thread/main-thread" }, {}] });
      }
      expect((await instructions()).map(({ text }) => text)).toEqual(["Go ahead.\n\nWork on ART-1"]);
      expect(calls("thread archive main-thread")).toEqual([]);
    });

    test("the background agent is told to go as soon as it's ready", async () => {
      const issue = withTemplate();
      await issue.start("start_agent");
      await done(issue);
      expect((await instructions()).map(({ text }) => text)).toEqual(["Go ahead.\n\nWork on ART-1"]);
    });

    test("a thread that wouldn't open elsewhere isn't kept", async () => {
      const issue = withTemplate();
      writeFileSync(path.join(delta(), "not-uploaded"), "");
      await issue.start("create_thread");
      expect((await eventually(issue.call, "failed")).opening.error).toContain("Delta didn't upload the thread");
      expect(calls("thread archive main-thread")).toHaveLength(1);
    });
  });

  describe("when the agent is mentioned", () => {
    const mention = ({ config }: ReturnType<typeof setup>, started: string[] = []) =>
      startIssueThread({ prisma: db.prisma, config, runtime: fakeRuntime(), issue: "ART-1", onStarted: async (threadId) => void started.push(threadId) });
    const thread = async () => (await db.prisma.runtimeSession.findMany({ where: { closedAt: null }, include: { resourceLinks: { where: { provider: "delta" } } } })).map((session) => session.resourceLinks[0]!.externalId);

    test("the issue gets one thread with its own files, and isn't set up", async () => {
      const issue = setup();
      const started: string[] = [];
      const [first, second] = await Promise.all([mention(issue, started), mention(issue, started)]);
      expect(first).toEqual(second);
      expect(first.opening).toBe("Look into ART-1\n\n");
      expect((await mention(issue, started)).sessionId).toBe(first.sessionId);
      expect(started).toEqual(["main-thread"]);
      expect(calls("worktree create")).toEqual([["worktree", "create", realpathSync(folder)]]);
      expect(runs()).toEqual([]);
      expect((await issue.call("GET")).body).toMatchObject({ issue: { state: "new" }, canStartAgent: true, agentStarted: false, apps: [{ url: null }, { url: null }] });
    });

    test("the template's agent already has the prompt", async () => {
      const issue = setup();
      Object.assign(issue.config, { deltaTemplate: { thread: "template-thread", email: "me@example.com" } });
      expect((await mention(issue)).opening).toBe("Go ahead.\n\n");
      expect(calls("thread create --title")[0]![3]).toStartWith("--prompt=Look into ART-1\n\nDon't start yet.");
    });

    test("starting the issue afterwards makes its own thread, and keeps the first one in Delta", async () => {
      const issue = setup();
      // The issue is worked on in another folder than the checkout.
      const workspace = path.join(folder, "workspace");
      mkdirSync(workspace);
      Bun.spawnSync(["git", "init", "-q", "-b", "fix"], { cwd: workspace });
      await mention(issue);
      writeFileSync(path.join(folder, "workspace-path"), workspace);
      await issue.start("start_agent");
      await done(issue);
      expect(await thread()).toEqual(["main-thread-2"]);
      expect((await instructions()).map(({ text }) => text)).toEqual(["Work on ART-1"]);
      expect(calls("thread archive")).toEqual([]);
    });

    test("a thread that can't be started says why, and can be tried again", async () => {
      const issue = setup();
      writeFileSync(path.join(delta(), "signed-out"), "");
      expect(await mention(issue).catch(({ message }) => message)).toContain("Delta is signed out");
      rmSync(path.join(delta(), "signed-out"));
      await mention(issue);
      expect(await thread()).toEqual(["main-thread"]);
    });
  });

  describe("when the agent that builds is mentioned", () => {
    const input = ({ config }: ReturnType<typeof setup>, started: string[] = []) =>
      ({ prisma: db.prisma, config, runtime: fakeRuntime(), issue: "ART-1", pollMs: 20, onStarted: async (threadId: string) => void started.push(threadId) });
    const say = (sessionId: string, text: string) => db.prisma.runtimeInstruction.create({ data: { id: crypto.randomUUID(), sessionId, text } });

    test("the issue is set up and gets one thread, and later comments go to its agent", async () => {
      const issue = setup();
      const started: string[] = [];
      const [first, second] = await Promise.all([buildIssue(input(issue, started)), buildIssue(input(issue, started))]);
      expect(first).toEqual(second);
      expect(first.opening).toBe("Work on ART-1\n\n");
      expect(started).toEqual(["main-thread"]);
      expect(await instructions()).toEqual([]);
      await say(first.sessionId, "Work on ART-1");
      expect(await buildIssue(input(issue, started))).toEqual({ sessionId: first.sessionId, opening: "" });
      expect([runs().length, calls("thread create").length, started.length]).toEqual([1, 1, 1]);
    });

    test("it takes over from the agent that looked into it", async () => {
      const issue = setup();
      const workspace = path.join(folder, "workspace");
      mkdirSync(workspace);
      Bun.spawnSync(["git", "init", "-q", "-b", "fix"], { cwd: workspace });
      const looked = await startIssueThread(input(issue));
      await say(looked.sessionId, "Look into ART-1");
      writeFileSync(path.join(folder, "workspace-path"), workspace);
      const built = await buildIssue(input(issue));
      expect(built.sessionId).not.toBe(looked.sessionId);
      expect(built.opening).toBe("Work on ART-1\n\n");
      const open = await db.prisma.runtimeSession.findMany({ where: { closedAt: null } });
      expect(open.map(({ id, cwd }) => [id, cwd])).toEqual([[built.sessionId, workspace]]);
    });

    test("it waits for someone who is setting it up in the web app, and then makes the thread", async () => {
      rmSync(path.join(folder, "release"));
      const issue = setup();
      // The template's agent was told to wait.
      Object.assign(issue.config, { deltaTemplate: { thread: "template-thread", email: "me@example.com" } });
      await issue.start("set_up");
      const building = buildIssue(input(issue));
      await Bun.sleep(100);
      put("release");
      expect((await building).opening).toBe("Go ahead.\n\nWork on ART-1\n\n");
      expect(runs()).toHaveLength(1);
    });

    test("it says why it can't, and can be tried again", async () => {
      const issue = setup();
      writeFileSync(path.join(delta(), "signed-out"), "");
      expect(await buildIssue(input(issue)).catch(({ message }) => message)).toContain("Delta is signed out");
      rmSync(path.join(delta(), "signed-out"));
      expect((await buildIssue(input(issue))).opening).toBe("Work on ART-1\n\n");
      put("closed");
      expect(await buildIssue(input(issue)).catch(({ message }) => message)).toContain("Reopen it first");
    });
  });

  test("it's finished when nobody looks", async () => {
    const { start, config } = setup();
    await start("start_agent");
    const stop = startIssueOpenings({ prisma: db.prisma, config, runtime: createFakeAgentRuntime() });
    for (let i = 0; i < 100 && !(await instructions()).length; i++) await Bun.sleep(50);
    await stop();
    expect(await instructions()).toHaveLength(1);
  });

  test("when Delta fails, it says so and only does that part again", async () => {
    const issue = setup();
    writeFileSync(path.join(delta(), "signed-out"), "");
    await issue.start("start_agent");
    const failed = await eventually(issue.call, "failed");
    expect(failed).toMatchObject({ worktree: "fix", canStartAgent: true, opening: { error: expect.stringContaining("Delta is signed out") } });
    expect(failed.apps[1].url).toStartWith("zed://");
    rmSync(path.join(delta(), "signed-out"));
    await issue.start("start_agent");
    await done(issue);
    expect([runs().length, (await instructions()).length]).toEqual([1, 1]);
  });

  test("a server without Delta only has the editors", async () => {
    const { start, config, call } = setup();
    Object.assign(config, { providerIds: ["codex"] });
    expect((await call("GET")).body).toMatchObject({ canStartAgent: false, apps: [{ name: "Zed" }] });
    await start("start_agent");
    expect((await eventually(call, "failed")).opening.error).toContain("Delta isn't one of this server's providers");
  });
});

test("a repository without the commands has no issues to open", async () => {
  const base = testConfig().repository;
  const config = testConfig({ repository: base });
  const app = createApp({ config, prisma: db.prisma, agentRuntime: createFakeAgentRuntime(), trustLocal: true });
  expect((await app.request(`/api/issues/${base.id}/ART-1`)).status).toBe(404);
});

test("stopping the server's own commands leaves an opening alone", async () => {
  const { call } = setup();
  await call("POST");
  await stopRepositoryCommands();
  expect((await call("GET")).body.issue.state).toBe("running");
});
