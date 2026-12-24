import type { ServerConfig } from "../../../../lib/config.ts";
import { acquireProcessLock, processLockPath } from "../../../../lib/process-lock.ts";

export function acquireRuntimeOwnership(config: ServerConfig): { release(): void } {
  return acquireProcessLock(processLockPath("owner", [config.databaseUrl, config.acpxStateDir]), "this database/acpx state");
}
