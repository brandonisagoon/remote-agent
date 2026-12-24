import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AcpxAgentHost } from "../../apps/host/agent-host.ts";
import { createAcpxSessionRuntime } from "../../apps/server/transports/acpx/index.ts";
import { testConfig } from "../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../test-support/db.ts";
import type { AgentHost } from "../../types/runtime/agent-host.ts";

/** Asks for permission, then for input, and says what it was told. Never finishes a prompt that says "hang". */
const AGENT = `
const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\\n");
const sessionId = "asking-agent";
let prompt, permission;
const finish = (stopReason) => { send({ id: prompt, result: { stopReason } }); prompt = undefined; };
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === "permission") {
    permission = result.outcome.optionId;
    return send({ id: "input", method: "elicitation/create", params: { sessionId, mode: "form", message: "Which?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } });
  }
  if (id === "input") {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: permission + " " + result.content.name } } } });
    return finish("end_turn");
  }
  if (method === "session/cancel" && prompt !== undefined) return finish("cancelled");
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === "session/new") return send({ id, result: { sessionId } });
  if (method !== "session/prompt") return send({ id, result: {} });
  prompt = id;
  if (JSON.stringify(params.prompt).includes("hang")) return;
  send({ id: "permission", method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "tool", kind: "edit", title: "Edit" },
    options: [{ optionId: "yes", kind: "allow_once", name: "Yes" }, { optionId: "no", kind: "reject_once", name: "No" }] } });
}).on("close", () => process.exit(0));
`;

/** Passes everything through JSON, as a socket would, and fails if that changes it. */
function overJson(host: AgentHost, crossed: Set<string>): AgentHost {
  const cross = <T>(name: string, value: T): T => {
    crossed.add(name);
    if (value === undefined) return value;
    const copy = JSON.parse(JSON.stringify(value));
    expect(copy).toEqual(value);
    return copy;
  };
  return new Proxy(host, { get: (target, name: keyof AgentHost) => {
    if (name === "subscribe") return (listener: Parameters<AgentHost["subscribe"]>[0]) => target.subscribe((event) => listener(cross(event.kind, event)));
    if (!(name in target)) return undefined;
    return async (request: { requestId: string }) => {
      expect(request.requestId).toBeString();
      return cross(name, await (target[name] as (request: unknown) => Promise<unknown>)(cross(name, request)));
    };
  } });
}

let db: TestDatabase, directory: string;
beforeEach(async () => { db = await createTestDatabase(); directory = await mkdtemp(path.join(tmpdir(), "agent-host-")); });
afterEach(async () => { await db.cleanup(); await rm(directory, { recursive: true, force: true }); });

async function runtimeWith(wrap: (host: AcpxAgentHost) => Partial<AgentHost>) {
  const script = path.join(directory, "agent.cjs");
  await writeFile(script, AGENT);
  const config = testConfig({ acpxStateDir: path.join(directory, "acpx"), installRoot: directory, acpxAgentCommands: { codex: [process.execPath, script] } });
  config.repository = { ...config.repository, root: directory, worktreeRoot: directory };
  config.repositories = { [config.repository.id]: config.repository };
  const inner = new AcpxAgentHost({ stateDir: config.acpxStateDir, installRoot: directory });
  const changed = wrap(inner);
  const host = new Proxy<AgentHost>(inner, { get: (target, name: keyof AgentHost) => changed[name] ?? (target[name] as (() => unknown) | undefined)?.bind(target) });
  const runtime = createAcpxSessionRuntime(db.prisma, config, { host });
  return { runtime, session: await runtime.ensureSession({ sessionKey: "one", agent: "codex", cwd: directory }) };
}
const phases = async (requestId: string) => (await db.prisma.runtimeLifecycleEvent.findMany({ where: { requestId } })).map(({ phase }) => phase);

test("a turn cancelled before its agent got the prompt is cancelled, not failed", async () => {
  const { runtime, session } = await runtimeWith((host) => ({
    startTurn: async (request) => {
      await host.startTurn(request);
      await host.cancelTurn({ requestId: "cancel", sessionId: request.sessionId, turnId: request.requestId });
    },
  }));
  try {
    const turn = runtime.startTurn({ sessionId: session.id, text: "hang" });
    expect(await turn.result).toEqual({ status: "cancelled", stopReason: "cancelled" });
    while ((await phases(turn.requestId)).length === 0) await Bun.sleep(10);
    expect(await phases(turn.requestId)).toEqual(["cancelled"]);
    expect((await runtime.getSession(session.id))?.status).toBe("idle");
  } finally { await runtime.shutdown(); }
}, 30_000);

test("a turn whose host restarted after resuming the agent still starts", async () => {
  let starts = 0;
  const { runtime, session } = await runtimeWith((host) => ({
    confirmEvents: async () => {},
    startTurn: async (request) => {
      if (++starts === 1) {
        await host.closeSession({ requestId: "stop", sessionId: request.sessionId, reason: "Restarted", keepConversation: true });
        await host.forgetSession({ requestId: "forget", sessionId: request.sessionId, what: "everything" });
      }
      await host.startTurn(request);
    },
  }));
  try {
    const turn = runtime.startTurn({ sessionId: session.id, text: "ask", onElicitation: async () => ({ action: "accept", content: { name: "me" } }) });
    expect((await turn.result).status).toBe("completed");
    expect(starts).toBe(2);
  } finally { await runtime.shutdown(); }
}, 90_000);

test("everything between the server and the agent host survives JSON", async () => {
  const script = path.join(directory, "agent.cjs");
  await writeFile(script, AGENT);
  const config = testConfig({ acpxStateDir: path.join(directory, "acpx"), installRoot: directory, acpxAgentCommands: { codex: [process.execPath, script] } });
  config.repository = { ...config.repository, root: directory, worktreeRoot: directory };
  config.repositories = { [config.repository.id]: config.repository };
  const crossed = new Set<string>(), asked: string[] = [];
  const runtime = createAcpxSessionRuntime(db.prisma, config, {
    host: overJson(new AcpxAgentHost({ stateDir: config.acpxStateDir, installRoot: directory }), crossed),
    onPermissionRequest: async ({ sessionId, raw }) => { asked.push(sessionId, raw.toolCall.toolCallId); return { outcome: "reject_once" }; },
  });
  try {
    const session = await runtime.ensureSession({ sessionKey: "asking", agent: "codex", cwd: directory });
    const turn = runtime.startTurn({ sessionId: session.id, text: "ask", onElicitation: async (request) => ({ action: "accept", content: { name: `answer to ${request.message}` } }) });
    expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
    expect(asked).toEqual([session.id, "tool"]);
    expect(await runtime.output(session.id)).toBe("no answer to Which?");

    const hanging = runtime.startTurn({ sessionId: session.id, text: "hang" });
    while (!(await db.prisma.runtimeLifecycleEvent.findFirst({ where: { requestId: hanging.requestId, phase: "started" } }))) await Bun.sleep(20);
    await hanging.cancel("Enough");
    expect(await hanging.result).toEqual({ status: "cancelled", stopReason: "cancelled" });

    await runtime.setMode(session.id, "plan");
    await runtime.moveSession!(session.id, directory);
    await runtime.close(session.id, "Done");
  } finally { await runtime.shutdown(); }
  expect([...crossed].sort()).toEqual(expect.arrayContaining(["answerQuestion", "assertStopped", "cancelTurn", "closeSession", "forgetSession", "moveSession", "ownedSessions",
    "question", "readHistory", "readRecord", "setMode", "startSession", "startTurn", "turnFinished", "turnStarted", "update"]));
}, 30_000);
