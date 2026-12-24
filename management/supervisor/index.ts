import os from "node:os";
import path from "node:path";

import { FIRST_AGENT_HOST } from "../../lib/agent-host.ts";
import { findExecutable } from "../paths.ts";
import { launchdSupervisor } from "./launchd.ts";
import type { ServiceDefinition, Supervisor } from "./types.ts";
import { windowsSupervisor } from "./windows.ts";

export type { ServiceDefinition, Supervisor } from "./types.ts";

export function supervisor(): Supervisor {
  return process.platform === "win32" ? windowsSupervisor : launchdSupervisor;
}

export function serviceLabel(serviceName: string): string {
  return `dev.${serviceName}.service`;
}

export function agentHostLabel(serviceName: string, id: string): string {
  return `dev.${serviceName}.host${id === FIRST_AGENT_HOST ? "" : `.${id}`}`;
}

/** The server's registration: bun running server.ts out of the deployment
    copy, pointed at the canonical config file. */
export function serverDefinition(input: {
  serviceName: string;
  appRoot: string;
  configFile: string;
  logFile: string;
}): ServiceDefinition {
  return bunDefinition({ ...input, label: serviceLabel(input.serviceName), command: [path.join("apps", "server", "server.ts")] });
}

/** An agent host's registration. Agents get the same environment from it as from the server. */
export function agentHostDefinition(input: {
  id: string;
  serviceName: string;
  appRoot: string;
  configFile: string;
  logFile: string;
  folder: string;
  acpxStateDir: string;
  installRoot: string;
}): ServiceDefinition {
  return bunDefinition({
    ...input,
    label: agentHostLabel(input.serviceName, input.id),
    command: [path.join("apps", "host", "main.ts"), "--folder", input.folder, "--acpx-state", input.acpxStateDir, "--install-root", input.installRoot],
  });
}

function bunDefinition(input: { label: string; command: [script: string, ...args: string[]]; appRoot: string; configFile: string; logFile: string }): ServiceDefinition {
  const bun = findExecutable("bun");
  if (!bun) throw new Error("bun was not found on PATH or in known install locations");
  const [script, ...args] = input.command;
  return {
    label: input.label,
    command: [bun, path.join(input.appRoot, script), ...args],
    workingDirectory: input.appRoot,
    environment: {
      REMOTE_AGENT_CONFIG: input.configFile,
      ...(process.platform === "win32" ? {} : { HOME: process.env.HOME ?? os.homedir() }),
      // The server spawns provider CLIs; give it the package-manager dirs a
      // login shell would have, not just the supervisor's minimal PATH.
      PATH: [
        path.dirname(bun),
        ...(process.platform === "win32"
          ? []
          : ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
        process.env.PATH ?? "",
      ]
        .filter(Boolean)
        .join(path.delimiter),
    },
    logFile: input.logFile,
  };
}
