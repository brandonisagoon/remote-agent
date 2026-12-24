import { Hono } from "hono";
import { requestUpdate } from "../../../../management/service.ts";
import type { AppEnv } from "../../middleware/context.ts";
import { sessionsToWaitFor } from "../../services/sessions/interrupted-turns.ts";

/** Long enough for an update's build, which pauses again just before it stops the server. */
const PAUSE_MS = 10 * 60_000;

export const serverRoutes = new Hono<AppEnv>();

/** Pauses only when nothing has to finish first. Otherwise turns keep starting, and the caller asks again. */
serverRoutes.post("/pause", async (c) => {
  const runtime = c.get("agentRuntime");
  runtime.pauseTurns?.(PAUSE_MS);
  const waitingFor = await sessionsToWaitFor(c.get("prisma"), runtime, c.req.query("stopsAgents") === "true").catch((error) => {
    runtime.resumeTurns?.();
    throw error;
  });
  if (waitingFor.length) runtime.resumeTurns?.();
  return c.json({ paused: waitingFor.length === 0, waitingFor });
});

serverRoutes.post("/resume", (c) => {
  c.get("agentRuntime").resumeTurns?.();
  return c.json({ paused: false });
});

serverRoutes.post("/update", (c) => {
  const result = requestUpdate();
  return c.json(result, result.ok ? 202 : 500);
});
