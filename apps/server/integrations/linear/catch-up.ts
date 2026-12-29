import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import {
  routeWebhookRepository,
  scopeConfig,
  WebhookNotSubscribedError,
  type ServerConfig,
  type WebhookConfig,
} from "../../../../lib/config.ts";
import type { LinearCredential } from "../../../../lib/linear-auth.ts";
import type { AgentSessionRuntime } from "../../../../types/runtime/index.ts";
import { isChangeHandled } from "../../services/receipts/store.ts";
import { linearDeliveryRequestKey, routeLinearDelivery } from "../../services/tasks/routing.ts";
import { linearGraphql } from "./client.ts";
import type { LinearCommentWebhook, LinearIssueWebhook } from "./webhook-types/index.ts";
import { commentChange, issueStateChange } from "./webhooks/change.ts";
import { handleCommentWebhook, handleIssueWebhook } from "./webhooks/index.ts";

const INTERVAL_MS = 10 * 60_000;
/** Re-read on every run, for clock differences and changes Linear indexes late. */
const OVERLAP_MS = 5 * 60_000;
/** A change that keeps failing stops holding the position back after this long:
 * the span of Linear's own webhook retries (1 minute, 1 hour, 6 hours). */
const GIVE_UP_MS = 7 * 60 * 60_000 + 60_000;
/** Linear's `editedAt` and `updatedAt` for one edit need not match exactly. */
const EDIT_TOLERANCE_MS = 1000;

