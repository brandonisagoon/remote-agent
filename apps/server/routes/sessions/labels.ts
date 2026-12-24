import { Hono } from "hono";
import { z } from "zod";

import type { AppEnv } from "../../middleware/context.ts";
import { getRepositoryConfig } from "../../../../lib/config.ts";
import { ProviderIdSchema } from "../../../../types/runtime/index.ts";
import {
  removeSessionLabel,
  setSessionLabel,
} from "../../services/sessions/session-metadata.ts";
import {
  registerThread,
  unregisterThread,
} from "../../services/sessions/threads.ts";
import { delegateSession } from "../../services/launches/delegate.ts";

const DelegateSchema = z.object({
  prompt: z.string().min(1).max(100_000),
  provider: ProviderIdSchema.optional(),
  model: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(120).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  notifyParent: z.boolean().optional(),
});

const SetLabelSchema = z.object({
  key: z.string().min(1),
  values: z.array(z.string().min(1)),
  expectedRevision: z.number().int().nonnegative().optional(),
});

const routes = new Hono<AppEnv>();

/** Storage keeps `tags` rows; every API response speaks `labels`. */
function inspectableSession<T extends { tags: unknown }>(session: T) {
  const { tags, ...rest } = session;
  return { ...rest, labels: tags };
}

const sessionInspectionInclude = {
  tags: { orderBy: [{ key: "asc" as const }, { value: "asc" as const }] },
  outgoingRelations: { orderBy: { createdAt: "asc" as const } },
  incomingRelations: { orderBy: { createdAt: "asc" as const } },
  resourceLinks: { orderBy: { createdAt: "asc" as const } },
};

routes.get("/", async (c) => {
  const repositoryId = c.req.query("repositoryId");
  if (repositoryId) getRepositoryConfig(c.get("config"), repositoryId);
  const sessions = await c.get("prisma").runtimeSession.findMany({
    where: {
      ...(repositoryId ? { repositoryId } : {}),
      ...(c.req.query("includeClosed") === "true"
        ? {}
        : { status: { not: "closed" } }),
    },
    include: sessionInspectionInclude,
    orderBy: { updatedAt: "desc" },
  });
  return c.json({ sessions: sessions.map(inspectableSession) });
});

routes.get("/:sessionId", async (c) => {
  const session = await c.get("prisma").runtimeSession.findUnique({
    where: { id: c.req.param("sessionId") },
    include: sessionInspectionInclude,
  });
  return session
    ? c.json({ session: inspectableSession(session) })
    : c.json({ error: "Session not found" }, 404);
});

routes.post("/:sessionId/close", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { reason?: unknown };
  const reason = typeof body.reason === "string" && body.reason.trim()
    ? body.reason.trim()
    : "Closed by operator";
  const sessionId = c.req.param("sessionId");
  const session = await c.get("prisma").runtimeSession.findUnique({
    where: { id: sessionId },
    include: {
      incomingRelations: {
        where: { endedAt: null, relationship: { in: ["spawned-by", "delegates-to"] } },
        include: { source: true },
      },
    },
  });
  if (!session) return c.json({ error: "Session not found" }, 404);
  const ordered = [
    ...session.incomingRelations.map((relation) => relation.source.id),
    session.id,
  ];
  let closed = 0;
  for (const id of [...new Set(ordered)]) {
    const current = await c.get("agentRuntime").getSession(id);
    if (!current || current.status === "closed") continue;
    if (current.status === "active") {
      await c.get("agentRuntime").cancel(id, reason);
    }
    await c.get("agentRuntime").close(id, reason);
    closed += 1;
  }
  return c.json({ sessionId, closed });
});

