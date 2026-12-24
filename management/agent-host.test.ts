import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";

import { agentHostFolder, agentHostIds, agentHostSocket, currentAgentHost, nextAgentHost } from "../lib/agent-host.ts";
import { testConfig } from "../test-support/config.ts";
import { agentHostVersion, assertAgentHostCompatibility, HOST_PACKAGES, hostCode, prepareAgentHost, syncAgentHost } from "./agent-host.ts";
import { agentHostCheck } from "./checks.ts";
import type { ServiceDefinition } from "./supervisor/index.ts";
import { syncTree } from "./sync-tree.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** An install whose services only listen, as a host that works does. */
function install(options: { merging?: boolean } = {}) {
  // Short, because it holds sockets.
  const installRoot = mkdtempSync("/tmp/ra-sync-");
  const running = new Map<string, Server>();
  const calls: string[] = [];
  let installed: ServiceDefinition | undefined;
  const stop = async (label: string) => {
    const server = running.get(label);
    running.delete(label);
    await new Promise((resolve) => server ? server.close(resolve) : resolve(undefined));
  };
  cleanups.push(async () => {
    for (const label of running.keys()) await stop(label);
    rmSync(installRoot, { recursive: true, force: true });
  });
  const edit = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(installRoot, "app", file)), { recursive: true });
    writeFileSync(path.join(installRoot, "app", file), text);
  };
  edit("apps/host/main.ts", "first");
  edit("lib/agent-host-protocol.json", JSON.stringify({ host: [1], server: [1] }));
  const config = (agentHost = true) => testConfig({ agentHost, installRoot, acpxStateDir: "/acpx", serviceName: "fixture" });
  const effects: Parameters<typeof syncAgentHost>[2] & {} = {
    run: async () => "",
    sync: syncTree,
    greet: async () => {},
    pause: async () => { calls.push("pause"); return !options.merging; },
    supervisor: () => ({
      registered: async (label) => running.has(label),
      stop: async (label) => { calls.push(`stop ${label}`); },
      install: async (definition) => {
        calls.push(`install ${definition.label}`);
        installed = definition;
        await stop(definition.label);
        const server = createServer((socket) => socket.on("error", () => undefined));
        await new Promise<void>((resolve) => server.listen(agentHostSocket(definition.command[definition.command.indexOf("--folder") + 1]!), resolve));
        running.set(definition.label, server);
      },
      uninstall: async (label) => { calls.push(`uninstall ${label}`); await stop(label); },
      restart: async () => { throw new Error("unexpected restart"); },
    }),
  };
  return {
    installRoot, config, effects, edit, stop,
    calls: () => calls.splice(0),
    installed: () => installed,
    running: () => [...running.keys()],
    prepare: () => prepareAgentHost(config(), "bun", effects),
    sync: (agentHost = true) => syncAgentHost(config(agentHost), "bun", effects),
    codeOf: (id: string) => readFileSync(path.join(agentHostFolder(installRoot, id), "app", "apps", "host", "main.ts"), "utf8"),
  };
}

const unix = test.skipIf(process.platform === "win32");

unix("the agent host is only installed when it's turned on, from its own copy of the app", async () => {
  const { sync, calls, installed, installRoot } = install();
  await sync(false);
  expect(calls()).toEqual([]);
  await sync();
  expect(calls()).toEqual(["install dev.fixture.host"]);
  const folder = path.join(installRoot, "hosts", "1");
  expect(installed()?.command.slice(1)).toEqual([path.join(folder, "app/apps/host/main.ts"), "--folder", folder, "--acpx-state", "/acpx", "--install-root", installRoot]);
});

unix("an update installs a new host next to the old one, and only if the host's code changed", async () => {
  const { sync, prepare, calls, edit, installRoot, running, codeOf } = install();
  await sync();
  calls();
  edit("apps/server/server.ts", "changed");
  await sync();
  expect(calls()).toEqual([]);

  edit("apps/host/main.ts", "second");
  await prepare();
  // The server that's still running keeps using the old one.
  expect([currentAgentHost(installRoot), nextAgentHost(installRoot)]).toEqual(["1", "2"]);
  await sync();
  expect([currentAgentHost(installRoot), nextAgentHost(installRoot)]).toEqual(["2", undefined]);
  expect(calls()).toEqual(["install dev.fixture.host.2"]);
  expect(running()).toEqual(["dev.fixture.host", "dev.fixture.host.2"]);
  expect([codeOf("1"), codeOf("2")]).toEqual(["first", "second"]);
});

