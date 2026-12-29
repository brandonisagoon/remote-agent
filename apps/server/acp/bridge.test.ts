import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, expect, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk";

import { testConfig } from "../../../test-support/config.ts";
import { startAcpBridge } from "./bridge.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), "acp-bridge-"));
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }));
  const updates: acp.SessionNotification[] = [];
  const callbacks: string[] = [];
  const config = testConfig({ configFile: `${directory}/config.json`, acpIpcPath: `${directory}/acp.sock` });
  const sessions: acp.SessionInfo[] = [{ sessionId: "saved", cwd: "/workspace", title: "Saved" }];
  const calls: Array<{ method: string; params: unknown }> = [];
  const sockets = new Set<Socket>();
  const state = { dropLoad: false, dropPrompt: false };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    new acp.AgentSideConnection((client) => ({
      async initialize(params) {
        calls.push({ method: "initialize", params });
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false }, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        };
      },
      async authenticate() { return {}; },
      async listSessions(params) {
        const visible = sessions.filter((session) => !params.cwd || session.cwd === params.cwd);
        const start = Number(params.cursor ?? 0);
        return { sessions: visible.slice(start, start + 1), nextCursor: start + 1 < visible.length ? String(start + 1) : null };
      },
      async newSession(params) {
        calls.push({ method: "new", params });
        const sessionId = `new-${sessions.length}`;
        sessions.push({ sessionId, cwd: params.cwd });
        return { sessionId };
      },
      async loadSession(params) {
        calls.push({ method: "load", params });
        await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "original history" } } });
        if (state.dropLoad) { state.dropLoad = false; socket.destroy(); }
        return { _meta: { original: params.sessionId } };
      },
      async resumeSession(params) { calls.push({ method: "resume", params }); return {}; },
      async closeSession(params) { calls.push({ method: "close", params }); return {}; },
      async setSessionMode(params) { calls.push({ method: "mode", params }); return {}; },
      async setSessionConfigOption(params) { calls.push({ method: "config", params }); return { configOptions: [] }; },
      async prompt(params) {
        calls.push({ method: "prompt", params });
        if (state.dropPrompt) { state.dropPrompt = false; socket.destroy(); return { stopReason: "end_turn" }; }
        const permission = await client.requestPermission({ sessionId: params.sessionId, toolCall: { toolCallId: "same-id", title: "Run it" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
        expect(permission.outcome).toEqual({ outcome: "selected", optionId: "allow" });
        const file = await client.readTextFile({ sessionId: params.sessionId, path: "/example" });
        expect(file.content).toBe(params.sessionId);
        const terminal = await client.createTerminal({ sessionId: params.sessionId, command: "fixture" });
        expect((await terminal.currentOutput()).output).toBe(params.sessionId);
        await terminal.release();
        await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "response" } } });
        return { stopReason: "end_turn" };
      },
      async cancel(params) { calls.push({ method: "cancel", params }); },
    }), acp.ndJsonStream(Writable.toWeb(socket), Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>));
  });
  const start = () => new Promise<void>((resolve) => server.listen(config.acpIpcPath, resolve));
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  await start();
  cleanups.push(stop);
  const input = new PassThrough();
  const output = new PassThrough();
  let sent = "";
  output.on("data", (chunk) => { sent += chunk; });
  const run = startAcpBridge(config, input, output).then(() => null, (error: Error) => error);
  const client = new acp.ClientSideConnection(() => ({
    sessionUpdate(params) { updates.push(params); },
    async requestPermission(params) {
      callbacks.push(`permission:${params.sessionId}`);
      if (callbacks[0] === "hold") return new Promise(() => {});
      return { outcome: { outcome: "selected", optionId: params.options[0]!.optionId } };
    },
    async readTextFile(params) { return { content: params.sessionId }; },
    async createTerminal(params) { return { terminalId: params.sessionId }; },
    async terminalOutput(params) { return { output: params.sessionId, truncated: false }; },
    async releaseTerminal() { return {}; },
  }), acp.ndJsonStream(Writable.toWeb(input), Readable.toWeb(output) as unknown as ReadableStream<Uint8Array>));
  cleanups.push(async () => { input.end(); await run; input.destroy(); output.destroy(); });
  const initialize = () => client.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "test-editor", version: "1" }, clientCapabilities: { fs: { readTextFile: true }, terminal: true } });
  return { client, initialize, sent: () => sent, input, sessions, calls, state, start, stop, updates, callbacks, run };
}

