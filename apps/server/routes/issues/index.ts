import { Hono } from "hono";

import type { AppEnv } from "../../middleware/context.ts";
import getIssueRoute from "./get.issue.ts";
import postAppRoute from "./post.app.ts";
import postIssueRoute from "./post.issue.ts";

/** What the web app uses, and the only routes a browser sign-in opens (middleware/web-app.ts). */
const issueRoutes = new Hono<AppEnv>();
issueRoutes.route("/", getIssueRoute);
issueRoutes.route("/", postIssueRoute);
issueRoutes.route("/", postAppRoute);

export default issueRoutes;
