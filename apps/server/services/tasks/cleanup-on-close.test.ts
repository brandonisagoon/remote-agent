import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeAgentRuntime, type FakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { parseRepoConfig, type RepositoryConfig, type ServerConfig } from "../../../../lib/config.ts";
import { handleIssueWebhook } from "../../integrations/linear/webhooks/issue/handler.ts";
import { stopRepositoryCommands } from "../launches/repository-command.ts";
import { deliverInstructions, queueInstruction } from "../sessions/inbox.ts";
import { beginRuntimeSession } from "../sessions/runtime-registry.ts";
import { CLOSE_CLEANUP_RETRY_MS, runCloseCleanups, startCloseCleanup, type CloseCleanupDependencies } from "./cleanup-on-close.ts";
import { inspectTaskCompletion } from "./completion.ts";
import { provisionTaskWorktree } from "./provision.ts";
import { beginTask } from "./store.ts";
import { assertTaskOpen } from "./task-state.ts";

setDefaultTimeout(60_000);
let db: TestDatabase, directory: string, runtime: FakeAgentRuntime, config: ServerConfig, repository: RepositoryConfig;
let issueState: { name: string; type: string }, comments: string[], events: string[], clock: number;

const NEW = `git worktree add -q -b "$1" "$PWD/../envs/$1" "$2" && printf %s "$PWD/../envs/$1" > "$WORKTREE_RESULT_FILE"`;
/** Like a real one: rerunnable, and tags unsaved work before removing anything. */
const DELETE = `
echo "$PWD: delete $*" >> ../deletes
if [ -e ../broken ]; then echo "database branch is busy"; exit 1; fi
if [ -d "../envs/$1" ]; then
  if [ -n "$(git -C "../envs/$1" status --porcelain)" ]; then
    git -C "../envs/$1" add -A; git -C "../envs/$1" commit -qm unsaved; git tag "saved/$1" "$1"; echo "saved $1"
  fi
  git worktree remove --force "../envs/$1"; git branch -qD "$1"
fi
echo "removed $1"`;

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

beforeEach(async () => {
  db = await createTestDatabase();
  directory = realpathSync(mkdtempSync(path.join(tmpdir(), "cleanup-on-close-")));
  const root = path.join(directory, "product");
  mkdirSync(path.join(root, "scripts"), { recursive: true }); mkdirSync(path.join(directory, "envs"));
  writeFileSync(path.join(root, "scripts", "new.sh"), NEW); writeFileSync(path.join(root, "scripts", "delete.sh"), DELETE);
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Fixture"); git(root, "config", "user.email", "fixture@example.com");
  git(root, "add", "."); git(root, "commit", "-m", "fixture");
  const base = testConfig();
  repository = { ...base.repository, root, worktreeRoot: path.join(directory, "worktrees"), baseBranch: "main", tooling: { root, revision: "a".repeat(40) },
    worktreeCommand: ["bash", "scripts/new.sh"], worktreeCommandRoot: path.join(directory, "envs"),
    cleanupOnClose: { command: ["bash", "scripts/delete.sh"], ignoreProcesses: ["mount-helper"] } };
  config = { ...base, repository, repositories: { [repository.id]: repository } };
  runtime = createFakeAgentRuntime();
  issueState = { name: "Done", type: "completed" }; comments = []; events = []; clock = Date.now();
  const close = runtime.close;
  runtime.close = async (id, reason) => { events.push("close"); await close(id, reason); };
});
afterEach(async () => { await db.cleanup(); rmSync(directory, { recursive: true, force: true }); });

