import type { Context } from "hono";

import type { AppEnv } from "./middleware/context.ts";

/** Bun closes a connection that is silent for 10 seconds. It passes its server as Hono's env. */
export function keepConnectionOpen(c: Context<AppEnv>, seconds: number): void {
  const server = c.env as Partial<Bun.Server<unknown>> | undefined;
  server?.timeout?.(c.req.raw, seconds);
}
