import path from "node:path";

import type { IssueAction, IssueParams } from "../../contracts.ts";
import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import { scopeConfig, type LinearConnectionConfig, type ServerConfig } from "../../../../lib/config.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { archiveDeltaThread, createDeltaThread } from "../delta/threads.ts";
import { queueInstruction } from "../sessions/inbox.ts";
import { linkSession } from "../sessions/link.ts";
import type { IssueWorkspace } from "./command.ts";

export interface IssueAgent {
  sessionId: string;
  /** Null if another provider has the issue. */
  threadId: string | null;
  cwd: string;
  /** It was given something to do, here or in the Delta app. */
  started: boolean;
}

/** The connection that the repository's issues come from. */
export function issueConnection(config: ServerConfig, repositoryId: string): LinearConnectionConfig | undefined {
  return Object.values(config.connections).find(({ repositoryIds }) => repositoryIds.includes(repositoryId));
}

/** Issues are worked on in Delta threads. */
export function canUseDelta(config: ServerConfig, repositoryId: string): boolean {
  return config.providerIds.includes("delta") && Boolean(issueConnection(config, repositoryId));
}

export async function findIssueAgent(prisma: PrismaClient, config: ServerConfig, { repositoryId, issue }: IssueParams): Promise<IssueAgent | null> {
  const connection = issueConnection(config, repositoryId);
  if (!connection) return null;
  const session = await prisma.runtimeSession.findFirst({
    where: { role: "primary", status: { not: "closed" }, closedAt: null, resourceLinks: { some: {
      provider: "linear", connectionId: connection.id, resourceType: "issue-identifier", externalId: issue, relationship: "handles", endedAt: null,
    } } },
    include: { resourceLinks: { where: { provider: "delta", resourceType: "thread", endedAt: null } } },
  });
  if (!session) return null;
  const threadId = session.resourceLinks[0]?.externalId ?? null;
  const started = await prisma.runtimeInstruction.count({ where: { sessionId: session.id } }) > 0
    || await prisma.runtimeLifecycleEvent.count({ where: { runtimeSessionId: session.id } }) > 0;
  return { sessionId: session.id, threadId, cwd: session.cwd, started };
}

/** False for one that a mention started. That one only looked into the issue, and setting the issue up doesn't move it. */
export const worksIn = (agent: IssueAgent, workspace: IssueWorkspace | null) => workspace !== null && agent.cwd === path.resolve(workspace.path);

/** Does the part of `action` that comes after the setup. Safe to repeat: an issue has one thread, and its agent is started once. */
export async function runIssueAction({ prisma, config, runtime, repositoryId, issue, title, action, workspace }: IssueParams & {
  prisma: PrismaClient; config: ServerConfig; runtime: AgentSessionRuntime; title: string; action: IssueAction; workspace: IssueWorkspace;
}): Promise<void> {
  if (action === "set_up") return;
  const connection = issueConnection(config, repositoryId);
  if (!connection || !canUseDelta(config, repositoryId)) throw new Error("Delta isn't one of this server's providers, or no connection has this repository");
  const found = await findIssueAgent(prisma, config, { repositoryId, issue });
  if (found && !found.threadId) throw new Error(`${issue} is already being worked on outside Delta, in session ${found.sessionId}`);
  const agent = found && worksIn(found, workspace) ? found : null;
  if (agent && (agent.started || action === "create_thread")) return;

  const { path: cwd, branch, prompt } = workspace;
  const start = (sessionId: string) => queueInstruction(prisma, {
    // An agent from the template was told to wait.
    sessionId, text: config.deltaTemplate ? `Go ahead.\n\n${prompt}` : prompt, requestId: `issue-start:${sessionId}`,
  });
  if (agent && config.deltaTemplate) return void await start(agent.sessionId);

  const threadId = await createDeltaThread(config, { title: `${issue}: ${title}`, cwd, prompt, draft: action === "create_thread" });
  let sessionId: string;
  try {
    ({ sessionId } = await linkSession({
      prisma, runtime, config: scopeConfig(config, { connectionId: connection.id, repositoryId }),
      issue, threadId, worktreePath: cwd, branch, replace: Boolean(found),
    }));
  } catch (error) {
    await archiveDeltaThread(config, threadId);
    throw error;
  }
  if (action === "create_thread") return;
  await start(sessionId);
  // It only had the prompt waiting in it, which would otherwise be offered a second time.
  if (agent?.threadId) await archiveDeltaThread(config, agent.threadId);
}