routes.get("/:sessionId/labels", async (c) => {
  const session = await c.get("prisma").runtimeSession.findUnique({
    where: { id: c.req.param("sessionId") },
    include: { tags: { orderBy: [{ key: "asc" }, { value: "asc" }] } },
  });
  if (!session) return c.json({ error: "Session not found" }, 404);
  const repository = getRepositoryConfig(c.get("config"), session.repositoryId);
  return c.json({
    sessionId: session.id,
    repositoryId: session.repositoryId,
    revision: session.metadataRevision,
    groups: repository.labels,
    labels: session.tags.map((tag) => {
      const definition = repository.labels[tag.key];
      return {
        key: tag.key,
        value: tag.value,
        source: tag.source,
        unlisted:
          !definition ||
          Boolean(definition.labels && !definition.labels.includes(tag.value)),
      };
    }),
  });
});

routes.put("/:sessionId/labels", async (c) => {
  const parsed = SetLabelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Invalid body", issues: parsed.error.issues }, 400);
  }
  try {
    return c.json(await setSessionLabel(c.get("prisma"), c.get("config"), {
      runtimeSessionId: c.req.param("sessionId"),
      key: parsed.data.key,
      values: parsed.data.values,
      source: "operator-api",
      expectedRevision: parsed.data.expectedRevision,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, message.includes("revision conflict") ? 409 : 400);
  }
});

routes.delete("/:sessionId/labels/:key", async (c) => {
  const expected = c.req.query("expectedRevision");
  const expectedRevision = expected === undefined ? undefined : Number(expected);
  if (expected !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision! < 0)) {
    return c.json({ error: "expectedRevision must be a non-negative integer" }, 400);
  }
  try {
    return c.json(await removeSessionLabel(c.get("prisma"), c.get("config"), {
      runtimeSessionId: c.req.param("sessionId"),
      key: c.req.param("key"),
      value: c.req.query("value"),
      source: "operator-api",
      expectedRevision,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, message.includes("revision conflict") ? 409 : 400);
  }
});

const RegisterThreadSchema = z.object({
  commentId: z.string().min(1),
  relationship: z.enum(["thread", "question"]).default("thread"),
});

// Sessions (via their hook scripts) register conversation threads they own —
// e.g. "I asked a question in comment X" — so replies route deterministically
// and question answers arrive explicitly framed.
routes.put("/:sessionId/threads", async (c) => {
  const parsed = RegisterThreadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "commentId is required" }, 400);
  const sessionId = c.req.param("sessionId");
  const prisma = c.get("prisma");
  const session = await prisma.runtimeSession.findUnique({
    where: { id: sessionId },
    include: {
      resourceLinks: {
        where: { provider: "linear", endedAt: null },
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
  });
  if (!session) return c.json({ error: "unknown session" }, 404);
  await registerThread(prisma, {
    provider: "linear",
    connectionId:
      session.resourceLinks[0]?.connectionId ??
      c.get("config").activeConnectionId,
    threadRootCommentId: parsed.data.commentId,
    runtimeSessionId: sessionId,
    relationship: parsed.data.relationship,
  });
  return c.json({ registered: true });
});

routes.delete("/:sessionId/threads/:commentId", async (c) => {
  const prisma = c.get("prisma");
  const link = await prisma.runtimeSessionResourceLink.findFirst({
    where: {
      runtimeSessionId: c.req.param("sessionId"),
      provider: "linear",
      endedAt: null,
    },
    orderBy: { createdAt: "asc" },
  });
  await unregisterThread(prisma, {
    provider: "linear",
    connectionId: link?.connectionId ?? c.get("config").activeConnectionId,
    threadRootCommentId: c.req.param("commentId"),
    runtimeSessionId: c.req.param("sessionId"),
  });
  return c.json({ registered: false });
});

// A session spawns a child that inherits its lineage. Reached by the
// remote-agent MCP tool over the control socket; no connection context in
// the request, ever.
routes.post("/:sessionId/delegate", async (c) => {
  const parsed = DelegateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Invalid body", issues: parsed.error.issues }, 400);
  }
  try {
    const child = await delegateSession(
      { parentSessionId: c.req.param("sessionId"), ...parsed.data },
      { prisma: c.get("prisma"), runtime: c.get("agentRuntime") },
    );
    return c.json({ sessionId: child.id, name: child.name, status: child.status }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, message.startsWith("unknown session") ? 404 : 400);
  }
});

export default routes;
