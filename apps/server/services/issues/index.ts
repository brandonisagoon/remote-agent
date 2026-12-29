import type { IssueAction, IssueAppResponse, IssueResponse, IssueState } from "@remote-agent/shared-types";

import type { IssueOpening, PrismaClient } from "../../../../generated/prisma/client.ts";
import type { IssueCommands, RepositoryConfig, ServerConfig } from "../../../../lib/config.ts";
import type { IssueAppLinkResponse } from "../../contracts.ts";
import { buildEditorDeepLink, buildEditorPromptLink } from "../../../../lib/machines/editor-link.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import type { IssueThread } from "./thread.ts";
import { canUseDelta, findIssueAgent, issueConnection, runIssueAction, worksIn, type IssueAgent } from "./agent.ts";
import { askIssueCommand, askIssueStatus, IssueAppOutputSchema, type IssueWorkspace } from "./command.ts";
import { advanceOpenings, failedAfterSetup, findOpening, startOpening } from "./opening.ts";

const ADVANCE_MS = 1000;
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
  runtime: AgentSessionRuntime;
  repository: IssueRepository;
  issue: string;
}

/** Prisma's types. The route turns them into the shared ones. */
export interface IssueDetail {
  issue: IssueResponse;
  opening: IssueOpening | null;
  worktree: string | null;
  apps: IssueAppResponse[];
  canStartAgent: boolean;
  agentStarted: boolean;
  hasPreview: boolean;
}

const askStatus = (repository: IssueRepository, issue: string) => askIssueStatus(repository.issues, repository.root, issue);

function issueState(closed: boolean, isSetUp: boolean, opening: IssueOpening | null): IssueState {
  if (opening?.state === "running") return "running";
  if (closed) return "closed";
  if (isSetUp) return failedAfterSetup(opening) ? "failed" : "ready";
  return opening?.state === "failed" ? "failed" : "new";
}

/** Delta first, then the connection's editors. */
function issueApps(config: ServerConfig, repositoryId: string, workspace: IssueWorkspace | null, agent: IssueAgent | null): IssueAppResponse[] {
  const editors = issueConnection(config, repositoryId)?.editors ?? [];
  return [
    ...(canUseDelta(config, repositoryId)
      ? [{ name: "Delta", action: "create_thread" as const, url: workspace && agent?.threadId ? `delta://thread/${agent.threadId}` : null, promptUrl: null }]
      : []),
    ...editors.map(({ name, scheme, connection, remoteHost }) => ({
      name,
      action: "set_up" as const,
      url: workspace && buildEditorDeepLink(connection, scheme, remoteHost, workspace.path),
      promptUrl: workspace && !agent?.started ? buildEditorPromptLink(scheme, workspace.prompt) : null,
    })),
  ];
}

function openingContext({ prisma, config, runtime }: Pick<Input, "prisma" | "config" | "runtime">) {
  return {
    prisma,
    installRoot: config.installRoot,
    async act({ repositoryId, issueIdentifier: issue, action }: IssueOpening) {
      const repository = findIssueRepository(config, repositoryId);
      if (!repository) throw new Error(`${repositoryId} has no commands for issues any more`);
      const { title, workspace } = await askStatus(repository, issue);
      if (!workspace) throw new Error("Setting it up finished, but issues.status says it has no workspace");
      await runIssueAction({ prisma, config, runtime, repositoryId, issue, title, action, workspace });
    },
  };
}

export async function getIssue(input: Input): Promise<IssueDetail> {
  const { prisma, config, repository, issue } = input;
  const params = { repositoryId: repository.id, issue };
  // Before asking for the status, which would otherwise be older than an opening that just ended.
  const opening = await findOpening(openingContext(input), params);
  const { title, status, url, closed, workspace } = await askStatus(repository, issue);
  const found = await findIssueAgent(prisma, config, params);
  const agent = found && worksIn(found, workspace) ? found : null;
  return {
    issue: { repositoryId: repository.id, identifier: issue, title, status, url, state: issueState(closed, Boolean(workspace), opening) },
    opening,
    worktree: workspace?.branch ?? null,
    apps: closed ? [] : issueApps(config, repository.id, workspace, agent),
    canStartAgent: !closed && !agent?.started && canUseDelta(config, repository.id),
    agentStarted: Boolean(agent?.started),
    hasPreview: Boolean(workspace && !closed && repository.issues.app),
  };
}

