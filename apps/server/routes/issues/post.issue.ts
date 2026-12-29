import { Hono } from "hono";

import { keepConnectionOpen } from "../../keep-connection-open.ts";
import type { AppEnv } from "../../middleware/context.ts";
import { startIssue } from "../../services/issues/index.ts";
import { StartIssueRequestSchema, type StartIssueResponse } from "./post.issue.contract.ts";
import { toIssueDetailResponse } from "./response.ts";
import { withIssue } from "./route-context.ts";

const route = new Hono<AppEnv>();

route.post("/:repositoryId/:issue", (c) => withIssue(c, async (target) => {
  const parsed = StartIssueRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid body", issues: parsed.error.issues }, 400);
  keepConnectionOpen(c, 90);
  const detail = await startIssue({ prisma: c.get("prisma"), config: c.get("config"), runtime: c.get("agentRuntime"), ...target }, parsed.data.action);
  return c.json<StartIssueResponse>(toIssueDetailResponse(detail), 202);
}));

export default route;
