import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

import { agentHostFolder, agentHostSocket } from "../lib/agent-host.ts";
import { testConfig } from "../test-support/config.ts";
import { agentHostCheck } from "./checks.ts";
import { syncAgentHost } from "./agent-host.ts";
import type { ServiceDefinition } from "./supervisor/index.ts";

async function sync(agentHost: boolean, registered: boolean, options: { installRoot?: string; merging?: boolean } = {}) {
  const calls: string[] = [];
  let installed: ServiceDefinition | undefined;
  const config = testConfig({ agentHost, installRoot: options.installRoot ?? "/install", acpxStateDir: "/install/acpx", serviceName: "fixture" });
  await syncAgentHost(config, "bun", {
    run: async (_, args, options) => { calls.push(`${args[0]} in ${options?.cwd}`); return ""; },
    pause: async () => { calls.push("pause"); return !options.merging; },
    sync: (from, to) => { calls.push(`copy ${from} to ${to}`); },
    supervisor: () => ({
      registered: async () => registered,
      stop: async (label) => { calls.push(`stop ${label}`); },
      install: async (definition) => { calls.push(`install ${definition.label}`); installed = definition; },
      uninstall: async (label) => { calls.push(`uninstall ${label}`); },
      restart: async () => { throw new Error("unexpected restart"); },
    }),
  });
  return { calls, installed };
}

test.skipIf(process.platform === "win32")("the agent host is only installed when it's turned on, from its own copy of the app", async () => {
  const { calls, installed } = await sync(true, false);
  expect(calls).toEqual(["pause", "copy /install/app to /install/hosts/1/app", "install in /install/hosts/1/app", "stop dev.fixture.service", "install dev.fixture.host"]);
  expect(installed?.command.slice(1)).toEqual([path.join("/install/hosts/1/app/apps/host/main.ts"), "--folder", "/install/hosts/1", "--acpx-state", "/install/acpx", "--install-root", "/install"]);
  expect((await sync(false, false)).calls).toEqual([]);
});

test("a running agent host is left alone, and removed once it's turned off", async () => {
  const installRoot = mkdtempSync("/tmp/ra-sync-");
  const folder = agentHostFolder(installRoot);
  mkdirSync(folder, { recursive: true });
  const host = createServer().listen(agentHostSocket(folder));
  try {
    await once(host, "listening");
    expect((await sync(true, true, { installRoot })).calls).toEqual([]);
    const check = () => agentHostCheck(testConfig({ agentHost: true, installRoot }));
    expect((await check()).status).toBe("ok");
    host.close();
    await once(host, "close");
    expect(await check()).toMatchObject({ status: "fail", remedy: expect.stringContaining("remote-agent restart") });
  } finally { rmSync(installRoot, { recursive: true, force: true }); }
  expect((await sync(false, true)).calls).toEqual(["pause", "stop dev.fixture.service", "uninstall dev.fixture.host"]);
});

test.skipIf(process.platform === "win32")("a registered agent host that doesn't run is installed again", async () => {
  expect((await sync(true, true)).calls.at(-1)).toBe("install dev.fixture.host");
});

test("turning the agent host off waits for a merge", async () => {
  await expect(sync(false, true, { merging: true })).rejects.toThrow("a merge or cleanup is still running");
});
