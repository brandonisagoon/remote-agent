import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

import { testConfig } from "../../../test-support/config.ts";
import type { AgentRuntimeEvent, AgentRuntimeTurn, AgentSessionRuntime } from "../../../types/runtime/index.ts";
import { startAcpIpcServer } from "./ipc-server.ts";
import { SharedTurns } from "./shared-turns.ts";

const SESSION = { id: "session", name: "Session", cwd: "/repo", agent: "delta", configOptions: [], usage: null };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const listeners = new Set<(event: AgentRuntimeEvent) => void>();
  const emit = (event: AgentRuntimeEvent) => { for (const listener of listeners) listener(event); };
  let turns = 0;
  const runtime = {
    subscribeAll: (listener: (event: AgentRuntimeEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    getSession: async () => SESSION,
    history: async () => [],
    startTurn: ({ sessionId }: { sessionId: string }): AgentRuntimeTurn => {
      const requestId = `turn-${++turns}`;
      const update = says(sessionId, requestId, "Hello");
      async function* events() {
        started(sessionId, requestId);
        emit(update);
        yield update;
        await Bun.sleep(5);
        emit(over(sessionId, requestId));
      }
      return { requestId, events: events(), result: Promise.resolve({ status: "completed" }), cancel: async () => {} };
    },
  } as unknown as AgentSessionRuntime;
  const instructions: Record<string, string> = { comment: "A comment", "continue:1": "Carry on" };
  const prisma = { runtimeInstruction: { findUnique: async ({ where }: { where: { id: string } }) => (instructions[where.id] ? { text: instructions[where.id] } : null) } };
  const shared = new SharedTurns(prisma as never, runtime);
  const started = (sessionId: string, requestId: string, createdAt = Date.now()) => emit({ kind: "turn", id: `${requestId}:started`, sessionId, requestId, createdAt, phase: "started" });
  const home = mkdtempSync(path.join(tmpdir(), "ra-shared-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const config = { ...testConfig(), acpIpcPath: path.join(home, "acp.sock") };
  const server = await startAcpIpcServer({ config, runtime, prisma: prisma as never, shared });
  cleanups.push(() => server.close());
  const client = async () => {
    const seen: string[] = [];
    const socket = createConnection(config.acpIpcPath);
    const handler = { requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }), sessionUpdate: async ({ update }: acp.SessionNotification) => {
      if ("content" in update && update.content && "text" in update.content) seen.push(`${update.sessionUpdate === "user_message_chunk" ? "> " : ""}${update.content.text}`);
    } };
    const agent = new acp.ClientSideConnection(() => handler, acp.ndJsonStream(Writable.toWeb(socket), Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>));
    await agent.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
    return { seen, socket, agent };
  };
  return { client, started, emit };
}
const says = (sessionId: string, requestId: string, text: string): AgentRuntimeEvent =>
  ({ kind: "update", id: `${requestId}:0`, sessionId, requestId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }) as AgentRuntimeEvent;
const over = (sessionId: string, requestId: string): AgentRuntimeEvent => ({ kind: "turn", id: `${requestId}:completed`, sessionId, requestId, createdAt: Date.now(), phase: "completed" });
const open = { sessionId: "session", cwd: "/repo", mcpServers: [] };

test("a prompt shows up in the other clients that have the session open, and once in its own", async () => {
  const f = await fixture();
  const [asking, watching, elsewhere] = [await f.client(), await f.client(), await f.client()];
  await asking.agent.loadSession(open);
  await watching.agent.loadSession(open);
  await asking.agent.prompt({ sessionId: "session", prompt: [{ type: "text", text: "Hi" }] });
  await Bun.sleep(20);
  expect(asking.seen).toEqual(["Hello"]);
  expect(watching.seen).toEqual(["> Hi", "Hello"]);
  expect(elsewhere.seen).toEqual([]);
});

test("a comment's turn is shown from its start or not at all", async () => {
  const f = await fixture();
  const [early, late, gone] = [await f.client(), await f.client(), await f.client()];
  await early.agent.loadSession(open);
  await gone.agent.loadSession(open);
  gone.socket.destroy();
  await Bun.sleep(20);
  f.started("session", "comment");
  await Bun.sleep(20);
  await late.agent.loadSession(open);
  f.emit(says("session", "comment", "Answer"));
  f.emit(over("session", "comment"));
  await Bun.sleep(20);
  expect(early.seen).toEqual(["> A comment", "Answer"]);
  expect(late.seen).toEqual([]);
  expect(gone.seen).toEqual([]);
});

test("turns from before the server started, and ones that continue another, aren't repeated", async () => {
  const f = await fixture();
  const { agent, seen } = await f.client();
  await agent.loadSession(open);
  f.started("session", "comment", Date.now() - 60_000);
  f.emit(says("session", "comment", "Again"));
  for (const continuation of ["comment:retry:1", "continue:1"]) {
    f.started("session", continuation);
    f.emit(says("session", continuation, "Again"));
  }
  await Bun.sleep(20);
  expect(seen).toEqual([]);
});
