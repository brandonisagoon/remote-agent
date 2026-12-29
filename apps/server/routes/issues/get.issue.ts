import { Hono } from "hono";

import { keepConnectionOpen } from "../../keep-connection-open.ts";
import type { AppEnv } from "../../middleware/context.ts";
import { getIssue } from "../../services/issues/index.ts";
import type { IssueDetailResponse } from "./get.issue.contract.ts";
import { toIssueDetailResponse } from "./response.ts";
import { withIssue } from "./route-context.ts";

const route = new Hono<AppEnv>();

route.get("/:repositoryId/:issue", (c) => withIssue(c, async (target) => {
  keepConnectionOpen(c, 60);
  return c.json<IssueDetailResponse>(toIssueDetailResponse(await getIssue({ prisma: c.get("prisma"), config: c.get("config"), runtime: c.get("agentRuntime"), ...target })));
}));

export default route;
