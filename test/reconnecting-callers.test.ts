import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { isolatedServer } from "../test-support/isolated-server.ts";

/** The real bridge and session tools, while a real server restarts under them. */
const source = path.resolve(import.meta.dir, "..");
const LIMIT = 60_000;
const children: Bun.Subprocess[] = [];
let server: Awaited<ReturnType<typeof isolatedServer>>;
let agent: string;

beforeEach(async () => {
  server = await isolatedServer();
  agent = path.join(server.root, "agent");
  mkdirSync(agent);
  const config = JSON.parse(readFileSync(server.configFile, "utf8"));
  config.machine.acpx.maxConcurrentTurns = 4;
  config.providers.codex.command = [process.execPath, path.join(source, "test-support/interruptible-agent.ts"), agent];
  writeFileSync(server.configFile, JSON.stringify(config));
  await server.start();
});
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill(); await child.exited; }
  await server.cleanup();
});

const prompts = () => {
  const file = path.join(agent, "prompts.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).text as string) : [];
};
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

/** An editor with an open session. `text()` is what it shows of the agent. */
async function editor() {
  const bridge = Bun.spawn([process.execPath, "--no-env-file", "apps/server/acp/main.ts"], {
    cwd: source, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH!, REMOTE_AGENT_CONFIG: server.configFile },
  });
  children.push(bridge);
  let text = "";
  const client = new acp.ClientSideConnection(() => ({
    sessionUpdate({ update }) { if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text; },
    async requestPermission() { return { outcome: { outcome: "cancelled" } }; },
  }), acp.ndJsonStream(new WritableStream({ write(chunk) { bridge.stdin.write(chunk); void bridge.stdin.flush(); } }), bridge.stdout));
  await client.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  const { sessionId } = await client.newSession({ cwd: path.join(server.root, "repo"), mcpServers: [] });
  return { client, sessionId, text: () => text, prompt: (message: string) => client.prompt({ sessionId, prompt: [{ type: "text", text: message }] }) };
}

test("an editor gets the whole answer to a prompt that a restart cut off, and can go on", async () => {
  const { text, prompt } = await editor();
  const answer = prompt("hang half way");
  await until(() => text() !== "", "the first half");
  await server.stop();
  await server.start();
  expect((await answer).stopReason).toBe("end_turn");
  expect(text().replace(/\s+/g, " ")).toBe("Half of it. Stopping here. done");
  expect(prompts()).toEqual(["hang half way", isContinue]);

  expect((await prompt("next")).stopReason).toBe("end_turn");
  expect(text().endsWith("donedone")).toBe(true);
  expect(prompts()).toHaveLength(3);
}, LIMIT);

test("a prompt sent while the server is down is sent once it's back", async () => {
  const { text, prompt } = await editor();
  await server.stop();
  const answer = prompt("hello");
  await Bun.sleep(500);
  await server.start();
  expect((await answer).stopReason).toBe("end_turn");
  expect(text()).toBe("done");
  expect(prompts()).toEqual(["hello"]);
}, LIMIT);

test("a cancel while the server is down stops the continued turn", async () => {
  const { client, sessionId, text, prompt } = await editor();
  const answer = prompt("hang half way");
  await until(() => text() !== "", "the first half");
  await server.stop();
  writeFileSync(path.join(agent, "hang"), "");
  await client.cancel({ sessionId });
  await server.start();
  expect((await answer).stopReason).toBe("cancelled");
}, LIMIT);

test("a prompt cut off by kill -9 ends with an error, and isn't sent again", async () => {
  const { text, prompt } = await editor();
  const answer = prompt("hang half way").then(() => null, (error: unknown) => JSON.stringify(error));
  await until(() => text() !== "", "the first half");
  await crash();
  await server.start();
  expect(await answer).toContain("can't be continued");
  expect(prompts()).toEqual(["hang half way"]);
  expect((await prompt("next")).stopReason).toBe("end_turn");
}, LIMIT);

/** Runs one session tool, through `socket`. */
async function tool(sessionId: string, name: string, args: object, socket = server.controlSocket) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "apps/server/mcp/remote-agent-mcp.ts"], {
    cwd: source, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH!, REMOTE_AGENT_SESSION_ID: sessionId, REMOTE_AGENT_SOCKET: socket },
  });
  children.push(child);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
  await child.stdin.flush();
  const { value } = await child.stdout.getReader().read();
  const { result } = JSON.parse(new TextDecoder().decode(value));
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const addSession = (id: string) => server.db.prisma.runtimeSession.create({ data: {
  id, scopeKey: id, agentCommand: "codex", repositoryId: "fixture", machineId: "isolated-workflow", role: "primary", lifecycle: "persistent",
  cwd: path.join(server.root, "repo"), status: "idle",
} });

test("a question asked while the server is down is asked once it's back", async () => {
  await addSession("one");
  await server.stop();
  const asked = tool("one", "ask_question", { requestKey: "which", body: "Which one?" });
  await Bun.sleep(1_000);
  await server.start();
  await asked;
  expect(await server.db.prisma.runtimeQuestion.findMany()).toMatchObject([{ runtimeSessionId: "one", body: expect.stringContaining("Which one?") }]);
}, LIMIT);

test("a server killed after delegating but before replying doesn't delegate again", async () => {
  await addSession("one");
  const socket = path.join(server.root, "proxy.sock");
  let requests = 0;
  const proxy = createServer((client) => {
    const upstream = createConnection(server.controlSocket);
    client.pipe(upstream);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    if (++requests > 1) return void upstream.pipe(client);
    upstream.once("data", async (reply) => {
      expect(reply.toString()).toStartWith("HTTP/1.1 201");
      await crash();
      await server.start();
      client.destroy();
    });
  });
  await new Promise<void>((resolve) => proxy.listen(socket, resolve));
  try {
    const { sessionId } = await tool("one", "delegate_session", { prompt: "work on this" }, socket);
    expect(requests).toBe(2);
    expect(await server.db.prisma.runtimeSession.findMany({ where: { id: { not: "one" } }, select: { id: true } })).toEqual([{ id: sessionId }]);
    expect(await server.db.prisma.runtimeInstruction.count({ where: { sessionId } })).toBe(1);
  } finally { proxy.close(); }
}, LIMIT);