/** Sets the issue up if it isn't yet, then does `action`. Changes nothing if it's closed or already being opened. */
export async function startIssue(input: Input, action: IssueAction): Promise<IssueDetail> {
  const detail = await getIssue(input);
  const { state } = detail.issue;
  if (state === "closed" || state === "running" || (detail.worktree && action === "set_up")) return detail;
  const { repository, issue } = input;
  await startOpening(openingContext(input), { repositoryId: repository.id, issue }, {
    last: detail.opening, action, command: detail.worktree ? null : [...repository.issues.open, issue], cwd: repository.root,
  });
  return getIssue(input);
}

const building = new Map<string, Promise<IssueThread>>();

/** Has the issue built: sets it up and gives it a new thread, unless an agent has already started on it.
 * Requests at the same time get the same thread. */
export function buildIssue(input: Omit<Input, "repository"> & { onStarted(threadId: string): Promise<unknown>; pollMs?: number }): Promise<IssueThread> {
  const key = `${input.config.activeRepositoryId}/${input.issue}`;
  let thread = building.get(key);
  if (!thread) {
    thread = build(input).finally(() => building.delete(key));
    building.set(key, thread);
  }
  return thread;
}

async function build({ onStarted, pollMs = 2000, ...rest }: Parameters<typeof buildIssue>[0]): Promise<IssueThread> {
  const { prisma, config, issue } = rest;
  const repository = findIssueRepository(config, config.activeRepositoryId);
  if (!repository) throw new Error(`${config.activeRepositoryId} has no commands for issues`);
  if (!canUseDelta(config, repository.id)) throw new Error("Delta isn't one of this server's providers");
  const input = { ...rest, repository };
  let asked = false;
  while (true) {
    // Someone may be opening it in the web app, which may or may not give it a thread.
    let detail = await getIssue(input);
    if (detail.issue.state === "closed") throw new Error(`${issue} is ${detail.issue.status}. Reopen it first`);
    if (detail.issue.state !== "running") {
      const { workspace } = await askStatus(repository, issue);
      const agent = await findIssueAgent(prisma, config, { repositoryId: repository.id, issue });
      if (workspace && agent && worksIn(agent, workspace)) {
        if (agent.started) return { sessionId: agent.sessionId, opening: "" };
        if (agent.threadId) await onStarted(agent.threadId);
        // An agent from the template was told to wait.
        return { sessionId: agent.sessionId, opening: `${config.deltaTemplate ? "Go ahead.\n\n" : ""}${workspace.prompt}\n\n` };
      }
      if (asked) throw new Error(detail.opening?.error ?? `${issue} was set up, but it has no thread`);
      asked = true;
      detail = await startIssue(input, "create_thread");
    }
    if (detail.issue.state === "running") await Bun.sleep(pollMs);
  }
}

/** Finishes openings while nobody looks at them. */
export function startIssueOpenings(input: Pick<Input, "prisma" | "config" | "runtime">): () => Promise<void> {
  const context = openingContext(input);
  let advancing: Promise<void> | undefined;
  const timer = setInterval(() => {
    advancing ??= advanceOpenings(context).catch((error) => console.error("Couldn't follow the issues that are being opened:", error)).finally(() => { advancing = undefined; });
  }, ADVANCE_MS);
  return async () => {
    clearInterval(timer);
    await advancing;
  };
}

const appLinks = new Map<string, Promise<{ url: string } | { error: Error }>>();

/** A link that opens the issue's app signed in. Requests share the start of the app, but the link works once, so
 * only one of them gets it. The others, and ones that waited too long, are told to ask again. */
export async function getAppLink({ repository, issue, signal, waitMs = APP_WAIT_MS }: {
  repository: IssueRepository; issue: string; signal?: AbortSignal; waitMs?: number;
}): Promise<IssueAppLinkResponse> {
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
