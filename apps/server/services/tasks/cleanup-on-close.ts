import { existsSync, realpathSync } from "node:fs";
import type { CloseCleanup, PrismaClient, RemoteTask } from "../../../../generated/prisma/client.ts";
import { scopeConfig, type ServerConfig } from "../../../../lib/config.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { createIssueComment } from "../../integrations/linear/comments.ts";
import { getSourceIssueForWorkflow } from "../../integrations/linear/session-store/source-issue/read.ts";
import type { LinearIssueWebhook } from "../../integrations/linear/webhook-types/index.ts";
import { runRepositoryCommand } from "../launches/repository-command.ts";
import { assertLinkedPathsIdle } from "./cleanup-open-handles.ts";
import { closeTaskSessions } from "./close-sessions.ts";
import { recordCloseCleanup } from "./completion.ts";
import { isProvisioningTask } from "./provision.ts";

const MINUTE = 60_000;
export const CLOSE_CLEANUP_RETRY_MS = [5 * MINUTE, 30 * MINUTE, 120 * MINUTE];
const POLL_MS = 5000;
const CLOSED_STATE_TYPES = ["completed", "canceled"];
const isClosed = (type: string | null | undefined) => CLOSED_STATE_TYPES.includes(type ?? "");

type Context = { prisma: PrismaClient; config: ServerConfig; runtime: AgentSessionRuntime };
const defaults = {
  readIssue: getSourceIssueForWorkflow as (config: ServerConfig, query: { id: string }) => Promise<{ state: { name: string; type?: string | null } } | null>,
  comment: createIssueComment,
  assertIdle: (worktreePath: string, ignoreProcesses: string[]) => assertLinkedPathsIdle([worktreePath], undefined, ignoreProcesses),
  run: runRepositoryCommand,
};
export type CloseCleanupDependencies = typeof defaults;

/** Queue the closed issue's envs. Only envs the repository's own command
 * created qualify. A reopened issue makes a waiting job re-read it now. */
export async function queueCloseCleanup(prisma: PrismaClient, config: ServerConfig, webhook: LinearIssueWebhook): Promise<boolean> {
  if (!config.repository.cleanupOnClose) return false;
  const tasks = await prisma.remoteTask.findMany({ where: { repositoryId: config.activeRepositoryId, connectionId: config.activeConnectionId,
    machineId: config.machine, issueIdentifier: webhook.data.identifier, worktreeFromCommand: true }, select: { id: true } });
  if (!isClosed(webhook.data.state?.type)) {
    await prisma.closeCleanup.updateMany({ where: { taskId: { in: tasks.map((task) => task.id) }, state: "queued" }, data: { nextRunAt: new Date() } });
    return false;
  }
  const request = { issueId: webhook.data.id, requestedAt: new Date(webhook.webhookTimestamp) };
  let queued = false;
  for (const task of tasks) {
    queued = await prisma.$transaction(async (tx) => {
      const existing = await tx.closeCleanup.findUnique({ where: { taskId: task.id } });
      if (existing && (existing.state === "done" || existing.requestedAt >= request.requestedAt)) return false;
      await tx.closeCleanup.upsert({ where: { taskId: task.id }, create: { taskId: task.id, ...request },
        update: { ...request, state: "queued", attempts: 0, nextRunAt: new Date(), detail: null } });
      return true;
    }) || queued;
  }
  return queued;
}

/** A turn is running or about to run, the env is still being created, or the owner paused the task. */
async function isBusy(runtime: AgentSessionRuntime, task: RemoteTask) {
  if (task.ownerPaused || isProvisioningTask(task.id)) return true;
  if (!task.worktreePath) return false;
  return (await runtime.listSessions({ cwd: task.worktreePath })).some((session) => session.cwd === task.worktreePath && session.status !== "closed"
    && (["active", "provisioning"].includes(session.status) || ["executing", "queued"].includes(runtime.observeSessionActivity?.(session.id).state ?? "unknown")));
}