async function env(branchName: string, requestKey = branchName) {
  const task = await beginTask(db.prisma, { requestKey, repository, machineId: config.machine, connectionId: config.activeConnectionId, issueIdentifier: "ENG-1", branchName });
  const worktree = await provisionTaskWorktree(db.prisma, task.id, repository, branchName);
  const session = await beginRuntimeSession(db.prisma, { sessionKey: requestKey, agent: "codex", cwd: worktree, repositoryId: repository.id, machineId: config.machine, role: "primary" });
  runtime.putSession({ ...session, status: "idle" });
  await db.prisma.remoteTask.update({ where: { id: task.id }, data: { primarySessionId: session.id, phase: "waiting" } });
  return { id: task.id, worktree, session: session.id };
}
const move = (name: string, type: string, webhookTimestamp = ++clock) => {
  issueState = { name, type };
  return handleIssueWebhook({ prisma: db.prisma, config, agentRuntime: runtime, deliveryId: crypto.randomUUID(), webhook: {
    type: "Issue", action: "update", webhookTimestamp, data: { id: "issue-1", identifier: "ENG-1", state: { name, type } }, updatedFrom: { stateId: "before" } } });
};
const run = (overrides: Partial<CloseCleanupDependencies> = {}, signal?: AbortSignal) => runCloseCleanups({ prisma: db.prisma, config, runtime }, {
  readIssue: async () => ({ state: issueState }),
  comment: async (_key, issueId, body) => { comments.push(`${issueId}: ${body}`); return "comment-1"; },
  assertIdle: async (worktree, ignored) => { events.push(`idle ${worktree} ${ignored}`); },
  ...overrides,
}, signal);
const job = (taskId: string) => db.prisma.closeCleanup.findUnique({ where: { taskId } });
const makeDue = () => db.prisma.closeCleanup.updateMany({ data: { nextRunAt: new Date(0) } });
const deletes = () => existsSync(path.join(directory, "deletes")) ? readFileSync(path.join(directory, "deletes"), "utf8").trim().split("\n") : [];

test("a Done issue's env is removed by the repository's command after its session closes, and the result is recorded", async () => {
  const task = await env("one");
  expect(await move("Done", "completed")).toEqual({ kind: "triggered", workflowIds: [] });
  await run();
  expect(events).toEqual(["close", `idle ${task.worktree} mount-helper`]);
  expect(deletes()).toEqual([`${repository.root}: delete one`]);
  expect(existsSync(task.worktree)).toBeFalse();
  expect(git(repository.root, "tag")).toBe("");
  expect(await job(task.id)).toMatchObject({ state: "done", attempts: 1, detail: "removed one" });
  expect(await db.prisma.remoteTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ phase: "closed" });
  expect((await inspectTaskCompletion({ prisma: db.prisma, config, taskId: task.id })).receipts).toMatchObject([{ kind: "completion-close-cleanup", outcome: "removed", attempts: 1, output: "removed one" }]);

  // Closing it again has nothing left to do, and a relaunch may reuse the path.
  await move("Done", "completed"); await run();
  expect(deletes()).toHaveLength(1);
  const again = await env("one", "relaunch");
  expect(again.worktree).toBe(task.worktree);
  expect(await db.prisma.remoteTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ worktreePath: null });
});

test("a Canceled issue's unsaved work is saved by the command before its env goes", async () => {
  const task = await env("one");
  writeFileSync(path.join(task.worktree, "unsaved.txt"), "work");
  await move("Canceled", "canceled"); await run();
  expect(existsSync(task.worktree)).toBeFalse();
  expect(git(repository.root, "show", "saved/one:unsaved.txt")).toBe("work");
  expect((await job(task.id))!.detail).toContain("saved one");
});

test("an issue reopened before the job runs keeps its env and its messages", async () => {
  const task = await env("one");
  await move("Done", "completed");
  await expect(assertTaskOpen(db.prisma, task.worktree)).rejects.toThrow("closed issue's cleanup");
  await move("In Progress", "started"); await run();
  expect(await job(task.id)).toMatchObject({ state: "stopped", detail: "The issue is In Progress" });
  expect([deletes(), events]).toEqual([[], []]);
  expect(existsSync(task.worktree)).toBeTrue();
  expect(await db.prisma.remoteTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ phase: "waiting" });
  await assertTaskOpen(db.prisma, task.worktree);

  await move("Done", "completed"); await run();
  expect(existsSync(task.worktree)).toBeFalse();
});

test("a reopen between retries stops the job at once", async () => {
  const task = await env("one");
  writeFileSync(path.join(directory, "broken"), "");
  await move("Done", "completed"); await run();
  await move("In Progress", "started"); await run();
  expect(await job(task.id)).toMatchObject({ state: "stopped", attempts: 1 });
  expect(deletes()).toHaveLength(1);
});

test("a running turn finishes first and nothing queued behind it starts", async () => {
  const task = await env("one");
  runtime.sessions.get(task.session)!.status = "active";
  const message = await queueInstruction(db.prisma, { sessionId: task.session, text: "next" });
  await move("Done", "completed"); await run();
  expect([deletes(), events, runtime.cancelledSessionIds]).toEqual([[], [], []]);
  expect(await job(task.id)).toMatchObject({ state: "queued", attempts: 0 });

  runtime.sessions.get(task.session)!.status = "idle";
  await deliverInstructions(db.prisma, runtime, config);
  expect(runtime.sentMessages).toEqual([]);
  await run();
  expect(existsSync(task.worktree)).toBeFalse();
  expect(await db.prisma.runtimeInstruction.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ state: "cancelled" });
});

