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
const sent = (count: number) => until(() => calls("thread send").length >= count && readFileSync(path.join(fake, "events.jsonl"), "utf8").includes(`"sent-${count}"`));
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
  test("launches with its model and returns the thread, which it saves as a link", async () => {
    const response = await launch("delta", { model: "anthropic/claude-opus-5" });
    const body = (await response.json()) as { sessionId: string; deltaThreadId: string };
    expect(response.status).toBe(201);
    expect(body.deltaThreadId).toBe("main-thread");
    expect(calls("thread create")[0]).toEqual(["thread", "create", "--title=Fix the bug", "--model", "anthropic/claude-opus-5"]);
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
