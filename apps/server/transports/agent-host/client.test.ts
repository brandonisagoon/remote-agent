import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { AgentHostUnavailable, agentHostSocket, readMessages, writeMessage, type ToHost, type ToServer } from "../../../../lib/agent-host.ts";
import { AgentHostClient } from "./client.ts";

let folder: string;
const cleanups: Array<() => void> = [];
beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "ra-client-")); });
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  rmSync(folder, { recursive: true, force: true });
});

async function host(answer: (message: ToHost) => ToServer | undefined) {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", readMessages<ToHost>((message) => {
      const reply = answer(message);
      if (reply) socket.write(writeMessage(reply));
    }));
  });
  await new Promise<void>((resolve) => server.listen(agentHostSocket(folder), resolve));
  const stop = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  cleanups.push(stop);
  return stop;
}
const hello: ToServer = { type: "hello", protocol: 1, hostId: "one", openTurns: [] };
const refused: ToServer = { type: "refused", message: "The agent host speaks version 9, not 1" };

test("a server that finds no host gives up with a clear error", async () => {
  await expect(AgentHostClient.connect(folder, { awayMs: 300 })).rejects.toThrow("The agent host isn't answering at");
});

test("a host that speaks another version is reported straight away", async () => {
  await host(() => refused);
  await expect(AgentHostClient.connect(folder, { awayMs: 5_000 })).rejects.toThrow("speaks version 9");
});

test("while the host is away, reads and cancels fail and the rest waits for it", async () => {
  const stop = await host((message) => message.type === "hello" ? hello : undefined);
  const client = await AgentHostClient.connect(folder, { awayMs: 300 });
  cleanups.push(() => client.close());
  const cancel = client.cancelTurn({ requestId: "cancel", sessionId: "one", turnId: "turn" }).catch((error: unknown) => error);
  const start = client.startTurn({ requestId: "turn", sessionId: "one", text: "go", mode: "prompt", askInput: false });
  // A host that's only slow is waited for.
  await Bun.sleep(700);
  expect(await Promise.race([cancel, "waiting"])).toBe("waiting");
  stop();
  expect(await cancel).toBeInstanceOf(AgentHostUnavailable);

  const asked: string[] = [];
  await host((message) => {
    if (message.type === "hello") return hello;
    if (message.type !== "request") return;
    asked.push(message.method);
    return { type: "reply", requestId: message.request.requestId };
  });
  await start;
  expect(asked).toEqual(["startTurn"]);
});

test("a host that dies just before a request is sent is noticed", async () => {
  const answerHello = `require("node:net").createServer((socket) => socket.on("data", () => socket.write(${JSON.stringify(writeMessage(hello))}))).listen(${JSON.stringify(agentHostSocket(folder))}, () => console.log("ready"))`;
  const dying = Bun.spawn([process.execPath, "-e", answerHello], { stdout: "pipe" });
  cleanups.push(() => dying.kill("SIGKILL"));
  await dying.stdout.getReader().read();
  const client = await AgentHostClient.connect(folder);
  cleanups.push(() => client.close());
  await Bun.sleep(50);
  dying.kill("SIGKILL");
  // Without letting the client see that the connection closed.
  Bun.sleepSync(100);
  const start = client.startTurn({ requestId: "turn", sessionId: "one", text: "go", mode: "prompt", askInput: false });
  rmSync(agentHostSocket(folder));
  await host((message) => message.type === "hello" ? hello : message.type === "request" ? { type: "reply", requestId: message.request.requestId } : undefined);
  await start;
});
