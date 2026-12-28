import type { Context } from "hono";

import type { AppEnv } from "../../middleware/context.ts";
import { IssueParamsSchema } from "../../contracts.ts";
import { IssueCommandError } from "../../services/issues/command.ts";
import { findIssueRepository, type IssueRepository } from "../../services/issues/index.ts";

/** Finds the repository and issue in the path, and answers for the repository's command when that fails. */
export async function withIssue(
  c: Context<AppEnv>,
  answer: (target: { repository: IssueRepository; issue: string }) => Promise<Response>,
): Promise<Response> {
  const { data } = IssueParamsSchema.safeParse(c.req.param());
  const repository = data && findIssueRepository(c.get("config"), data.repositoryId);
  if (!repository) return c.json({ error: "Not Found" }, 404);
  try {
    return await answer({ repository, issue: data.issue });
  } catch (error) {
    if (!(error instanceof IssueCommandError)) throw error;
    console.error(`${c.req.method} ${c.req.path}: ${error.message}`);
    return c.json({ error: error.message }, 502);
  }
}
