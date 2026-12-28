import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { IssueParams } from "../../contracts.ts";
import type { IssueOpening, IssueOpeningState, PrismaClient } from "../../../../generated/prisma/client.ts";
import { redactCredentials } from "../../../../lib/redact.ts";
import { parseSteps } from "./command.ts";
import { processStartedAt } from "./process.ts";

/** Between saving that a run starts and saving its process. Only a server that died in between takes longer. */
const STARTING_MS = 60_000;
/** One that hangs would otherwise keep the issue from ever being started again. */
const LIMIT_MS = 30 * 60_000;
const UNIQUE_VIOLATION = "P2002";

interface Context {
  prisma: PrismaClient;
  installRoot: string;
}

/** The command writes to files, not pipes, so that it can go on without the server. They're removed once it ended. */
function outputFiles(installRoot: string, runId: string) {
  const folder = path.join(installRoot, "issue-openings");
  return { folder, stdout: path.join(folder, `${runId}.stdout`), stderr: path.join(folder, `${runId}.stderr`) };
}

async function readEnd(file: string, bytes: number): Promise<string> {
  const content = Bun.file(file);
  return await content.exists() ? content.slice(Math.max(0, content.size - bytes)).text() : "";
}

export async function findOpening(context: Context, { repositoryId, issue }: IssueParams): Promise<IssueOpening | null> {
  const opening = await context.prisma.issueOpening.findUnique({
    where: { repositoryId_issueIdentifier: { repositoryId, issueIdentifier: issue } },
  });
  return opening && update(context, opening);
}

/** Saves what the run did since the last look. */
async function update({ prisma, installRoot }: Context, opening: IssueOpening): Promise<IssueOpening> {
  if (opening.state !== "running") return opening;
  const age = Date.now() - opening.startedAt.getTime();
  const alive = opening.processId === null
    ? age < STARTING_MS
    : await processStartedAt(opening.processId) === opening.processStartedAt;
  // After looking for the process, so that what it printed last isn't missed.
  const files = outputFiles(installRoot, opening.runId);
  const printed = parseSteps(await readEnd(files.stdout, 1_000_000));
  const last = printed.at(-1);
  // `issue` repeats what `issues.status` says, and the other two are the outcome.
  const steps = printed.filter(({ step }) => !["issue", "done", "error"].includes(step));

  let state: IssueOpeningState = "running", error: string | null = null;
  if (last?.step === "done") state = "done";
  else if (last?.step === "error") [state, error] = ["failed", last.message];
  else if (!alive) {
    state = "failed";
    const problem = redactCredentials(Bun.stripANSI(await readEnd(files.stderr, 4096))).trim().split("\n").slice(-10).join("\n");
    error = ["It stopped before it finished.", problem].filter(Boolean).join("\n");
  } else if (age > LIMIT_MS && opening.processId !== null) {
    state = "failed";
    error = "It was stopped because it took longer than 30 minutes.";
    try { process.kill(-opening.processId, "SIGKILL"); } catch { /* It just ended. */ }
  }

  if (state === "running" && isDeepStrictEqual(steps, opening.steps)) return opening;
  const { count } = await prisma.issueOpening.updateMany({
    where: { runId: opening.runId, state: "running" },
    data: { state, steps, error },
  });
  if (state !== "running" && count) for (const file of [files.stdout, files.stderr]) rmSync(file, { force: true });
  // Another request may have finished it first.
  return prisma.issueOpening.findUniqueOrThrow({ where: { id: opening.id } });
}

/** Takes the issue for a new run, unless another request did since `last` was read. */
async function claim({ prisma }: Context, { repositoryId, issue }: IssueParams, last: IssueOpening | null): Promise<string | undefined> {
  const runId = randomUUID(), startedAt = new Date();
  if (last) {
    const { count } = await prisma.issueOpening.updateMany({
      where: { runId: last.runId, state: { not: "running" } },
      data: { runId, startedAt, state: "running", steps: [], error: null, processId: null, processStartedAt: null },
    });
    return count ? runId : undefined;
  }
  try {
    await prisma.issueOpening.create({ data: { repositoryId, issueIdentifier: issue, runId, startedAt, steps: [] } });
    return runId;
  } catch (error) {
    if ((error as { code?: string }).code === UNIQUE_VIOLATION) return undefined;
    throw error;
  }
}

/** Runs `command` for the issue. It leads its own process group, so neither a restart of the server nor
 * `stopRepositoryCommands` stops it. Returns null if another request started one since `last` was read. */
export async function startOpening(context: Context, params: IssueParams, { last, command, cwd }: {
  last: IssueOpening | null; command: string[]; cwd: string;
}): Promise<IssueOpening | null> {
  const runId = await claim(context, params, last);
  if (!runId) return null;
  const { prisma, installRoot } = context;
  const files = outputFiles(installRoot, runId);
  mkdirSync(files.folder, { recursive: true, mode: 0o700 });
  const stdout = openSync(files.stdout, "a", 0o600), stderr = openSync(files.stderr, "a", 0o600);
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(command, { cwd, env: Bun.env, detached: true, stdin: "ignore", stdout, stderr });
  } catch (error) {
    for (const file of [files.stdout, files.stderr]) rmSync(file, { force: true });
    return prisma.issueOpening.update({
      where: { runId },
      data: { state: "failed", error: redactCredentials(error instanceof Error ? error.message : String(error)) },
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  child.unref();
  return prisma.issueOpening.update({
    where: { runId },
    // Empty if it's already gone, which no process matches.
    data: { processId: child.pid, processStartedAt: await processStartedAt(child.pid) ?? "" },
  });
}
