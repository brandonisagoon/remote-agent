#!/usr/bin/env bun

import { parseArgs } from "node:util";

import { readConfig } from "../../../lib/config.ts";
import { acpLog } from "./log.ts";
import { startMultiServerBridge } from "./multi-server-bridge.ts";

/** ACP stdio bridge for any ACP client (Zed, bb, T3 Code…). The machine server is the sole runtime and
 * database owner. Multiple explicit configs expose their original sessions through one entry. */
export async function startAcpBridge(configFiles: string[] = []): Promise<void> {
  await startMultiServerBridge(configFiles.length ? configFiles.map((file) => readConfig(file)) : [readConfig()]);
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { config: { type: "string", multiple: true } },
    });
    await startAcpBridge(values.config);
  } catch (error) {
    acpLog("bridge failed", error);
    process.exitCode = 1;
  }
}
