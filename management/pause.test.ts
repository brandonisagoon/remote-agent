import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pauseServer } from "./pause.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function serve(answer: () => Response) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  cleanups.push(() => server.stop(true));
  return { port: server.port!, apiKey: "key" };
}

test("waits for a merge to finish, and gives up after the limit", async () => {
  let asked = 0;
  const server = serve(() => Response.json(++asked < 3 ? { paused: false, waitingFor: ["one"] } : { paused: true, waitingFor: [] }));
  const logs: string[] = [];
  expect(await pauseServer(server, { pollMs: 1, log: (line) => logs.push(line) })).toBe(true);
  expect(logs).toEqual(["waiting for a merge or cleanup in one"]);
  const busy = serve(() => Response.json({ paused: false, waitingFor: ["one"] }));
  expect(await pauseServer(busy, { pollMs: 1, timeoutMs: 20 })).toBe(false);
});

test("only a server that keeps its agent host is told that agents go on", async () => {
  const asked: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: ({ url }) => { asked.push(new URL(url).search); return Response.json({ paused: true, waitingFor: [] }); } });
  cleanups.push(() => server.stop(true));
  for (const agentHost of [true, false]) await pauseServer({ port: server.port!, apiKey: "key", agentHost });
  expect(asked).toEqual(["", "?stopsAgents=true"]);
});

test("carries on when the server is down or too old to pause", async () => {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  expect(await pauseServer(serve(() => new Response("", { status: 404 })), { log })).toBe(true);
  expect(await pauseServer({ port: 1, apiKey: "key" }, { log })).toBe(true);
  expect(logs[0]).toContain("can't pause");
  expect(logs).toHaveLength(2);
});

test("an update asked for by an agent starts on its own and returns straight away", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ra-request-update-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const result = path.join(root, "result.json"), script = path.join(root, "deploy.ts");
  writeFileSync(script, `await Bun.sleep(700);
await Bun.write(${JSON.stringify(result)}, JSON.stringify({ args: process.argv.slice(2), group: Number(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)]).stdout.toString()) === process.pid }));`);
  // The config is replaced, so this can't reach a real installation.
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
    const { mock } = await import("bun:test");
    const actual = await import(${JSON.stringify(path.resolve(import.meta.dir, "../lib/config.ts"))});
    mock.module(${JSON.stringify(path.resolve(import.meta.dir, "../lib/config.ts"))}, () => ({ ...actual, readConfig: () => ({ installRoot: ${JSON.stringify(root)}, deployScript: ${JSON.stringify(script)}, configFile: "unused" }) }));
    const { installUpdate } = await import(${JSON.stringify(path.join(import.meta.dir, "service.ts"))});
    console.log(JSON.stringify(await installUpdate()));
  `], { env: { PATH: process.env.PATH ?? "", HOME: root, REMOTE_AGENT_SESSION_ID: "session" }, stderr: "pipe" });
  expect(child.stderr.toString()).toBe("");
  expect(JSON.parse(child.stdout.toString())).toMatchObject({ ok: true, summary: "Update started" });
  expect(await Bun.file(result).exists()).toBe(false);
  for (let i = 0; i < 100 && !(await Bun.file(result).exists()); i++) await Bun.sleep(50);
  await Bun.sleep(20);
  // No --force: with nothing new it does nothing. Its own group: it survives the server's.
  expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ args: [], group: true });
});