test("an env still being created is not removed underneath its launch", async () => {
  const gate = path.join(directory, "gate");
  repository.worktreeCommand = ["bash", "-c", `while [ ! -e "${gate}" ]; do sleep 0.05; done; . scripts/new.sh`, "new"];
  const task = await beginTask(db.prisma, { requestKey: "one", repository, machineId: config.machine, connectionId: config.activeConnectionId, issueIdentifier: "ENG-1", branchName: "one" });
  const creating = provisionTaskWorktree(db.prisma, task.id, repository, "one");
  while (!(await db.prisma.remoteTask.findUniqueOrThrow({ where: { id: task.id } })).worktreeFromCommand) await Bun.sleep(5);
  await move("Canceled", "canceled"); await run();
  expect(deletes()).toEqual([]);
  writeFileSync(gate, "");
  const worktree = await creating;
  await run();
  expect(existsSync(worktree)).toBeFalse();
});

test("a failing command is retried after 5 minutes, 30 minutes and 2 hours, then reported once", async () => {
  const task = await env("one");
  writeFileSync(path.join(directory, "broken"), "");
  await move("Done", "completed");
  for (const [index, delay] of CLOSE_CLEANUP_RETRY_MS.entries()) {
    const before = Date.now(); await run();
    const saved = (await job(task.id))!;
    expect(saved).toMatchObject({ state: "queued", attempts: index + 1 });
    expect(saved.nextRunAt.getTime()).toBeGreaterThanOrEqual(before + delay);
    expect(saved.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now() + delay);
    await run(); // Not due yet.
    expect(deletes()).toHaveLength(index + 1);
    await makeDue();
  }
  expect(CLOSE_CLEANUP_RETRY_MS).toEqual([300_000, 1_800_000, 7_200_000]);
  await run();
  expect(comments).toEqual([]);
  // A comment Linear did not accept is tried again without rerunning the command.
  await run({ comment: async () => null });
  expect(await job(task.id)).toMatchObject({ state: "reporting", attempts: 4 });
  await makeDue(); await run(); await makeDue(); await run();
  expect(deletes()).toHaveLength(4);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toContain("issue-1: Removing the env for `one` failed 4 times");
  expect(comments[0]).toContain("database branch is busy");
  expect(await job(task.id)).toMatchObject({ state: "failed" });
  expect(existsSync(task.worktree)).toBeTrue();
  expect((await inspectTaskCompletion({ prisma: db.prisma, config, taskId: task.id })).receipts).toMatchObject([{ outcome: "failed", attempts: 4 }]);

  rmSync(path.join(directory, "broken"));
  await move("Done", "completed"); await run();
  expect(await job(task.id)).toMatchObject({ state: "done", attempts: 1 });
});

test.each([
  ["an open file", { assertIdle: async () => { throw new Error("A process still holds the linked worktree"); } }],
  ["an unreadable issue", { readIssue: async () => null }],
  ["a command that leaves the worktree", { run: async () => "all good" }],
] as const)("%s is a failure that removes nothing", async (_name, overrides) => {
  const task = await env("one");
  await move("Done", "completed"); await run(overrides);
  expect(await job(task.id)).toMatchObject({ state: "queued", attempts: 1 });
  expect(deletes()).toEqual([]);
  expect(existsSync(task.worktree)).toBeTrue();
});

test("without the setting, or for a worktree the server created, closing changes nothing", async () => {
  const task = await env("one");
  const setting = repository.cleanupOnClose!;
  delete repository.cleanupOnClose;
  expect(await move("Done", "completed")).toEqual({ kind: "ignored" });
  expect(await db.prisma.closeCleanup.count()).toBe(0);

  repository.cleanupOnClose = setting;
  await db.prisma.remoteTask.update({ where: { id: task.id }, data: { worktreeFromCommand: false } });
  expect(await move("Done", "completed")).toEqual({ kind: "ignored" });
  expect(await db.prisma.closeCleanup.count()).toBe(0);

  // Removing the setting also stops a job that is already waiting.
  await db.prisma.remoteTask.update({ where: { id: task.id }, data: { worktreeFromCommand: true } });
  await move("Done", "completed");
  delete repository.cleanupOnClose;
  await run();
  expect(await job(task.id)).toMatchObject({ state: "stopped" });
  expect([deletes(), events]).toEqual([[], []]);
});

