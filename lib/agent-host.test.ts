import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";

import { agentHostSocket, greetAgentHost, sharedProtocol, writeMessage, type ToServer } from "./agent-host.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A host that greets every server with this, or says nothing. */
async function host(answer?: ToServer): Promise<string> {
  const folder = mkdtempSync("/tmp/ra-greet-");
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const server = createServer((socket) => socket.on("error", () => undefined).on("data", () => { if (answer) socket.write(writeMessage(answer)); }));
  await new Promise<void>((resolve) => server.listen(agentHostSocket(folder), resolve));
  cleanups.push(() => server.close());
  return folder;
}

test("two sides use the newest version they share", () => {
  expect(sharedProtocol([1, 2, 3], [2, 1])).toBe(2);
  expect(sharedProtocol([1], [2, 3])).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a new host only counts as working once it says hello", async () => {
  await greetAgentHost(await host({ type: "hello", protocol: 1, hostId: "one", openTurns: [] }), [1]);
  await expect(greetAgentHost(await host({ type: "refused", message: "The agent host speaks version 2, not 1" }), [1])).rejects.toThrow("speaks version 2");
  await expect(greetAgentHost(await host(), [1], 100)).rejects.toThrow("doesn't answer");
  await expect(greetAgentHost("/tmp/ra-greet-missing", [1], 100)).rejects.toThrow("doesn't answer");
});
