import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ServerConfig } from "../../../../lib/config.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import type { AgentSessionRuntime, ProviderId } from "../../../../types/runtime/index.ts";
import { createApp } from "../../app.ts";
import { createAcpxSessionRuntime } from "../../transports/acpx/session-runtime.ts";
import { delegateSession } from "../launches/delegate.ts";
import { fetchRouteCandidates, isEligibleCandidate } from "../sessions/selection/find-candidates.ts";

/** The real server routes, acpx and delta-acp; only the Delta CLI is fake. */
const FAKE_DELTA = path.resolve(import.meta.dir, "../../../../test-support/fake-delta.ts");
const WARM_ACP = path.resolve(import.meta.dir, "../../../../test-support/warm-acp-provider.ts");
const VARIABLES = ["DELTA_CLI", "FAKE_DELTA_DIR", "WARM_ACP_LOG"] as const;

let root: string;
let fake: string;
let db: TestDatabase;
let config: ServerConfig;
let runtime: AgentSessionRuntime;
let app: ReturnType<typeof createApp>;
let environment: Array<string | undefined>;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "delta-provider-")));
  fake = path.join(root, "fake");
  mkdirSync(fake);
  mkdirSync(path.join(root, "project"));
  environment = VARIABLES.map((name) => process.env[name]);
  process.env.DELTA_CLI = FAKE_DELTA;
  process.env.FAKE_DELTA_DIR = fake;
  process.env.WARM_ACP_LOG = path.join(root, "warm.jsonl");
  db = await createTestDatabase();
  config = testConfig({
    installRoot: root,
    acpxStateDir: path.join(root, "acpx"),
    // No command for Delta: it must run the one in this repo.
    acpxAgentCommands: { codex: [process.execPath, WARM_ACP], claude: [process.execPath, WARM_ACP] },
  });
  config.repository = { ...config.repository, root, worktreeRoot: root };
  config.repositories = { [config.repository.id]: config.repository };
  start();
});

afterEach(async () => {
  await runtime.shutdown();
  await db.cleanup();
  VARIABLES.forEach((name, index) => {
    if (environment[index] === undefined) delete process.env[name];
    else process.env[name] = environment[index];
  });
  rmSync(root, { recursive: true, force: true });
});

function start() {
  runtime = createAcpxSessionRuntime(db.prisma, config);
  app = createApp({ config, prisma: db.prisma, agentRuntime: runtime });
}

const request = (route: string, body?: object) =>
  app.request(route, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
const launch = (harness: ProviderId, extra: object = {}) =>
  request("/api/launches", {
    issueIdentifier: "ART-1", harness, prompt: "Fix the bug", machine: config.machine,
    worktreePath: path.join(root, "project"), lifecycle: "persistent", role: "primary", launchKey: `test:${harness}`, ...extra,
  });

const emit = (...events: object[]) =>
  appendFileSync(path.join(fake, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
const answer = (id: string, text: string) =>
  emit(
    { type: "turn", state: "running", turn_id: "t" },
    { type: "item", item: { id, kind: "agent_message", content: { text } } },
    { type: "turn", state: "idle", turn_id: null },
  );
const calls = (command: string): string[][] => {
  const file = path.join(fake, "calls.jsonl");
  return existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).args as string[]).filter((args) => args.join(" ").startsWith(command))
    : [];
};
const sent = (count: number) => until(() => calls("thread send").length >= count && existsSync(path.join(fake, "events.jsonl")) && readFileSync(path.join(fake, "events.jsonl"), "utf8").includes(`"sent-${count}"`));
const idle = (id: string) => until(async () =>
  (await runtime.getSession(id))?.status === "idle" && runtime.observeSessionActivity!(id).state === "unknown");

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1500; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
}
const threadLinks = (sessionId: string) =>
  db.prisma.runtimeSessionResourceLink.findMany({ where: { runtimeSessionId: sessionId, provider: "delta" } });

