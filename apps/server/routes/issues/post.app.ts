import { Hono } from "hono";

import { keepConnectionOpen } from "../../keep-connection-open.ts";
import type { AppEnv } from "../../middleware/context.ts";
import { APP_WAIT_MS, getAppLink } from "../../services/issues/index.ts";
import type { IssueAppLinkResponse } from "./post.app.contract.ts";
import { withIssue } from "./route-context.ts";

const route = new Hono<AppEnv>();

route.post("/:repositoryId/:issue/app", (c) => withIssue(c, async ({ repository, issue }) => {
  if (!repository.issues.app) return c.json({ error: "Not Found" }, 404);
  keepConnectionOpen(c, APP_WAIT_MS / 1000 + 10);
  const link = await getAppLink({ repository, issue, signal: c.req.raw.signal });
  return c.json<IssueAppLinkResponse>(link, "pending" in link ? 202 : 200);
}));

export default route;
