import { Hono } from "hono";

import { keepConnectionOpen } from "../../keep-connection-open.ts";
import type { AppEnv } from "../../middleware/context.ts";
import { getIssue } from "../../services/issues/index.ts";
import type { IssueResponse } from "./get.issue.contract.ts";
import { withIssue } from "./route-context.ts";

const route = new Hono<AppEnv>();

route.get("/:repositoryId/:issue", (c) => withIssue(c, async (target) => {
  keepConnectionOpen(c, 60);
  return c.json<IssueResponse>(await getIssue({ prisma: c.get("prisma"), config: c.get("config"), ...target }));
}));

export default route;
