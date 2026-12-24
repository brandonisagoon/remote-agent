import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { SessionOwners } from "./session-owners.ts";

let stateDir: string;
const hosts: Bun.Subprocess[] = [];
beforeEach(() => { stateDir = mkdtempSync(path.join(tmpdir(), "ra-owners-")); });
afterEach(async () => {
  for (const host of hosts.splice(0)) { host.kill("SIGKILL"); await host.exited; }
  rmSync(stateDir, { recursive: true, force: true });
});
const oldHostFolder = () => path.join(stateDir, "old");
const owners = (reads = false) => new SessionOwners(stateDir, { reads, oldHostFolder: oldHostFolder() });

/** Another host. It claims "one", says how that went, and releases it when it's told to. */
async function anotherHost() {
  const host = Bun.spawn([process.execPath, "-e", `
    const { SessionOwners } = await import(${JSON.stringify(path.join(import.meta.dir, "session-owners.ts"))});
    const owners = new SessionOwners(${JSON.stringify(stateDir)}, { oldHostFolder: ${JSON.stringify(oldHostFolder())} });
    console.log(await owners.claim("one").then(() => "claimed", (error) => error.message));
    process.stdin.once("data", () => { owners.release("one"); console.log("released"); });
  `], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  hosts.push(host);
  const output = host.stdout.getReader();
  const says = async () => new TextDecoder().decode((await output.read()).value).trim();
  return { says, host, release: async () => { host.stdin.write("release\n"); await host.stdin.flush(); return await says(); } };
}

test.skipIf(process.platform === "win32")("a session has one host, until that closes its agent or dies", async () => {
  const first = await anotherHost();
  expect(await first.says()).toBe("claimed");
  const mine = owners();
  await expect(mine.claim("one")).rejects.toThrow(`Agent host ${first.host.pid} still runs this session`);
  await expect(owners(true).assertFree("one")).rejects.toThrow("still runs this session");
  await mine.claim("another");
  expect(await first.release()).toBe("released");
  await mine.claim("one");
  await mine.claim("one");
  mine.release("one");

  const second = await anotherHost();
  expect(await second.says()).toBe("claimed");
  second.host.kill("SIGKILL");
  await second.host.exited;
  await mine.claim("one");
});

test.skipIf(process.platform === "win32")("only one of the hosts that want a session at once gets it", async () => {
  const said = await Promise.all(Array.from({ length: 4 }, async () => (await anotherHost()).says()));
  expect(said.filter((text) => text === "claimed")).toHaveLength(1);
});

test.skipIf(process.platform === "win32")("a session waits for what's left of its last agent, also from the first version of the host", async () => {
  const agent = Bun.spawn(["sleep", "60"], { env: { ...process.env, LC_ALL: "C" } });
  hosts.push(agent);
  const startedAt = (await new Response(Bun.spawn(["ps", "-o", "lstart=", "-p", String(agent.pid)], { env: { ...process.env, LC_ALL: "C" } }).stdout).text()).trim().split(/\s+/).join(" ");
  mkdirSync(oldHostFolder());
  writeFileSync(path.join(oldHostFolder(), "agents.json"), JSON.stringify({ one: [{ pid: agent.pid, startedAt }] }));
  const mine = owners();
  await expect(mine.claim("one")).rejects.toThrow(`Processes of the last agent are still alive: ${agent.pid}`);
  agent.kill("SIGKILL");
  await agent.exited;
  await mine.claim("one");
});
