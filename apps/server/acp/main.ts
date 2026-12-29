#!/usr/bin/env bun

import { parseArgs } from "node:util";

import { readConfig } from "../../../lib/config.ts";
import { startAcpBridge } from "./bridge.ts";
import { acpLog } from "./log.ts";

/** ACP stdio bridge for any ACP client (Zed, bb, T3 Code…). The machine server is the sole runtime and
 * database owner. */
if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { config: { type: "string" } },
    });
    await startAcpBridge(readConfig(values.config));
  } catch (error) {
    acpLog("bridge failed", error);
    process.exitCode = 1;
  }
}
