#!/usr/bin/env bun
/** Speaks ACP on stdin/stdout and runs Delta threads through the Delta CLI. See README.md. */
import { homedir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";

import { ndJsonStream } from "@agentclientprotocol/sdk";

import { createDeltaAgent } from "./agent.ts";
import { DeltaCli } from "./delta-cli.ts";
import { SessionStore } from "./session-store.ts";

const { values } = parseArgs({
  options: {
    "delta-cli": { type: "string" },
    "state-dir": { type: "string" },
    model: { type: "string" },
    organization: { type: "string" },
  },
});

const stateHome = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
const { app, close } = createDeltaAgent({
  delta: new DeltaCli(
    values["delta-cli"] ?? process.env.DELTA_CLI ?? "/Applications/Delta.app/Contents/MacOS/delta",
  ),
  store: new SessionStore(
    values["state-dir"] ?? process.env.DELTA_ACP_STATE_DIR ?? path.join(stateHome, "delta-acp"),
  ),
  model: values.model ?? process.env.DELTA_ACP_MODEL,
  organization: values.organization ?? process.env.DELTA_ACP_ORGANIZATION,
});

const exit = () => {
  close();
  process.exit(0);
};
process.on("SIGTERM", exit);
process.on("SIGINT", exit);

const connection = app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  ),
);
await connection.closed;
exit();
