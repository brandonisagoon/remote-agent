import path from "node:path";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { agentCommands } from "../../transports/acpx/session-runtime.ts";
import { adoptDeltaThread, deltaThreadLink, latestDeltaAppTurn } from "../delta/threads.ts";
import { nativeLaunchControl } from "../launches/native-takeover.ts";
import { closeSession } from "./close.ts";
import { findSessionMirrorBySessionKey } from "./registry/session-mirror.ts";
import { beginRuntimeSession } from "./runtime-registry.ts";
import { resolveInitialSessionLabels } from "./session-metadata.ts";

export class SessionLinkError extends Error {
  constructor(message: string, readonly openSessionId?: string) {
    super(message);
  }
}

export interface LinkSessionInput {
  prisma: PrismaClient;
  /** Scoped to the connection and repository. */
  config: ServerConfig;
  runtime: AgentSessionRuntime;
  issue: string;
  threadId: string;
  worktreePath: string;
  /** Checked if given. */
  branch?: string;
  replace: boolean;
}

const OPEN = { status: { not: "closed" }, closedAt: null };
let queue: Promise<unknown> = Promise.resolve();

/** Makes a Delta thread that's already running the issue's session. One at a time, so a retry can't make a second. */
export function linkSession(input: LinkSessionInput): Promise<{ sessionId: string; created: boolean }> {
  const result = queue.then(() => link(input));
  queue = result.catch(() => undefined);
  return result;
}

async function link({ prisma, config, runtime, issue, threadId, worktreePath, branch, replace }: LinkSessionInput) {
  const cwd = path.resolve(worktreePath);
  if (branch) await assertBranch(cwd, branch);

  const issueLink = {
    provider: "linear",
    connectionId: config.activeConnectionId,
    resourceType: "issue-identifier",
    externalId: issue,
    relationship: "handles",
  };
  const threadLink = deltaThreadLink(threadId);
  const openWith = (resource: typeof issueLink, role?: string) =>
    prisma.runtimeSession.findMany({
      where: { ...OPEN, ...(role ? { role } : {}), resourceLinks: { some: { ...resource, endedAt: null } } },
    });
  // Delegates copy their parent's issue link, but comments go to the primary.
  const onIssue = await openWith(issueLink, "primary");
  const onThread = await openWith(threadLink);
  const existing = onThread.find((session) => onIssue.some(({ id }) => id === session.id));

  const others = [...new Map([...onIssue, ...onThread].map((session) => [session.id, session])).values()]
    .filter((session) => session.id !== existing?.id);
  if (others[0] && !replace) {
    const { id, name } = others[0];
    const what = onIssue.some((session) => session.id === id) ? `${issue} already has` : "This thread already belongs to";
    throw new SessionLinkError(`${what} an open session: ${id} (${name}). Send "replace": true to close it first.`, id);
  }

  if (!existing) {
    const source = { connectionId: config.activeConnectionId, repositoryId: config.activeRepositoryId, issueIdentifier: issue };
    if (await nativeLaunchControl(prisma, source)) {
      throw new SessionLinkError(`${issue} is under native ownership, so its comments can't go to a linked thread`);
    }
    // Comments on the issue only ever go to an open task's own session.
    const task = await prisma.remoteTask.findFirst({ where: { ...source, phase: { not: "closed" } } });
    if (task) throw new SessionLinkError(`${issue} has an open task: ${task.id}. Finish it before linking a thread.`);
  }

  // Before closing anything, because it fails if the thread isn't there.
  const adopted = existing ? null : await adoptDeltaThread({ config, command: agentCommands(config).delta!, threadId, cwd });
  for (const session of others) await closeSession({ prisma, runtime, sessionId: session.id, reason: `${issue} moved to Delta thread ${threadId}` });

  if (existing) {
    if (existing.cwd !== cwd) await move(prisma, runtime, existing.id, cwd);
    await connectMirror(prisma, existing.id, threadId);
    return { sessionId: existing.id, created: false };
  }

  const sessionId = await prisma.$transaction(async (tx) => {
    const { id } = await beginRuntimeSession(tx as PrismaClient, {
      // A closed session keeps its key, and the thread may be linked again.
      sessionKey: `link:${issue}:${adopted!.sessionId}`,
      name: `${issue} · linked thread`,
      agent: "delta",
      cwd,
      executionTarget: config.machine,
      repositoryId: config.activeRepositoryId,
      machineId: config.machine,
      role: "primary",
      lifecycle: "persistent",
      resourceLinks: [issueLink, threadLink],
    }, { labels: resolveInitialSessionLabels(config.repository, undefined) });
    // No acpxRecordId: the first message resumes the thread and makes the record.
    await tx.runtimeSession.update({ where: { id }, data: { acpxSessionId: adopted!.sessionId, status: "idle" } });
    return id;
  });
  await connectMirror(prisma, sessionId, threadId);
  return { sessionId, created: true };
}

async function assertBranch(cwd: string, branch: string): Promise<void> {
  const git = Bun.spawn(["git", "-C", cwd, "symbolic-ref", "--short", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([git.exited, new Response(git.stdout).text(), new Response(git.stderr).text()]);
  if (exitCode !== 0) throw new SessionLinkError(`Couldn't read the branch of ${cwd}: ${stderr.trim()}`);
  if (stdout.trim() !== branch) throw new SessionLinkError(`${cwd} is on ${stdout.trim()}, not ${branch}`);
}

async function move(prisma: PrismaClient, runtime: AgentSessionRuntime, sessionId: string, cwd: string): Promise<void> {
  if (!runtime.moveSession) throw new SessionLinkError("This runtime can't move a session to another folder");
  // The thread's own agent may be the one asking, in a turn from the Delta app. That turn doesn't use the session.
  const answering = (await runtime.getSession(sessionId))?.status === "active" && !(await latestDeltaAppTurn(prisma, sessionId))?.running;
  if (answering || (runtime.observeSessionActivity?.(sessionId).state ?? "unknown") !== "unknown") {
    throw new SessionLinkError(`Session ${sessionId} is answering a message, so it can't change folder yet. Try again when it's done.`, sessionId);
  }
  await runtime.moveSession(sessionId, cwd);
}

/** `/api/session-events` may already have made the thread's mirror in Linear. */
async function connectMirror(prisma: PrismaClient, sessionId: string, threadId: string): Promise<void> {
  const mirror = await findSessionMirrorBySessionKey(prisma, { sessionKey: threadId });
  if (!mirror) return;
  await prisma.$transaction([
    // Only one session can have it, and an earlier one for this thread is closed by now.
    prisma.runtimeSession.updateMany({ where: { sessionMirrorId: mirror.id, id: { not: sessionId } }, data: { sessionMirrorId: null } }),
    prisma.runtimeSession.update({ where: { id: sessionId }, data: { sessionMirrorId: mirror.id } }),
  ]);
}
