import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { IssueAction, IssueParams } from "../../contracts.ts";
import type { IssueOpening, IssueOpeningState, PrismaClient } from "../../../../generated/prisma/client.ts";
import type { IssueOpeningStep } from "@remote-agent/shared-types";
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
  /** What comes after the setup. It's called again if the server stopped in the middle. */
  act(opening: IssueOpening): Promise<void>;
}

/** The server adds this step to the command's own. */
const ACTION_STEP = "action";
const ACTION_MESSAGES: Record<IssueAction, string> = {
  set_up: "Finishing",
  create_thread: "Making its Delta thread",
  start_agent: "Starting its agent",
};
/** Runs whose setup ended and whose action is going on. */
const acting = new Set<string>();

/** The setup worked, and what came after it didn't. */
export const failedAfterSetup = (opening: IssueOpening | null) =>
  opening?.state === "failed" && parseSavedSteps(opening).at(-1)?.step === ACTION_STEP;
const parseSavedSteps = ({ steps }: IssueOpening) => steps as unknown as IssueOpeningStep[];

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

/** Follows every opening that's going on, so that it also finishes when nobody has its page open. */
export async function advanceOpenings(context: Context): Promise<void> {
  for (const opening of await context.prisma.issueOpening.findMany({ where: { state: "running" } })) await update(context, opening);
}

/** Only the request that ends it removes its output. */
async function save({ prisma, installRoot }: Context, runId: string, data: { state: IssueOpeningState; steps?: IssueOpeningStep[]; error?: string | null }) {
  const { count } = await prisma.issueOpening.updateMany({ where: { runId, state: "running" }, data });
  const files = outputFiles(installRoot, runId);
  if (data.state !== "running" && count) for (const file of [files.stdout, files.stderr]) rmSync(file, { force: true });
}

function act(context: Context, opening: IssueOpening): void {
  if (acting.has(opening.runId)) return;
  acting.add(opening.runId);
  void context.act(opening)
    .then(() => save(context, opening.runId, { state: "done" }), (error: Error) => save(context, opening.runId, { state: "failed", error: redactCredentials(error.message) }))
    .catch((error) => console.error(`Couldn't save how opening ${opening.issueIdentifier} ended:`, error))
    .finally(() => acting.delete(opening.runId));
}

/** Saves what the run did since the last look. */
async function update(context: Context, opening: IssueOpening): Promise<IssueOpening> {
  const { prisma, installRoot } = context;
  if (opening.state !== "running" || acting.has(opening.runId)) return opening;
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
  if (last?.step === "done") {
    if (opening.action === "set_up") state = "done";
    else steps.push({ step: ACTION_STEP, message: ACTION_MESSAGES[opening.action] });
  } else if (last?.step === "error") [state, error] = ["failed", last.message];
  else if (!alive) {
    state = "failed";
    const problem = redactCredentials(Bun.stripANSI(await readEnd(files.stderr, 4096))).trim().split("\n").slice(-10).join("\n");
    error = ["It stopped before it finished.", problem].filter(Boolean).join("\n");
  } else if (age > LIMIT_MS && opening.processId !== null) {
    state = "failed";
    error = "It was stopped because it took longer than 30 minutes.";
    try { process.kill(-opening.processId, "SIGKILL"); } catch { /* It just ended. */ }
  }

  if (state !== "running" || !isDeepStrictEqual(steps, opening.steps)) await save(context, opening.runId, { state, steps, error });
  // Another request may have finished it first.
  const saved = await prisma.issueOpening.findUniqueOrThrow({ where: { id: opening.id } });
  if (last?.step === "done" && saved.runId === opening.runId && saved.state === "running") act(context, saved);
  return saved;
}

/** Takes the issue for a new run, unless another request did since `last` was read. */
async function claim({ prisma }: Context, { repositoryId, issue }: IssueParams, last: IssueOpening | null, action: IssueAction): Promise<string | undefined> {
  const runId = randomUUID(), startedAt = new Date();
  if (last) {
    const { count } = await prisma.issueOpening.updateMany({
      where: { runId: last.runId, state: { not: "running" } },
      data: { runId, startedAt, action, state: "running", steps: [], error: null, processId: null, processStartedAt: null },
    });
    return count ? runId : undefined;
  }
  try {
    await prisma.issueOpening.create({ data: { repositoryId, issueIdentifier: issue, runId, startedAt, action, steps: [] } });
    return runId;
  } catch (error) {
    if ((error as { code?: string }).code === UNIQUE_VIOLATION) return undefined;
    throw error;
  }
}

/** Runs `command` for the issue, then does `action`. Without a command, the issue is already set up. The command leads its own process group, so neither a restart of the server nor
 * `stopRepositoryCommands` stops it. Returns null if another request started one since `last` was read. */
export async function startOpening(context: Context, params: IssueParams, { last, action, command, cwd }: {
  last: IssueOpening | null; action: IssueAction; command: string[] | null; cwd: string;
}): Promise<IssueOpening | null> {
  const runId = await claim(context, params, last, action);
  if (!runId) return null;
  const { prisma, installRoot } = context;
  const files = outputFiles(installRoot, runId);
  mkdirSync(files.folder, { recursive: true, mode: 0o700 });
  if (!command) {
    // Like a command that had nothing to do, so that the rest is the same.
    writeFileSync(files.stdout, `${JSON.stringify({ step: "done", message: "Ready" })}\n`, { mode: 0o600 });
    return update(context, await prisma.issueOpening.findUniqueOrThrow({ where: { runId } }));
  }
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