test("a job queued before the setting was removed is stopped, so its task isn't blocked", async () => {
  const task = await env("one");
  await move("Done", "completed");
  delete repository.cleanupOnClose;
  const stop = startCloseCleanup({ prisma: db.prisma, config, runtime });
  while ((await job(task.id))!.state === "queued") await Bun.sleep(5);
  await stop();
  expect(await job(task.id)).toMatchObject({ state: "stopped" });
});

test("an env this server never confirmed is left alone, because it may be someone else's", async () => {
  repository.worktreeCommand = ["bash", "-c", "echo 'env already exists'; exit 1", "new"];
  const task = await beginTask(db.prisma, { requestKey: "one", repository, machineId: config.machine, connectionId: config.activeConnectionId, issueIdentifier: "ENG-1", branchName: "one" });
  await expect(provisionTaskWorktree(db.prisma, task.id, repository, "one")).rejects.toThrow("env already exists");
  await move("Done", "completed"); await run();
  expect(await job(task.id)).toMatchObject({ state: "stopped", detail: expect.stringContaining("No env was confirmed") });
  expect(deletes()).toEqual([]);
});

test("a paused task keeps its env until the owner resumes it", async () => {
  const task = await env("one");
  await db.prisma.remoteTask.update({ where: { id: task.id }, data: { ownerPaused: true } });
  await move("Done", "completed"); await run();
  expect(await job(task.id)).toMatchObject({ state: "queued", attempts: 0 });
  expect([deletes(), events]).toEqual([[], []]);
  await db.prisma.remoteTask.update({ where: { id: task.id }, data: { ownerPaused: false } });
  await run();
  expect(existsSync(task.worktree)).toBeFalse();
});

test("a shutdown stops the command and its children, and the next start runs it again", async () => {
  const task = await env("one");
  const pid = path.join(directory, "pid");
  repository.cleanupOnClose!.command = ["bash", "-c", `(trap "sleep 0.5; exit" TERM; while :; do sleep 0.05; done) & echo $! > "${pid}"; wait`, "delete"];
  await move("Done", "completed");
  const stopping = new AbortController(), running = run({}, stopping.signal);
  while (!existsSync(pid) || !readFileSync(pid, "utf8").trim()) await Bun.sleep(5);
  stopping.abort();
  await stopRepositoryCommands();
  await running;
  expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  expect(await job(task.id)).toMatchObject({ state: "queued", attempts: 0 });
  repository.cleanupOnClose!.command = ["bash", "scripts/delete.sh"];
  await run();
  expect(existsSync(task.worktree)).toBeFalse();
});

test("an older or repeated delivery does not queue again, and only the branch's newest task may remove its env", async () => {
  const old = await env("one");
  await move("Done", "completed", clock += 10);
  await move("In Progress", "started"); await run();
  await move("Done", "completed", clock - 1);
  expect(await job(old.id)).toMatchObject({ state: "stopped" });

  await db.prisma.remoteTask.update({ where: { id: old.id }, data: { phase: "closed", worktreePath: null, createdAt: new Date(0) } });
  const newer = await beginTask(db.prisma, { requestKey: "newer", repository, machineId: config.machine, connectionId: config.activeConnectionId, issueIdentifier: "ENG-1", branchName: "one" });
  await db.prisma.remoteTask.update({ where: { id: newer.id }, data: { worktreePath: old.worktree, worktreeFromCommand: true } });
  runtime.sessions.get(old.session)!.status = "active";
  clock += 100; await move("Done", "completed"); await run();
  expect(await job(old.id)).toMatchObject({ state: "stopped", detail: `Task ${newer.id} now owns branch one` });
  expect(await job(newer.id)).toMatchObject({ state: "queued" });
  expect(deletes()).toEqual([]);
});

test("the setting is off by default and needs worktreeCommand", () => {
  expect(parseRepoConfig({}).cleanupOnClose).toBeUndefined();
  expect(() => parseRepoConfig({ cleanupOnClose: { command: ["delete"] } })).toThrow("requires worktreeCommand");
  expect(parseRepoConfig({ worktreeCommand: ["new"], worktreeCommandRoot: "~/envs", cleanupOnClose: { command: ["delete"] } }).cleanupOnClose).toEqual({ command: ["delete"], ignoreProcesses: [] });
});