async function launchAndAnswer(extra: object = {}): Promise<string> {
  const response = await launch("delta", extra);
  expect(response.status).toBe(201);
  const { sessionId } = (await response.json()) as { sessionId: string };
  await sent(1);
  answer("answer-1", "Fixed");
  await idle(sessionId);
  return sessionId;
}

describe("a Delta session", () => {
  test("a turn's output is what the agent said last, and its history has everything", async () => {
    const sessionId = await launchAndAnswer();
    const enqueued = runtime.enqueue({ sessionId, text: "Look into it", requestId: "look" });
    await sent(2);
    emit(
      { type: "turn", state: "running", turn_id: "u" },
      { type: "item", item: { id: "u-1", kind: "agent_message", content: { text: "I'm checking." } } },
      { type: "item", item: { id: "u-2", kind: "tool_call", content: { toolCallId: "tool", title: "Read", kind: "read", status: "completed" } } },
      { type: "item", item: { id: "u-3", kind: "agent_message", content: { text: "Nothing is wrong." } } },
      { type: "turn", state: "idle", turn_id: null },
    );
    await enqueued;
    await until(async () => (await runtime.output(sessionId)) === "Nothing is wrong.");
    expect((await runtime.history(sessionId)).at(-1)!.text).toContain("I'm checking.");
  }, 20_000);

  test("launches with its model and returns the thread, which it saves as a link", async () => {
    const response = await launch("delta", { model: "anthropic/claude-opus-5" });
    const body = (await response.json()) as { sessionId: string; deltaThreadId: string };
    expect(response.status).toBe(201);
    expect(body.deltaThreadId).toBe("main-thread");
    expect(calls("thread create")[0]).toEqual(["thread", "create", "--title=Fix the bug", "--model", "anthropic/claude-opus-5", "--organization", "org_mine", "--visibility", "private"]);
    expect(await runtime.getSession(body.sessionId)).toMatchObject({ agent: "delta" });

    // Launching again changes nothing and has the same answer.
    const again = await launch("delta", { model: "anthropic/claude-opus-5" });
    expect(await again.json()).toMatchObject({ sessionId: body.sessionId, deltaThreadId: "main-thread" });

    await sent(1);
    answer("answer-1", "Fixed");
    await idle(body.sessionId);
    expect(await runtime.output(body.sessionId)).toBe("Fixed");
    expect(calls("thread send")).toHaveLength(1);

    const { session } = (await (await request(`/api/sessions/${body.sessionId}`)).json()) as { session: { resourceLinks: object[] } };
    expect(session.resourceLinks).toContainEqual(expect.objectContaining({ provider: "delta", resourceType: "thread", externalId: "main-thread", endedAt: null }));
    expect(await threadLinks(body.sessionId)).toHaveLength(1);
  });

  test("resumes in the same thread after the server restarts", async () => {
    const sessionId = await launchAndAnswer();
    await runtime.shutdown();
    start();

    const turn = runtime.startTurn({ sessionId, text: "And the tests" });
    await sent(2);
    answer("answer-2", "Tests pass");
    expect(await turn.result).toMatchObject({ status: "completed" });
    expect(await runtime.output(sessionId)).toBe("Tests pass");
    expect(calls("thread create").filter((args) => !args.includes("--source"))).toHaveLength(1);
    expect(await threadLinks(sessionId)).toHaveLength(1);
  });

  test("fails to launch with a clear message when Delta is signed out, and other providers still work", async () => {
    writeFileSync(path.join(fake, "signed-out"), "");
    const response = await launch("delta");
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: string }).error).toContain("Delta is signed out. Sign in from the Delta app");
    expect(calls("thread create")).toEqual([]);

    for (const provider of ["codex", "claude"] as const) {
      const other = await launch(provider);
      expect(other.status).toBe(201);
      const body = (await other.json()) as { sessionId: string };
      expect(body).not.toHaveProperty("deltaThreadId");
      await until(async () => (await runtime.output(body.sessionId))?.startsWith("continued") ?? false);
      await idle(body.sessionId);
    }
  });

  test("keeps its thread to itself when it delegates or moves to another provider", async () => {
    const sessionId = await launchAndAnswer();
    const child = await delegateSession({ parentSessionId: sessionId, prompt: "Check it", provider: "codex" }, { prisma: db.prisma, runtime });
    expect(await threadLinks(child.id)).toEqual([]);
    expect(await db.prisma.runtimeSessionResourceLink.count({ where: { runtimeSessionId: child.id, provider: "linear" } })).toBe(1);
    await until(async () => (await runtime.output(child.id)) !== null);
    await idle(child.id);

    expect(await runtime.switchAgent(sessionId, "codex")).toMatchObject({ agent: "codex" });
    expect((await threadLinks(sessionId))[0]!.endedAt).not.toBeNull();
  });
});

