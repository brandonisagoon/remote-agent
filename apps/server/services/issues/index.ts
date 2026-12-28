import type { IssueOpening, PrismaClient } from "../../../../generated/prisma/client.ts";
import type { IssueCommands, RepositoryConfig, ServerConfig } from "../../../../lib/config.ts";
import type { IssueAppResponse, IssueParams, IssueResponse } from "../../contracts.ts";
import { askIssueCommand, IssueAppOutputSchema, IssueStatusOutputSchema } from "./command.ts";
import { findOpening, startOpening } from "./opening.ts";

const STATUS_TIMEOUT_MS = 30_000;
const APP_TIMEOUT_MS = 5 * 60_000;
/** Under the 60 seconds that proxies commonly allow a request. */
export const APP_WAIT_MS = 50_000;
/** Nobody came back for the link, and it may not work for much longer. */
const APP_KEEP_MS = 2 * 60_000;

export type IssueRepository = RepositoryConfig & { issues: IssueCommands };

/** A repository whose issues the web app can open. */
export function findIssueRepository(config: ServerConfig, repositoryId: string): IssueRepository | undefined {
  const repository = Object.hasOwn(config.repositories, repositoryId) ? config.repositories[repositoryId] : undefined;
  return repository?.issues ? repository as IssueRepository : undefined;
}

interface Input {
  prisma: PrismaClient;
  config: ServerConfig;
  repository: IssueRepository;
  issue: string;
}

async function look({ prisma, config, repository, issue }: Input): Promise<{ response: IssueResponse; opening: IssueOpening | null }> {
  const params: IssueParams = { repositoryId: repository.id, issue };
  const status = await askIssueCommand(IssueStatusOutputSchema, [...repository.issues.status, issue], { cwd: repository.root, timeoutMs: STATUS_TIMEOUT_MS });
  const opening = await findOpening({ prisma, installRoot: config.installRoot }, params);
  const state = opening?.state === "running" ? "running"
    : status.closed ? "closed"
    : status.ready ? "ready"
    : opening?.state === "failed" ? "failed" : "new";
  const steps = opening && (state === "running" || state === "failed") ? JSON.parse(opening.steps) as IssueResponse["steps"] : [];
  return {
    opening,
    response: {
      ...params,
      title: status.title,
      status: status.status,
      url: status.url,
      state,
      // The page shows the issue and the error itself.
      steps: steps.filter(({ step }) => step !== "issue" && step !== "error"),
      ...(state === "failed" && opening?.error ? { error: opening.error } : {}),
      links: state === "ready" ? status.links : [],
      hasApp: Boolean(repository.issues.app),
    },
  };
}

export async function getIssue(input: Input): Promise<IssueResponse> {
  return (await look(input)).response;
}

/** Starts opening the issue, unless there's nothing to open or it's already being opened. */
export async function startIssue(input: Input): Promise<IssueResponse> {
  const { response, opening } = await look(input);
  if (response.state !== "new" && response.state !== "failed") return response;
  const { prisma, config, repository, issue } = input;
  const params = { repositoryId: repository.id, issue };
  const started = await startOpening({ prisma, installRoot: config.installRoot }, params, opening, [...repository.issues.open, issue], repository.root);
  if (!started) return getIssue(input);
  const { error: _, ...rest } = response;
  return { ...rest, state: "running", steps: [] };
}

const appLinks = new Map<string, Promise<{ url: string } | { error: Error }>>();

/** A link that opens the issue's app signed in. Requests share the start of the app, but the link works once, so
 * only one of them gets it. The others, and ones that waited too long, are told to ask again. */
export async function getAppLink({ repository, issue, signal, waitMs = APP_WAIT_MS }: {
  repository: IssueRepository; issue: string; signal?: AbortSignal; waitMs?: number;
}): Promise<IssueAppResponse> {
  const command = repository.issues.app;
  if (!command) throw new Error(`${repository.id} has no issues.app command`);
  const key = `${repository.id}/${issue}`;
  let making = appLinks.get(key);
  if (!making) {
    const started = askIssueCommand(IssueAppOutputSchema, [...command, issue], { cwd: repository.root, timeoutMs: APP_TIMEOUT_MS })
      .catch((error: Error) => ({ error }));
    void started.then(() => setTimeout(() => { if (appLinks.get(key) === started) appLinks.delete(key); }, APP_KEEP_MS).unref());
    appLinks.set(key, making = started);
  }
  const result = await Promise.race([making, Bun.sleep(waitMs)]);
  // Whoever asked may have left, and would take the link with them.
  if (!result || signal?.aborted || appLinks.get(key) !== making) return { pending: true };
  appLinks.delete(key);
  if ("error" in result) throw result.error;
  return { url: result.url };
}