async function runJob(input: Context, job: CloseCleanup, deps: CloseCleanupDependencies, signal?: AbortSignal) {
  const { prisma, runtime } = input;
  const task = await prisma.remoteTask.findUniqueOrThrow({ where: { id: job.taskId } });
  // A newer close or reopen replaces the job; this attempt's outcome is then stale.
  const settle = async (data: { state: string; attempts?: number; nextRunAt?: Date; detail: string | null }) =>
    (await prisma.closeCleanup.updateMany({ where: { taskId: job.taskId, requestedAt: job.requestedAt, state: job.state }, data })).count > 0;
  const repository = input.config.repositories[task.repositoryId], cleanup = repository?.cleanupOnClose;
  if (!repository || !cleanup) return settle({ state: "stopped", detail: "cleanupOnClose is no longer configured" });
  const config = scopeConfig(input.config, { connectionId: task.connectionId!, repositoryId: task.repositoryId });

  if (job.state === "reporting") {
    const posted = await deps.comment(config.linearApiKey, job.issueId,
      `Removing the env for \`${task.branchName}\` failed ${job.attempts} times, so it was left in place. Move the issue out of its closed status and back to try again.\n\n\`\`\`\`text\n${job.detail}\n\`\`\`\``);
    return settle(posted ? { state: "failed", detail: job.detail } : { state: "reporting", nextRunAt: new Date(Date.now() + CLOSE_CLEANUP_RETRY_MS[0]!), detail: job.detail });
  }

  try {
    // The branch, not the task, names the env the command removes.
    const newer = await prisma.remoteTask.findFirst({ where: { repositoryId: task.repositoryId, machineId: task.machineId, branchName: task.branchName, id: { not: task.id }, createdAt: { gt: task.createdAt } } });
    if (newer) return await settle({ state: "stopped", detail: `Task ${newer.id} now owns branch ${task.branchName}` });
    // The command removes whatever env has this branch, and creating ours may have failed because someone else's did.
    if (!task.worktreePath) {
      if (isProvisioningTask(task.id)) return;
      return await settle({ state: "stopped", detail: "No env was confirmed for this task. If creating it failed halfway, remove what's left by hand" });
    }
    if (await isBusy(runtime, task)) return;
    const issue = await deps.readIssue(config, { id: job.issueId });
    if (!issue) throw new Error("The issue could not be read from Linear");
    if (!isClosed(issue.state.type)) return await settle({ state: "stopped", detail: `The issue is ${issue.state.name}` });

    await prisma.remoteTask.update({ where: { id: task.id }, data: { phase: "closed", recoveryDetail: "Issue closed; removing its env" } });
    if (await isBusy(runtime, task)) return;
    await closeTaskSessions(prisma, runtime, task, { reason: "The issue was closed; its env is being removed", cancelled: "The issue was closed" });

    if (existsSync(task.worktreePath)) await deps.assertIdle(realpathSync(task.worktreePath), cleanup.ignoreProcesses);
    if (signal?.aborted) return;
    const output = await deps.run([...cleanup.command, task.branchName], { cwd: repository.root });
    if (existsSync(task.worktreePath)) throw new Error(`The cleanup command succeeded but ${task.worktreePath} still exists${output ? `\n${output}` : ""}`);
    await prisma.remoteTask.update({ where: { id: task.id }, data: { recoveryDetail: "Env removed after the issue was closed" } });
    await recordCloseCleanup(prisma, task, { requestedAt: job.requestedAt, outcome: "removed", attempts: job.attempts + 1, output });
    await settle({ state: "done", attempts: job.attempts + 1, detail: output || null });
  } catch (error) {
    if (signal?.aborted) return; // Cut off by a shutdown, so it runs again on the next start.
    const detail = error instanceof Error ? error.message : String(error), attempts = job.attempts + 1;
    const delay = CLOSE_CLEANUP_RETRY_MS[job.attempts];
    if (delay !== undefined) return settle({ state: "queued", attempts, nextRunAt: new Date(Date.now() + delay), detail });
    if (!await settle({ state: "reporting", attempts, nextRunAt: new Date(), detail })) return;
    await prisma.remoteTask.update({ where: { id: task.id }, data: { recoveryDetail: `Env removal failed: ${detail}` } });
    await recordCloseCleanup(prisma, task, { requestedAt: job.requestedAt, outcome: "failed", attempts, output: detail });
  }
}

export async function runCloseCleanups(input: Context, dependencies: Partial<CloseCleanupDependencies> = {}, signal?: AbortSignal) {
  const jobs = await input.prisma.closeCleanup.findMany({ where: { state: { in: ["queued", "reporting"] }, nextRunAt: { lte: new Date() } }, orderBy: { nextRunAt: "asc" } });
  for (const job of jobs) {
    if (signal?.aborted) return;
    try { await runJob(input, job, { ...defaults, ...dependencies }, signal); }
    catch (error) { console.error(`Close cleanup of task ${job.taskId} could not be updated:`, error); }
  }
}

export function startCloseCleanup(input: Context) {
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= runCloseCleanups(input, {}, stopping.signal).catch((error) => console.error("Close cleanup failed:", error)).finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, POLL_MS);
  timer.unref();
  tick();
  /** Starts nothing new, and waits for what's running. */
  return async () => {
    stopping.abort();
    clearInterval(timer);
    await running;
  };
}
