import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { archiveDeltaThread, createDeltaThread } from "../delta/threads.ts";
import { linkSession } from "../sessions/link.ts";
import { canUseDelta, findIssueAgent } from "./agent.ts";
import { askIssueStatus } from "./command.ts";

export interface IssueThread {
  sessionId: string;
  /** What to put before the first message. */
  opening: string;
}

const starting = new Map<string, Promise<IssueThread>>();

/**
 * Starts a Delta thread for an issue that has none, without setting the issue up. It has its own copy of the
 * repository's files, and the repository says what its agent is told. Requests at the same time get the same thread.
 */
export function startIssueThread(input: {
  prisma: PrismaClient;
  /** Scoped to the connection and repository. */
  config: ServerConfig;
  runtime: AgentSessionRuntime;
  issue: string;
  onStarted(threadId: string): Promise<unknown>;
}): Promise<IssueThread> {
  const key = `${input.config.activeRepositoryId}/${input.issue}`;
  let thread = starting.get(key);
  if (!thread) {
    thread = start(input).finally(() => starting.delete(key));
    starting.set(key, thread);
  }
  return thread;
}

async function start({ prisma, config, runtime, issue, onStarted }: Parameters<typeof startIssueThread>[0]): Promise<IssueThread> {
  const { repository, activeRepositoryId: repositoryId } = config;
  const agent = await findIssueAgent(prisma, config, { repositoryId, issue });
  if (agent) return { sessionId: agent.sessionId, opening: "" };
  if (!canUseDelta(config, repositoryId)) throw new Error("Delta isn't one of this server's providers");
  if (!repository.issues) throw new Error(`${repositoryId} has no commands for issues`);
  const { title, threadPrompt: prompt } = await askIssueStatus(repository.issues, repository.root, issue);
  if (!prompt) throw new Error("issues.status has no threadPrompt, so there's nothing to tell the agent");

  const cwd = repository.root;
  const threadId = await createDeltaThread(config, { title: `${issue}: ${title}`, cwd, prompt, draft: false, ownFiles: true });
  let sessionId: string;
  try {
    ({ sessionId } = await linkSession({ prisma, runtime, config, issue, threadId, worktreePath: cwd, replace: false }));
  } catch (error) {
    await archiveDeltaThread(config, threadId);
    throw error;
  }
  await onStarted(threadId);
  // An agent from the template has been told the prompt, and to wait.
  return { sessionId, opening: config.deltaTemplate ? "Go ahead.\n\n" : `${prompt}\n\n` };
}
