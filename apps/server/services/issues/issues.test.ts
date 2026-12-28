import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createFakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { repoRoot } from "../../../../test-support/repo.ts";
import type { IssueCommands } from "../../../../lib/config.ts";
import { createPrismaClient } from "../../prisma.ts";
import { createApp } from "../../app.ts";
import { StartIssueResponseSchema } from "../../contracts.ts";
import { stopRepositoryCommands } from "../launches/repository-command.ts";
import { getAppLink, type IssueRepository } from "./index.ts";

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

function setup(issues: IssueCommands | undefined = commands, prisma = db.prisma) {
  const base = testConfig().repository;
  const { issues: _, ...without } = { ...base, id: "proxy", root: folder } as IssueRepository;
  const repository = issues ? { ...without, issues } : without;
  const config = testConfig({ installRoot: path.join(folder, "install"), repository, repositories: { proxy: repository } });
  const app = createApp({ config, prisma, agentRuntime: createFakeAgentRuntime(), trustLocal: true });
  const call = async (method: string, route = "/api/issues/proxy/ART-1") => {
    const response = await app.request(route, { method });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { call, repository: repository as IssueRepository };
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
    opening: null, links: [], hasApp: true,
  } });

  const started = await call("POST");
  expect([started.status, started.body.issue.state]).toEqual([202, "running"]);
  while (!(await call("GET")).body.opening.steps.length) await Bun.sleep(20);
  const { opening } = StartIssueResponseSchema.parse((await call("GET")).body);
  // The process is the server's own business.
  expect(Object.keys((await call("GET")).body.opening).sort()).toEqual(["createdAt", "error", "id", "issueIdentifier", "repositoryId", "startedAt", "state", "steps", "updatedAt"]);
  expect(opening!.steps).toEqual([{ step: "env", message: "Making its env, api_key=[redacted]" }]);

  put("release");
  expect(await eventually(call, "ready")).toMatchObject({ opening: { state: "done" }, links: [{ label: "Zed", url: "zed://file/x", desktop: true }] });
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

  rmSync(path.join(folder, "fails"));
  const again = await call("POST");
  expect([again.body.issue.state, again.body.opening.error]).toEqual(["running", null]);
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
    await startOpening({ prisma, installRoot: ${JSON.stringify(path.join(folder, "install"))} }, { repositoryId: "proxy", issue: "ART-1" }, { last: null, command: ${JSON.stringify([...commands.open, "ART-1"])}, cwd: ${JSON.stringify(folder)} });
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
  expect((await call("GET")).body.hasApp).toBe(false);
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
  expect([unsafe.status, unsafe.body.error]).toEqual([502, expect.stringContaining("links.0.url: must be an http(s), zed or delta URL")]);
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