interface Team { id: string; key: string }
interface IssueRef { id: string; identifier: string; title: string; team: Team; project: { id: string } | null }
interface ChangedComment {
  id: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  editedAt: string | null;
  parentId: string | null;
  user: { id: string; name: string } | null;
  issue: IssueRef | null;
  documentContent: { issue: IssueRef | null } | null;
}
interface HistoryEntry {
  createdAt: string;
  updatedAt: string;
  actorId: string | null;
  fromStateId: string | null;
  toStateId: string | null;
}
interface ChangedIssue extends IssueRef {
  updatedAt: string;
  assignee: { id: string } | null;
  state: { id: string; name: string; type: string };
  history: { nodes: HistoryEntry[]; pageInfo: { hasNextPage: boolean } };
}
interface Page<T> {
  organization: { id: string };
  page: { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

const ISSUE_REF = "id identifier title team { id key } project { id }";
const CHANGED_COMMENTS = `
  query ChangedComments($since: DateTimeOrDuration!, $after: String) {
    organization { id }
    page: comments(first: 50, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: $since } }) {
      nodes {
        id body createdAt updatedAt editedAt parentId user { id name }
        issue { ${ISSUE_REF} } documentContent { issue { ${ISSUE_REF} } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;
const CHANGED_ISSUES = `
  query ChangedIssues($since: DateTimeOrDuration!, $after: String) {
    organization { id }
    page: issues(first: 50, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: $since } }) {
      nodes {
        ${ISSUE_REF} updatedAt assignee { id } state { id name type }
        history(first: 25) {
          nodes { createdAt updatedAt actorId fromStateId toStateId }
          pageInfo { hasNextPage }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

async function readChanges<T>(credential: LinearCredential, query: string, since: Date, signal?: AbortSignal) {
  const nodes: T[] = [];
  let after: string | null = null;
  while (true) {
    signal?.throwIfAborted();
    const data: Page<T> = await linearGraphql(credential, query, { since: since.toISOString(), after }, signal);
    nodes.push(...data.page.nodes);
    const { hasNextPage, endCursor } = data.page.pageInfo;
    if (!hasNextPage) return { organizationId: data.organization.id, nodes };
    if (!endCursor || endCursor === after) throw new Error("Linear returned an incomplete page of changes");
    after = endCursor;
  }
}

function commentWebhook(comment: ChangedComment, since: Date, organizationId: string): LinearCommentWebhook | null {
  const issue = comment.issue ?? comment.documentContent?.issue;
  if (!issue) return null;
  const created = Date.parse(comment.createdAt) >= since.getTime();
  const editedAt = comment.editedAt ? Date.parse(comment.editedAt) : NaN;
  const edited = editedAt >= since.getTime();
  // `updatedAt` also moves for reactions and resolved threads.
  if (!created && !edited) return null;
  return {
    type: "Comment",
    action: created ? "create" : "update",
    webhookTimestamp: Date.parse(comment.updatedAt),
    organizationId,
    catchUp: {
      observedAt: comment.updatedAt,
      handledAfter: edited ? new Date(editedAt - EDIT_TOLERANCE_MS).toISOString() : null,
    },
    data: {
      id: comment.id,
      body: comment.body,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      issueId: issue.id,
      parentId: comment.parentId,
      userId: comment.user?.id ?? null,
      user: comment.user,
      issue,
    },
  };
}

function issueWebhook(issue: ChangedIssue, since: Date, startedAt: Date, organizationId: string): LinearIssueWebhook | null {
  const history = issue.history.nodes;
  const entered = history.find((entry) => entry.fromStateId && entry.toStateId && entry.fromStateId !== entry.toStateId);
  if (!entered || entered.toStateId !== issue.state.id) return null;
  // Linear groups nearby changes into one entry, so the state can have changed
  // at any time between its creation and its last update.
  if (Date.parse(entered.updatedAt) < since.getTime() || Date.parse(entered.createdAt) < startedAt.getTime()) return null;
  // Only receipts from after the issue last left this state belong to this visit.
  const left = history.find((entry) => entry.fromStateId === issue.state.id && entry.toStateId && entry.toStateId !== issue.state.id);
  const oldest = history[history.length - 1]!;
  const handledAfter = left?.createdAt ?? (issue.history.pageInfo.hasNextPage ? oldest.createdAt : null);
  return {
    type: "Issue",
    action: "update",
    webhookTimestamp: Date.parse(entered.createdAt),
    organizationId,
    ...(entered.actorId ? { actor: { id: entered.actorId } } : {}),
    catchUp: { observedAt: issue.updatedAt, handledAfter },
    data: {
      id: issue.id,
      identifier: issue.identifier,
      updatedAt: entered.createdAt,
      assigneeId: issue.assignee?.id ?? null,
      state: issue.state,
      team: issue.team,
    },
    updatedFrom: { stateId: entered.fromStateId },
  };
}

interface Change {
  webhook: LinearCommentWebhook | LinearIssueWebhook;
  issue: IssueRef;
  actorId: string | undefined;
}

export interface LinearCatchUpInput {
  prisma: PrismaClient;
  config: ServerConfig;
  agentRuntime: AgentSessionRuntime;
}

async function handleChange(input: LinearCatchUpInput, webhookConfig: WebhookConfig, { webhook, issue, actorId }: Change) {
  const { prisma, config, agentRuntime } = input;
  const webhookId = webhookConfig.id;
  const connectionId = webhookConfig.connectionId;
  let repositoryId: string;
  try {
    repositoryId = routeWebhookRepository(config, webhookId, {
      "linear.organizationId": webhook.organizationId,
      "linear.teamId": issue.team.id,
      "linear.teamKey": issue.team.key,
      "linear.projectId": issue.project?.id,
      "linear.userId": actorId,
    }).id;
  } catch (error) {
    if (error instanceof WebhookNotSubscribedError) return;
    throw error;
  }
  const deliveryId = `catch-up:${webhook.type}:${webhook.data.id}:${webhook.catchUp!.observedAt}`;
  if (config.routing?.ingress) {
    if (await prisma.taskDelivery.findUnique({ where: { requestKey: linearDeliveryRequestKey(connectionId, deliveryId) } })) return;
    // The owning host routes this again, so it needs the issue's team and project.
    const data = webhook.type === "Issue"
      ? { ...webhook.data, teamId: issue.team.id, projectId: issue.project?.id }
      : webhook.data;
    await routeLinearDelivery({ prisma, config, webhookId, connectionId, repositoryId, deliveryId, webhook: JSON.parse(JSON.stringify({ ...webhook, data })) });
    return;
  }
  const scoped = { prisma, config: scopeConfig(config, { connectionId, repositoryId, webhookId }), agentRuntime, deliveryId };
  // The handlers check again when they record the change; this saves their Linear reads.
  if (webhook.type === "Issue") {
    if (!(await isChangeHandled(prisma, webhookId, issueStateChange(webhook)))) await handleIssueWebhook({ ...scoped, webhook });
  } else if (!(await isChangeHandled(prisma, webhookId, commentChange(webhook)))) {
    // Still worth handling although it is recorded: this is a later edit.
    const recorded = await prisma.webhookReceipt.findFirst({ where: { webhookId, changeKey: commentChange(webhook).key } });
    await handleCommentWebhook({ ...scoped, webhook: recorded ? { ...webhook, action: "update" } : webhook });
  }
}

function isRateLimited(error: unknown): boolean {
  return error instanceof Error && /\bHTTP 429\b|RATELIMITED|rate limit/i.test(error.message);
}

/** Hands every change since the saved position to the webhook handlers, then
 * moves the position. Any failure leaves it in place, so the next run retries;
 * receipts keep the changes that did succeed from running again. */
export async function catchUpLinear(
  input: LinearCatchUpInput & { webhookId: string; failures: Map<string, number>; signal?: AbortSignal; now?: Date },
): Promise<void> {
  const { prisma, config, webhookId, failures, signal } = input;
  const now = input.now ?? new Date();
  const cursor = await prisma.linearSyncCursor.findUnique({ where: { webhookId } });
  if (!cursor) {
    await prisma.linearSyncCursor.create({ data: { webhookId, position: now, createdAt: now } });
    return;
  }
  const webhookConfig = config.webhooks[webhookId]!;
  const connection = config.connections[webhookConfig.connectionId];
  if (!connection) throw new Error("Linear connection missing");
  const since = new Date(Math.max(cursor.position.getTime() - OVERLAP_MS, cursor.createdAt.getTime()));

  const issues = await readChanges<ChangedIssue>(connection.apiKey, CHANGED_ISSUES, since, signal);
  const comments = await readChanges<ChangedComment>(connection.apiKey, CHANGED_COMMENTS, since, signal);
  const changes: Change[] = [];
  for (const issue of issues.nodes) {
    const webhook = issueWebhook(issue, since, cursor.createdAt, issues.organizationId);
    const actorId = webhook?.actor?.id;
    // Our own status changes are not requests. The comment handler already
    // ignores our own comments.
    if (webhook && ![connection, ...Object.values(connection.agents)].some(({ agentUserId }) => agentUserId === actorId)) changes.push({ webhook, issue, actorId });
  }
  for (const comment of comments.nodes) {
    const webhook = commentWebhook(comment, since, comments.organizationId);
    if (webhook) changes.push({ webhook, issue: (comment.issue ?? comment.documentContent!.issue)!, actorId: comment.user?.id });
  }

  let complete = true;
  for (const change of changes.sort((a, b) => a.webhook.webhookTimestamp - b.webhook.webhookTimestamp)) {
    signal?.throwIfAborted();
    const { type, data, webhookTimestamp } = change.webhook;
    const id = `${type} ${data.id} at ${new Date(webhookTimestamp).toISOString()}`;
    try {
      await handleChange(input, webhookConfig, change);
      failures.delete(id);
    } catch (error) {
      if (isRateLimited(error)) throw error;
      const failingSince = failures.get(id) ?? now.getTime();
      failures.set(id, failingSince);
      const abandoned = now.getTime() - failingSince >= GIVE_UP_MS;
      if (!abandoned) complete = false;
      console.error(`Linear catch-up ${abandoned ? "gave up on" : "will retry"} ${id}:`, error);
    }
  }
  if (complete) await prisma.linearSyncCursor.update({ where: { webhookId }, data: { position: now } });
}

export function startLinearCatchUp(input: LinearCatchUpInput & { healthy: () => Promise<boolean> }): () => Promise<void> {
  const { config } = input;
  // A receiver gets its changes, caught up or not, from the ingress host.
  if (config.routing?.receiverOnly) return async () => {};
  const failures = new Map<string, number>();
  let running: Promise<void> | null = null;
  const stopping = new AbortController();
  const run = async () => {
    if (!(await input.healthy())) return;
    for (const webhookId of Object.keys(config.webhooks)) {
      await catchUpLinear({ ...input, webhookId, failures, signal: stopping.signal }).catch((error) => {
        if (stopping.signal.aborted) return;
        console.error(`Linear catch-up failed for ${webhookId}; the next run retries:`, error);
      });
    }
  };
  const tick = () => {
    running ??= run()
      .catch((error) => console.error("Linear catch-up failed:", error))
      .finally(() => { running = null; });
  };
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
  tick();
  return async () => {
    stopping.abort();
    clearInterval(timer);
    await running;
  };
}