describe("linking a thread that's already running", () => {
  const checkout = (name: string, branch = "fix-art-1") => {
    const folder = path.join(root, name);
    mkdirSync(folder, { recursive: true });
    Bun.spawnSync(["git", "init", "-q", "-b", branch], { cwd: folder });
    return folder;
  };
  const link = async (extra: object = {}) => {
    const response = await request("/api/sessions/link", {
      issue: "ART-1", provider: "delta", nativeSessionId: "main-thread", worktreePath: path.join(root, "project"),
      branch: "fix-art-1", machine: config.machine, ...extra,
    });
    return { status: response.status, ...((await response.json()) as { sessionId: string; error: string; openSessionId?: string }) };
  };
  const oldConversation = (state: "running" | "idle") => emit(
    { type: "item", item: { id: "old-user", kind: "user_message", content: { text: "old question" } } },
    { type: "item", item: { id: "old", kind: "agent_message", content: { text: "old answer" } } },
    { type: "turn", state, turn_id: null },
  );
  const comment = async (sessionId: string, count: number, text: string) => {
    await runtime.enqueue({ sessionId, text: `comment ${count}`, requestId: `comment-${count}` });
    await sent(count);
    answer(`answer-${count}`, text);
    await until(async () => (await db.prisma.runtimeInstruction.findUnique({ where: { id: `comment-${count}` } }))?.state === "completed");
  };
  const ownThreads = () => calls("thread create").filter((args) => !args.includes("--source"));

  beforeEach(() => void checkout("project"));

  test("only reads the thread, and makes a session that the issue's comments go to", async () => {
    oldConversation("running");
    const { status, sessionId } = await link({ connectionId: config.activeConnectionId });
    expect(status).toBe(201);
    expect([...calls("thread"), ...calls("worktree")]).toEqual([["thread", "watch", "main-thread"]]);

    expect(await runtime.getSession(sessionId)).toMatchObject({ agent: "delta", status: "idle", role: "primary", lifecycle: "persistent", acpxRecordId: null });
    const links = await db.prisma.runtimeSessionResourceLink.findMany({ where: { runtimeSessionId: sessionId }, orderBy: { provider: "asc" } });
    expect(links).toMatchObject([
      { provider: "delta", connectionId: "local", resourceType: "thread", externalId: "main-thread", relationship: "runs", endedAt: null },
      { provider: "linear", connectionId: config.activeConnectionId, resourceType: "issue-identifier", externalId: "ART-1", relationship: "handles", endedAt: null },
    ]);
    const candidates = await fetchRouteCandidates(config, db.prisma, "ART-1");
    expect(candidates.filter((candidate) => isEligibleCandidate(config, candidate)).map((candidate) => candidate.agentIssueId)).toEqual([sessionId]);
  });

  test("comments are answered in that thread without its history, also after a restart", async () => {
    oldConversation("idle");
    const { sessionId } = await link();
    await comment(sessionId, 1, "first");
    expect(await runtime.output(sessionId)).toBe("first");
    expect(await runtime.history(sessionId)).toEqual([{ role: "user", text: "comment 1" }, { role: "agent", text: "first" }]);

    await idle(sessionId);
    await runtime.shutdown();
    answer("in-the-app", "typed in Delta meanwhile");
    start();
    expect((await link()).sessionId).toBe(sessionId);
    await comment(sessionId, 2, "second");
    expect(await runtime.output(sessionId)).toBe("second");
    expect(ownThreads()).toEqual([]);
    expect(await threadLinks(sessionId)).toHaveLength(1);
  }, 20_000);

  test("a comment waits for the thread's own turn", async () => {
    oldConversation("running");
    const { sessionId } = await link();
    await runtime.enqueue({ sessionId, text: "comment", requestId: "comment" });
    await until(async () => (await runtime.getSession(sessionId))?.status === "active");
    await Bun.sleep(1000);
    expect(calls("thread send")).toEqual([]);
    emit({ type: "turn", state: "idle", turn_id: null });
    await sent(1);
    answer("new", "new answer");
    await idle(sessionId);
    expect(await runtime.output(sessionId)).toBe("new answer");
  }, 20_000);

  test("linking again, even at once, gives the same session", async () => {
    const both = await Promise.all([link(), link()]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(both[0]!.sessionId).toBe(both[1]!.sessionId);
    expect(await db.prisma.runtimeSession.count()).toBe(1);
  });

  test("a launched session's thread is already linked", async () => {
    const sessionId = await launchAndAnswer();
    expect(await link()).toMatchObject({ status: 200, sessionId });
  });

  test("an issue with another open session is refused, or replaces it", async () => {
    const { sessionId: old } = (await (await launch("codex")).json()) as { sessionId: string };
    await until(async () => (await runtime.output(old)) !== null);
    await idle(old);
    const refused = await link();
    expect(refused).toMatchObject({ status: 409, openSessionId: old });
    expect(refused.error).toContain(`ART-1 already has an open session: ${old}`);

    // The old session stays open when the thread can't be linked.
    expect((await link({ replace: true, nativeSessionId: "no-thread" })).status).toBe(502);
    expect(await runtime.getSession(old)).toMatchObject({ status: "idle" });

    expect((await link({ replace: true })).status).toBe(201);
    expect(await runtime.getSession(old)).toMatchObject({ status: "closed" });
  }, 20_000);

  test("a thread that belongs to another issue is refused, or moves to the new one", async () => {
    const { sessionId } = await link();
    expect(await link({ issue: "ART-2" })).toMatchObject({ status: 409, openSessionId: sessionId });
    const moved = await link({ issue: "ART-2", replace: true });
    expect(moved.status).toBe(201);
    expect(await runtime.getSession(sessionId)).toMatchObject({ status: "closed" });
  });

  test("a thread that moved folder keeps its session", async () => {
    const { sessionId } = await link();
    const second = checkout("second", "other-branch");
    expect(await link({ worktreePath: second, branch: "other-branch" })).toMatchObject({ status: 200, sessionId });
    await comment(sessionId, 1, "first");
    await idle(sessionId);

    const third = checkout("third");
    expect(await link({ worktreePath: third })).toMatchObject({ status: 200, sessionId });
    expect(await runtime.getSession(sessionId)).toMatchObject({ cwd: third, worktreePath: third, status: "idle" });
    await comment(sessionId, 2, "second");
    expect((await runtime.history(sessionId)).map(({ text }) => text)).toEqual(["comment 1", "first", "comment 2", "second"]);
    expect(ownThreads()).toEqual([]);
  }, 20_000);

  test("a thread can't move folder while it's answering a comment", async () => {
    const { sessionId } = await link();
    await runtime.enqueue({ sessionId, text: "comment" });
    await sent(1);
    expect((await link({ worktreePath: checkout("second") })).error).toContain("is answering a message");
    answer("a", "done");
    await idle(sessionId);
  }, 20_000);

  test("connects to the mirror that session events made", async () => {
    const mirror = await db.prisma.sessionMirror.create({ data: { sessionKey: "main-thread", externalId: "agent-issue" } });
    const { sessionId } = await link();
    expect(await db.prisma.runtimeSession.findUnique({ where: { id: sessionId } })).toMatchObject({ sessionMirrorId: mirror.id });

    // The mirror follows the thread to its next session.
    const { sessionId: next } = await link({ issue: "ART-2", replace: true });
    expect(await db.prisma.runtimeSession.findUnique({ where: { id: next } })).toMatchObject({ sessionMirrorId: mirror.id });
    expect(await db.prisma.sessionMirror.count()).toBe(1);
  });

  test("closing leaves the thread alone, and it can be linked again", async () => {
    oldConversation("running");
    const { sessionId } = await link();
    expect((await request(`/api/sessions/${sessionId}/close`, {})).status).toBe(200);
    expect(await runtime.getSession(sessionId)).toMatchObject({ status: "closed" });

    // Also with a comment that's waiting for the thread's own turn.
    const { status, sessionId: next } = await link();
    expect(status).toBe(201);
    expect(next).not.toBe(sessionId);
    await runtime.enqueue({ sessionId: next, text: "comment" });
    await until(async () => (await runtime.getSession(next))?.status === "active");
    await Bun.sleep(500);
    expect((await request(`/api/sessions/${next}/close`, {})).status).toBe(200);
    expect(calls("thread").filter(([, name, thread]) => thread === "main-thread" && ["stop", "send", "delete", "archive"].includes(name!))).toEqual([]);
  }, 20_000);

  test("closing during an answer stops that answer only", async () => {
    const { sessionId } = await link();
    await runtime.enqueue({ sessionId, text: "comment" });
    await sent(1);
    emit({ type: "turn", state: "running", turn_id: "t" });
    await until(async () => (await runtime.getSession(sessionId))?.status === "active");
    await Bun.sleep(200);
    expect((await request(`/api/sessions/${sessionId}/close`, {})).status).toBe(200);
    await until(() => calls("thread stop").length > 0);
    await Bun.sleep(300);
    expect(calls("thread stop")).toEqual([["thread", "stop", "main-thread"]]);
    expect(calls("thread delete")).toEqual([]);
  }, 20_000);

  test("says what's wrong", async () => {
    for (const provider of ["codex", "claude"]) {
      expect(await link({ provider })).toMatchObject({ status: 400, error: expect.stringContaining("Only Delta threads can be linked") });
    }
    expect((await link({ branch: "another" })).error).toContain("is on fix-art-1, not another");
    expect((await link({ worktreePath: path.join(root, "missing") })).error).toContain("Couldn't read the branch");
    expect((await link({ worktreePath: "/elsewhere" })).error).toContain("not inside a configured repository");
    expect((await link({ worktreePath: "project" })).status).toBe(400);
    expect((await link({ machine: "macbook-pro" })).error).toContain("Link the thread on macbook-pro");
    expect((await link({ nativeSessionId: "no-thread" })).error).toContain("Couldn't open Delta thread no-thread");
    writeFileSync(path.join(fake, "signed-out"), "");
    expect((await link()).error).toContain("Delta is signed out");
    expect(await db.prisma.runtimeSession.count()).toBe(0);
  });

  test("refuses an issue whose comments would go somewhere else", async () => {
    await db.prisma.remoteTask.create({ data: {
      requestKey: "task", repositoryId: config.repository.id, machineId: config.machine, connectionId: config.activeConnectionId,
      issueIdentifier: "ART-1", branchName: "fix-art-1", toolingRoot: root, toolingRevision: "none",
    } });
    expect(await link()).toMatchObject({ status: 409, error: expect.stringContaining("ART-1 has an open task") });
  });
});

test("Codex and Claude sessions resume after the server restarts", async () => {
  for (const provider of ["codex", "claude"] as const) {
    const { sessionId } = (await (await launch(provider)).json()) as { sessionId: string };
    await until(async () => (await runtime.output(sessionId)) !== null);
    await idle(sessionId);
    const before = await runtime.getSession(sessionId);
    await runtime.shutdown();
    start();
    expect(await runtime.startTurn({ sessionId, text: "Continue" }).result).toMatchObject({ status: "completed" });
    await idle(sessionId);
    expect(await runtime.getSession(sessionId)).toMatchObject({ agent: provider, acpxSessionId: before!.acpxSessionId });
  }
});