test("sessions, their history and controls reach the server", async () => {
  const f = await fixture();
  f.sessions.push({ sessionId: "older", cwd: "/workspace/other" });
  const initialized = await f.initialize();
  expect(initialized.agentCapabilities?.sessionCapabilities).toEqual({ list: {}, resume: {}, close: {} });

  const first = await f.client.listSessions({});
  expect(first.sessions.map((session) => session.sessionId)).toEqual(["saved"]);
  expect((await f.client.listSessions({ cursor: first.nextCursor })).sessions.map((session) => session.sessionId)).toEqual(["older"]);
  expect((await f.client.newSession({ cwd: "/workspace", mcpServers: [] })).sessionId).toBe("new-2");
  expect((await f.client.loadSession({ sessionId: "saved", cwd: "/workspace", mcpServers: [] }))._meta?.original).toBe("saved");
  await f.client.resumeSession({ sessionId: "saved", cwd: "/workspace", mcpServers: [] });
  await f.client.setSessionMode({ sessionId: "saved", modeId: "plan" });
  await f.client.setSessionConfigOption({ sessionId: "saved", configId: "model", value: "test-model" });
  await Promise.all(["saved", "older"].map((sessionId) => f.client.prompt({ sessionId, prompt: [{ type: "text", text: "read only" }] })));
  await f.client.cancel({ sessionId: "saved" });
  await f.client.closeSession({ sessionId: "saved" });

  expect(f.calls.map((call) => call.method)).toEqual(["initialize", "new", "load", "resume", "mode", "config", "prompt", "prompt", "cancel", "close"]);
  expect(f.callbacks.sort()).toEqual(["permission:older", "permission:saved"]);
  expect(f.updates.map((update) => update.sessionId).sort()).toEqual(["older", "saved", "saved"]);
});

test("a request waits while the server restarts", async () => {
  const f = await fixture();
  await f.initialize();
  await f.stop();
  const waiting = f.client.setSessionMode({ sessionId: "saved", modeId: "plan" });
  await Bun.sleep(50);
  expect(f.calls.map((call) => call.method)).toEqual(["initialize"]);
  await f.start();
  await waiting;
  expect(f.calls.map((call) => call.method)).toEqual(["initialize", "initialize", "mode"]);
});

test("open sessions are opened again after a restart, so they keep getting turns from elsewhere", async () => {
  const f = await fixture();
  await f.initialize();
  await f.client.loadSession({ sessionId: "saved", cwd: "/workspace", mcpServers: [] });
  await f.client.newSession({ cwd: "/workspace", mcpServers: [] });
  await f.client.closeSession({ sessionId: "new-1" });
  await f.stop();
  await f.start();
  while (!f.calls.some((call) => call.method === "resume")) await Bun.sleep(5);
  await Bun.sleep(50);
  expect(f.calls.filter((call) => call.method === "resume").map((call) => call.params)).toEqual([{ sessionId: "saved", cwd: "/workspace", mcpServers: [] }]);
});

test("history that a restart cut off is shown once", async () => {
  const f = await fixture();
  await f.initialize();
  f.state.dropLoad = true;
  await f.client.loadSession({ sessionId: "saved", cwd: "/workspace", mcpServers: [] });
  expect(f.calls.filter((call) => call.method === "load")).toHaveLength(2);
  expect(f.updates).toHaveLength(1);
});

test("a prompt is never repeated to a server that would run it again", async () => {
  const f = await fixture();
  await f.initialize();
  f.state.dropPrompt = true;
  await expect(f.client.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "go" }] })).rejects.toThrow("can't rejoin this turn");
  expect(f.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
});

test("a question is withdrawn when its server goes away", async () => {
  const f = await fixture();
  await f.initialize();
  f.callbacks.push("hold");
  const prompt = f.client.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "go" }] }).catch(() => undefined);
  while (!f.callbacks.includes("permission:saved")) await Bun.sleep(5);
  await f.stop();
  while (!f.sent().includes("$/cancel_request")) await Bun.sleep(5);
  await f.start();
  await prompt;
});

test("the bridge ends when the client leaves while a server is down", async () => {
  const f = await fixture();
  await f.initialize();
  await f.stop();
  f.client.listSessions({}).catch(() => undefined);
  await Bun.sleep(50);
  f.input.end();
  expect(await f.run).toBeNull();
});

test("it fails if the server isn't running", async () => {
  await expect(startAcpBridge({ acpIpcPath: "/nonexistent/acp.sock" }, new PassThrough(), new PassThrough())).rejects.toThrow("Cannot connect to Remote Agent");
});
