import path from "node:path";

import { Hono } from "hono";
import { z } from "zod";

import type { AppEnv } from "../../middleware/context.ts";
import { getLinearConnection, resolveRepositoryForCwd, scopeConfig } from "../../../../lib/config.ts";
import { PROVIDERS } from "../../../../lib/providers.ts";
import { linkSession, SessionLinkError } from "../../services/sessions/link.ts";
import { ProviderIdSchema, SourceIssueIdentifierSchema } from "../../../../types/sessions/index.ts";

const LinkSchema = z.object({
  issue: SourceIssueIdentifierSchema,
  provider: ProviderIdSchema,
  nativeSessionId: z.string().min(1).max(256),
  worktreePath: z.string().min(1).max(4096).refine(path.isAbsolute, "must be absolute"),
  branch: z.string().min(1).max(512),
  machine: z.string().min(1),
  connectionId: z.string().min(1).max(128).optional(),
  replace: z.boolean().default(false),
});

const route = new Hono<AppEnv>();

/** Records a thread that's already running as an issue's session. `/api/launches` always starts an agent. */
route.post("/link", async (c) => {
  const parsed = LinkSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid body", issues: parsed.error.issues }, 400);
  const { issue, provider, nativeSessionId, worktreePath, branch, machine, replace } = parsed.data;
  if (provider !== "delta") {
    return c.json({ error: `Only Delta threads can be linked. A ${PROVIDERS[provider].label} session may not be safe to resume while its own app has it open.` }, 400);
  }
  const config = c.get("config");
  if (machine !== config.machine) return c.json({ error: `This server runs on ${config.machine}. Link the thread on ${machine}.` }, 409);

  let scoped;
  try {
    const connectionId = parsed.data.connectionId ?? config.activeConnectionId;
    getLinearConnection(config, connectionId);
    scoped = scopeConfig(config, { connectionId, repositoryId: resolveRepositoryForCwd(config, worktreePath).id });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
  }

  // Bun closes a connection that is silent for 10 seconds, and reading a long thread can take that. It passes its server as Hono's env.
  (c.env as Partial<Bun.Server<unknown>> | undefined)?.timeout?.(c.req.raw, 120);
  try {
    const { sessionId, created } = await linkSession({
      prisma: c.get("prisma"), config: scoped, runtime: c.get("agentRuntime"),
      issue, threadId: nativeSessionId, worktreePath, branch, replace,
    });
    return c.json({ sessionId }, created ? 201 : 200);
  } catch (error) {
    if (error instanceof SessionLinkError) {
      return c.json({ error: error.message, ...(error.openSessionId ? { openSessionId: error.openSessionId } : {}) }, 409);
    }
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
});

export default route;