unix("a new host that doesn't work is removed, and nothing has changed", async () => {
  const { sync, prepare, edit, effects, installRoot, running, codeOf } = install();
  await sync();
  edit("apps/host/main.ts", "second");
  effects.greet = async () => { throw new Error("doesn't answer"); };
  await expect(prepare()).rejects.toThrow("doesn't answer");
  expect([currentAgentHost(installRoot), nextAgentHost(installRoot)]).toEqual(["1", undefined]);
  expect(agentHostIds(installRoot)).toEqual(["1"]);
  expect(running()).toEqual(["dev.fixture.host"]);
  expect(codeOf("1")).toBe("first");
});

unix("a new host that an earlier update left behind is replaced", async () => {
  const { sync, prepare, edit, installRoot, running, codeOf } = install();
  await sync();
  edit("apps/host/main.ts", "second");
  await prepare();
  edit("apps/host/main.ts", "third");
  await sync();
  expect(agentHostIds(installRoot)).toEqual(["1", "2"]);
  expect(running()).toEqual(["dev.fixture.host", "dev.fixture.host.2"]);
  expect(codeOf("2")).toBe("third");
  // The old version again, while its old host may still be finishing turns.
  edit("apps/host/main.ts", "first");
  await sync();
  expect(currentAgentHost(installRoot)).toBe("3");
});

unix("a host that doesn't answer is reported, and installed again where its turns are saved", async () => {
  const { sync, calls, stop, config, effects, installRoot } = install();
  await sync();
  calls();
  expect((await agentHostCheck(config())).status).toBe("ok");
  await stop("dev.fixture.host");
  expect(await agentHostCheck(config())).toMatchObject({ status: "fail", remedy: expect.stringContaining("remote-agent restart") });
  await sync();
  expect(calls()).toEqual(["install dev.fixture.host"]);
  expect(agentHostIds(installRoot)).toEqual(["1"]);

  // If that doesn't help, the update fails, and its folder stays.
  await stop("dev.fixture.host");
  effects.greet = async () => { throw new Error("doesn't answer"); };
  await expect(sync()).rejects.toThrow("doesn't answer");
  expect(agentHostIds(installRoot)).toEqual(["1"]);
});

unix("turning it off removes every host, but waits for a merge", async () => {
  const options = { merging: true };
  const { sync, calls, edit, running } = install(options);
  await sync();
  edit("apps/host/main.ts", "second");
  await sync();
  calls();
  await expect(sync(false)).rejects.toThrow("a merge or cleanup is still running");
  expect(running()).toHaveLength(2);
  options.merging = false;
  calls();
  await sync(false);
  expect(calls()).toEqual(["pause", "stop dev.fixture.service", "uninstall dev.fixture.host", "uninstall dev.fixture.host.2"]);
});

unix("an update is refused while a host speaks no version that the new server does", async () => {
  const { sync, config, effects, installRoot } = install();
  await sync();
  const update = (server?: number[]) => assertAgentHostCompatibility(config(), { repository: installRoot, revision: "target" }, {
    ...effects,
    run: async () => { if (!server) throw new Error("no such file"); return JSON.stringify({ host: server, server }); },
  });
  await update([1, 2]);
  await update();
  await expect(update([2])).rejects.toThrow("Agent host 1 speaks version 1, and the new server 2");
});

test("the host's version covers everything it runs", () => {
  const root = path.resolve(import.meta.dir, "..");
  const files = new Set(["apps/host/main.ts"]), packages = new Set<string>();
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    for (const { path: name } of new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(path.join(root, file), "utf8"))) {
      if (name.startsWith(".")) files.add(path.join(path.dirname(file), name));
      else if (!/^(node|bun):/.test(name)) packages.add(name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  expect([...files].filter((file) => !hostCode(root).includes(file))).toEqual([]);
  expect([...packages].filter((name) => !HOST_PACKAGES.includes(name))).toEqual([]);
  expect(hostCode(root).some((file) => file.startsWith("patches/acpx@"))).toBe(readdirSync(path.join(root, "patches")).some((name) => name.startsWith("acpx@")));
});

test("another version of acpx is another version of the host", () => {
  const { installRoot, edit } = install();
  const app = path.join(installRoot, "app");
  const versionWith = (dependencies: Record<string, string>) => {
    edit("package.json", JSON.stringify({ dependencies }));
    return agentHostVersion(app);
  };
  const before = versionWith({ acpx: "1", express: "1" });
  expect(versionWith({ acpx: "1", express: "2" })).toBe(before);
  expect(versionWith({ acpx: "2", express: "1" })).not.toBe(before);
  expect(existsSync(path.join(app, "patches"))).toBe(false);
  edit("patches/acpx@1.patch", "fix");
  expect(versionWith({ acpx: "1", express: "1" })).not.toBe(before);
});
