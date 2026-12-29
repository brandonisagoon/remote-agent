import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import { PROVIDERS } from "../../../../lib/providers.ts";
import { DeltaCli } from "../../../delta-acp/delta-cli.ts";
import { attachWorktrees, mountEnv } from "../../../delta-acp/worktrees.ts";
import { startFromTemplate } from "./template.ts";

const POLL_MS = 200;

/** Request IDs of turns that were started in the Delta app start with this. Such a turn is never ours to stop or continue. */
export const DELTA_APP = "delta-app:";

/** The session's latest turn, if it was started in the Delta app. */
export async function latestDeltaAppTurn(prisma: PrismaClient, sessionId: string): Promise<{ running: boolean } | null> {
  const event = await prisma.runtimeLifecycleEvent.findFirst({ where: { runtimeSessionId: sessionId }, orderBy: { sequence: "desc" } });
  return event?.requestId.startsWith(DELTA_APP) ? { running: event.phase === "started" } : null;
}

/** Where the server has delta-acp keep its session files. */
export function deltaStateDir(config: Pick<ServerConfig, "installRoot">): string {
  return path.join(config.installRoot, "delta-acp");
}

/** The parts of delta-acp's session file that the server uses. */
async function readSessionFile(config: Pick<ServerConfig, "installRoot">, acpSessionId: string): Promise<{ threadId?: string; sentBefore?: number | null } | null> {
  try {
    const file = path.join(deltaStateDir(config), `${encodeURIComponent(acpSessionId)}.json`);
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Delta has no connection; the column is required. */
export const deltaThreadLink = (threadId: string) =>
  ({ provider: "delta", connectionId: "local", resourceType: "thread", externalId: threadId, relationship: "runs" });

/** An option that the config gives delta-acp. */
function deltaOption(config: Pick<ServerConfig, "acpxAgentCommands">, name: string): string | undefined {
  const command = config.acpxAgentCommands.delta ?? [];
  const flag = command.indexOf(name);
  return flag >= 0 ? command[flag + 1] : undefined;
}

/** The same CLI as delta-acp uses. */
export function deltaCli(config: Pick<ServerConfig, "acpxAgentCommands">): DeltaCli {
  const { pathVariable, command: standard } = PROVIDERS.delta.cli;
  return new DeltaCli(deltaOption(config, "--delta-cli") || process.env[pathVariable!] || standard);
}

const WAIT = "Don't start yet. Reply with one short line saying you're ready, then wait until you're told to go.";

/**
 * Makes a thread with the files in `cwd`, whose agent hasn't started on `prompt`.
 *
 * With a template, the agent has been told the prompt and is waiting to go. Without one, it's Delta's own agent and
 * the thread is empty, or has the prompt as an unsent message if `draft`.
 */
export async function createDeltaThread(
  config: Pick<ServerConfig, "acpxAgentCommands" | "installRoot" | "deltaTemplate">,
  { title, prompt, draft, cwd, ownFiles = false }: {
    title: string; prompt: string; draft: boolean; cwd: string;
    /** Gives the thread a new copy of the checkout's commit, so that its edits don't end up in `cwd`. */
    ownFiles?: boolean;
  },
): Promise<string> {
  const delta = deltaCli(config);
  const organization = deltaOption(config, "--organization") || process.env.DELTA_ACP_ORGANIZATION;
  const { deltaTemplate: template } = config;
  await delta.checkReady();
  if (!ownFiles) await mountEnv(cwd, deltaStateDir(config));
  const threadId = template
    ? await startFromTemplate(delta, { template, organization, title, prompt: `${prompt}\n\n${WAIT}` })
    : await delta.createThread([`--title=${title}`, ...(draft ? [`--prompt=${prompt}`] : [])], { cwd, organization });
  try {
    await attachWorktrees(delta, cwd, threadId, ownFiles);
  } catch (error) {
    await archiveDeltaThread(config, threadId);
    throw error;
  }
  return threadId;
}

/** For a thread that nobody needs any more. It can be brought back in Delta, so failing only leaves it in the list. */
export async function archiveDeltaThread(config: Pick<ServerConfig, "acpxAgentCommands">, threadId: string): Promise<void> {
  await deltaCli(config).run(["thread", "archive", threadId]).catch((error) => console.warn(`Couldn't archive Delta thread ${threadId}:`, error));
}

/** Has delta-acp make a session for a thread that already exists, without starting its agent. Throws if it isn't there. */
export async function adoptDeltaThread(input: {
  config: Pick<ServerConfig, "installRoot">;
  command: string[];
  threadId: string;
  cwd: string;
}): Promise<{ sessionId: string }> {
  const child = Bun.spawn([...input.command, "--adopt", input.threadId, "--cwd", input.cwd], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, [PROVIDERS.delta.bundledAgent!.stateDirVariable]: deltaStateDir(input.config) },
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let result: { sessionId?: string; threadId?: string; error?: { message: string } } = {};
  try {
    result = JSON.parse(stdout);
  } catch {}
  if (result.error) throw new Error(result.error.message);
  if (!result.sessionId) throw new Error(`delta-acp couldn't open the thread. ${stderr.trim().slice(-500)}`.trim());
  if (result.threadId !== input.threadId) throw new Error(`Use the thread's own ID: ${result.threadId}`);
  return { sessionId: result.sessionId };
}

/** Whether delta-acp got as far as sending the last prompt to Delta. Setting up the thread can take a while.
 * A session file that's missing proves nothing, and sending a prompt twice is worse than not at all. */
export async function deltaPromptWasSent(config: Pick<ServerConfig, "installRoot">, acpSessionId: string | null): Promise<boolean> {
  return acpSessionId !== null && (await readSessionFile(config, acpSessionId))?.sentBefore !== null;
}

/**
 * Saves the session's Delta thread as a resource link, and returns the thread's ID.
 *
 * delta-acp creates the thread with the first prompt, so this waits for it until `signal` aborts or the
 * session fails. The ID comes from delta-acp's session file because acpx drops the `_meta` that also has it.
 */
export async function linkDeltaThread(input: {
  prisma: PrismaClient;
  config: Pick<ServerConfig, "installRoot">;
  sessionId: string;
  signal: AbortSignal;
}): Promise<string | null> {
  const { prisma, config, sessionId, signal } = input;
  while (true) {
    const lastTry = signal.aborted;
    const session = await prisma.runtimeSession.findUnique({ where: { id: sessionId } });
    if (session?.agentCommand !== "delta") return null;
    const threadId = session.acpxSessionId ? (await readSessionFile(config, session.acpxSessionId))?.threadId : null;
    if (threadId) {
      const link = { runtimeSessionId: sessionId, ...deltaThreadLink(threadId) };
      await prisma.runtimeSessionResourceLink.upsert({
        where: { runtimeSessionId_provider_connectionId_resourceType_externalId_relationship: link },
        create: link,
        update: {},
      });
      return threadId;
    }
    if (lastTry || session.status === "error" || session.status === "closed") return null;
    await Bun.sleep(POLL_MS);
  }
}

/** The session moved to another provider, so it no longer runs in its Delta thread. */
export async function endDeltaThreadLinks(prisma: PrismaClient, sessionId: string): Promise<void> {
  await prisma.runtimeSessionResourceLink.updateMany({
    where: { runtimeSessionId: sessionId, provider: "delta", endedAt: null },
    data: { endedAt: new Date() },
  });
}
