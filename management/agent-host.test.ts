import { expect, test } from "bun:test";
import path from "node:path";

import { testConfig } from "../test-support/config.ts";
import { syncAgentHost } from "./agent-host.ts";
import type { ServiceDefinition } from "./supervisor/index.ts";

async function sync(agentHost: boolean, registered: boolean) {
  const calls: string[] = [];
  let installed: ServiceDefinition | undefined;
  const config = testConfig({ agentHost, installRoot: "/install", acpxStateDir: "/install/acpx", serviceName: "fixture" });
  await syncAgentHost(config, "bun", {
    run: async (_, args, options) => { calls.push(`${args[0]} in ${options?.cwd}`); return ""; },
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
  expect(calls).toEqual(["copy /install/app to /install/hosts/1/app", "install in /install/hosts/1/app", "stop dev.fixture.service", "install dev.fixture.host"]);
  expect(installed?.command.slice(1)).toEqual([path.join("/install/hosts/1/app/apps/host/main.ts"), "--folder", "/install/hosts/1", "--acpx-state", "/install/acpx", "--install-root", "/install"]);
  expect((await sync(false, false)).calls).toEqual([]);
});

test("a running agent host is left alone, and removed once it's turned off", async () => {
  expect((await sync(true, true)).calls).toEqual([]);
  expect((await sync(false, true)).calls).toEqual(["stop dev.fixture.service", "uninstall dev.fixture.host"]);
});
