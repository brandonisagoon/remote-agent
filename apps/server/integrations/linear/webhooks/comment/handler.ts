import { nativeReportIngress } from "../../../../services/sessions/source-message-publication.ts";
import { observeNativeReportWebhook, assertNativeReportWebhook, type NativeReportWebhook } from "../../native-report-ingress.ts";
import type { PrismaClient } from "../../../../../../generated/prisma/client.ts";
import { isAgentUser, type ServerConfig } from "../../../../../../lib/config.ts";
import type { AgentSessionRuntime } from "../../../../../../types/runtime/index.ts";
import { bunCommandClient } from "../../../../transports/command/index.ts";
import { DispatchEventType } from "../../../../../../types/dispatcher/index.ts";
import type { LinearCommentWebhook } from "../../webhook-types/index.ts";
import { dispatchEvent } from "../../../../services/dispatcher/index.ts";
import { findThreadSession } from "../../../../services/sessions/threads.ts";
import { createWebhookReceipt } from "../../../../services/receipts/store.ts";
import { deliverInstructions, queueInstruction } from "../../../../services/sessions/inbox.ts";
import { getIssueWorkGraph } from "../../session-store/source-issue/work-graph.ts";
import { getSourceIssueParent } from "../../session-store/source-issue/read.ts";
import { withToolingInstructions } from "../../../../../../lib/skills/compose.ts";
import { matchWorkflows } from "../../../../workflows/match.ts";
import { recordSourceMessage, sourceMessageId, type SourceMessageInput } from "../../../../services/sessions/source-messages.ts";
import { commentChange } from "../change.ts";
import { readNativeReportOrigin } from "../../../../services/sessions/native-report-origin.ts";
import { mentionedAgents, readDeliveryComment } from "../../comment-context.ts";

/** Source messages this process is finding an agent for. Setting an issue up takes minutes. */
const routing = new Set<string>();
export const isRouting = (sourceMessageId: string) => routing.has(sourceMessageId);

function messageSource(config: ServerConfig, webhook: LinearCommentWebhook) {
  const data = webhook.data;
  return { provider: "linear", connectionId: config.activeConnectionId, repositoryId: config.activeRepositoryId,
    machineId: config.machine, resourceId: data.issue!.id, resourceIdentifier: data.issue!.identifier,
    commentId: data.id, threadRootId: data.parentId ?? data.id, authorId: data.userId ?? data.user!.id,
    body: data.body, presentation: config.repository.conversationReactions ?? {} };
}

/** A subscription without an explicit actor is not owner authorization. The
 * ingress has already checked the complete subscription before this handler. */
function isSubscribedOwner(config: ServerConfig, authorId: string | null): boolean {
  return Boolean(authorId && config.webhooks[config.activeWebhookId]?.repositoryRouting[config.activeRepositoryId]?.when
    ?.some((condition) => condition["linear.userId"]?.includes(authorId)));
}

async function sourcePrimary(prisma: PrismaClient, config: ServerConfig, identifier: string) {
  const tasks = await prisma.remoteTask.findMany({ where: {
    issueIdentifier: identifier, connectionId: config.activeConnectionId,
    repositoryId: config.activeRepositoryId, machineId: config.machine,
  } });
  const candidates = [];
  for (const task of tasks) {
    if (task.phase === "closed" || !task.primarySessionId) continue;
    const session = await prisma.runtimeSession.findFirst({ where: {
      id: task.primarySessionId!, role: "primary", status: { not: "closed" },
      repositoryId: task.repositoryId, machineId: task.machineId, cwd: task.worktreePath ?? "",
      resourceLinks: { some: { provider: "linear", connectionId: config.activeConnectionId,
        resourceType: "issue-identifier", relationship: "handles", externalId: identifier, endedAt: null } },
    } });
    if (session) candidates.push(session);
  }
  return { primary: candidates.length === 1 ? candidates[0]! : null,
    reason: candidates.length > 1 ? "ambiguous_source_primary" : tasks.length ? "source_primary_unavailable" : null };
}

/** Whether an open session works on the issue, and its ID. No ID if there are several: the router picks from those. */
async function linkedSession(prisma: PrismaClient, config: ServerConfig, identifier: string) {
  const sessions = await prisma.runtimeSession.findMany({ take: 2, where: {
    role: "primary", status: { not: "closed" }, closedAt: null, repositoryId: config.activeRepositoryId, machineId: config.machine,
    resourceLinks: { some: { provider: "linear", connectionId: config.activeConnectionId,
      resourceType: "issue-identifier", relationship: "handles", externalId: identifier, endedAt: null } },
  } });
  return { exists: sessions.length > 0, id: sessions.length === 1 ? sessions[0]!.id : null };
}

async function childPrimary(prisma: PrismaClient, config: ServerConfig, identifier: string) {
  const links = await prisma.runtimeSessionResourceLink.findMany({ where: {
    provider: "linear", connectionId: config.activeConnectionId, resourceType: "issue-identifier",
    relationship: "child", externalId: identifier,
  } });
  const candidates = [];
  for (const link of links) {
    if (link.endedAt) continue;
    const task = await prisma.remoteTask.findUnique({ where: { primarySessionId: link.runtimeSessionId } });
    if (!task?.issueIdentifier || task.connectionId !== config.activeConnectionId || task.repositoryId !== config.activeRepositoryId || task.machineId !== config.machine || task.phase === "closed") continue;
    const ownership = await sourcePrimary(prisma, config, task.issueIdentifier);
    if (ownership.primary?.id === link.runtimeSessionId) candidates.push({ primary: ownership.primary, parentIdentifier: task.issueIdentifier });
  }
  return { owner: candidates.length === 1 ? candidates[0]! : null,
    reason: candidates.length > 1 ? "ambiguous_child_primary" : links.length ? "child_primary_unavailable" : null };
}

async function queueOwnerComment(input: {
  prisma: PrismaClient; config: ServerConfig; agentRuntime: AgentSessionRuntime;
  deliveryId: string; webhook: LinearCommentWebhook; sessionId: string;
  parentIdentifier?: string; questionId?: string; discoveredChild?: boolean;
  nativeReport?: NativeReportWebhook;
}): Promise<CommentWebhookResult> {
  const { prisma, config, webhook, sessionId } = input;
  const data = webhook.data;
  // A Linear retry can carry a different delivery ID. An unchanged comment
  // still has one instruction, while a genuine edit is a new owner message.
  let sourceInput: SourceMessageInput = messageSource(config, webhook);
  const report = input.nativeReport ? null : await nativeReportIngress(prisma, config, sourceInput);
  if (input.nativeReport) sourceInput = { ...sourceInput, authorId: input.nativeReport.authorId, revision: input.nativeReport.revision };
  if (report && !report.informational) sourceInput = { ...sourceInput, revision: report.revision };
  const requestId = sourceMessageId(sourceInput);
  const queued = await prisma.$transaction(async (tx) => {
    const session = await tx.runtimeSession.findUnique({ where: { id: sessionId } });
    const task = await tx.remoteTask.findUnique({ where: { primarySessionId: sessionId } });
    if (input.parentIdentifier) {
      // Discovery includes remote reads. A child may acquire its own task
      // during those reads; never steal its comment for the old parent.
      const direct = await sourcePrimary(tx as PrismaClient, config, data.issue!.identifier);
      if (direct.primary || direct.reason) throw new Error("Child acquired its own task before owner comment delivery");
      if (input.discoveredChild) {
        const identity = { runtimeSessionId: sessionId, provider: "linear", connectionId: config.activeConnectionId,
          resourceType: "issue-identifier", externalId: data.issue!.identifier, relationship: "child" };
        await tx.runtimeSessionResourceLink.upsert({ where: { runtimeSessionId_provider_connectionId_resourceType_externalId_relationship: identity }, create: identity, update: {} });
      }
    }
    const currentOwner = input.parentIdentifier
      ? (await childPrimary(tx as PrismaClient, config, data.issue!.identifier)).owner
      : await sourcePrimary(tx as PrismaClient, config, data.issue!.identifier);
    if (!session || session.status === "closed" || session.role !== "primary" || !task || task.phase === "closed" || currentOwner?.primary?.id !== sessionId || (input.parentIdentifier && task.issueIdentifier !== input.parentIdentifier)) {
      throw new Error("Owner comment target closed before durable delivery");
    }
    const receipt = await createWebhookReceipt(tx as PrismaClient, {
      webhookId: config.activeWebhookId, connectionId: config.activeConnectionId,
      repositoryId: config.activeRepositoryId, provider: "linear", deliveryId: input.deliveryId,
      eventType: "comment", trigger: input.parentIdentifier ? "child-owner" : "owner", resourceId: data.issue!.identifier,
      commentId: data.id, status: "accepted", detail: `instruction:${requestId}`,
      change: commentChange(webhook),
    });
    if (!receipt) return false;
    if (input.nativeReport) await assertNativeReportWebhook(tx, input.nativeReport);
    if (report) {
      const current = await tx.runtimeSourceMessageResolution.findUnique({ where: { id: report.receiptId } });
      if (current?.fingerprint !== report.fingerprint) throw new Error("Native report provenance changed during ingress");
      if (report.informational) {
        await tx.webhookReceipt.update({ where: { id: receipt.id }, data: { status: "ignored", detail: "external_informational_report" } });
        return false;
      }
    }
    const source = await recordSourceMessage(tx, sourceInput);
    const question = input.questionId ? await tx.runtimeQuestion.findFirst({ where: {
      id: input.questionId, runtimeSessionId: sessionId, connectionId: config.activeConnectionId,
    } }) : null;
    const previous = await tx.runtimeInstruction.findUnique({ where: { id: requestId } });
    if (source.state !== "routing" && !previous) {
      await tx.webhookReceipt.update({ where: { id: receipt.id }, data: { status: "ignored", detail: "comment_already_handled" } });
      return false;
    }
    if (previous && previous.sessionId !== sessionId) throw new Error("Owner comment is already bound to another primary");
    const prompt = `${question ? `This answers your earlier question in this thread.\nQuestion: ${question.body}\n\n` : ""}[Linear ${data.issue!.identifier}${input.parentIdentifier ? ` — direct child of ${input.parentIdentifier}` : ""} — owner comment ${data.id}]\n${data.body}`;
    // An accepted message retains its exact pinned-policy payload on retry,
    // even if the checkout becomes unavailable before acknowledgement.
    await queueInstruction(tx, { sessionId, requestId, sourceMessageId: source.id, text: previous?.text ?? (task.pinnedToolingRoot
      ? withToolingInstructions(prompt, session.cwd, task.pinnedToolingRoot) : prompt) });
    if (question) {
      await tx.runtimeQuestion.update({ where: { id: question.id }, data: { state: "answered", error: null } });
      await tx.runtimeSessionResourceLink.updateMany({ where: { runtimeSessionId: sessionId, provider: "linear", connectionId: config.activeConnectionId, resourceType: "comment-thread", externalId: question.id, relationship: "question", endedAt: null }, data: { relationship: "thread" } });
    }
    return true;
  });
  // The daemon also drains this durable inbox after restart. A failed wake-up
  // cannot erase the accepted instruction or cause a blind second delivery.
  void deliverInstructions(prisma, input.agentRuntime, config).catch(() => undefined);
  return queued ? { kind: "accepted", deliveryId: input.deliveryId, resourceId: data.issue!.identifier } : { kind: "duplicate" };
}

export type CommentWebhookResult =
  | { kind: "duplicate" }
  | { kind: "ignored"; reason: string }
  | {
      kind: "accepted";
      deliveryId: string;
      resourceId: string | null;
    };

export async function handleCommentWebhook(input: {
  prisma: PrismaClient;
  config: ServerConfig;
  agentRuntime: AgentSessionRuntime;
  deliveryId: string;
  webhook: LinearCommentWebhook;
  resumeRouting?: boolean;
  configuredControl?: boolean;
}): Promise<CommentWebhookResult> {
  const { prisma, config, agentRuntime, deliveryId } = input;
  let webhook = input.webhook;
  if (!webhook.data.issue && !isAgentUser(config, webhook.data.userId ?? webhook.data.user?.id)) {
    const source = await readDeliveryComment(config.linearApiKey, webhook.data.id);
    if (source?.issue) webhook = { ...webhook, data: { ...webhook.data, issue: source.issue, parentId: webhook.data.parentId ?? source.parentId } };
    input = { ...input, webhook };
  }
  const data = webhook.data;
  // Editing an attested report needs its editor's identity, which Linear reports
  // only on the webhook. Leave that edit to the webhook's own retries.
  if (webhook.catchUp?.handledAfter && await readNativeReportOrigin(prisma, config.activeConnectionId, data.id)) {
    return { kind: "ignored", reason: "native_report_edit_without_actor" };
  }
  const nativeReport = await observeNativeReportWebhook(prisma, config, webhook);
  if (nativeReport?.informational) {
    await prisma.$transaction(async tx => {
      await assertNativeReportWebhook(tx, nativeReport);
      await createWebhookReceipt(tx as PrismaClient, { webhookId: config.activeWebhookId, connectionId: config.activeConnectionId, repositoryId: config.activeRepositoryId, provider: "linear", deliveryId, eventType: "comment", trigger: "native-report", resourceId: nativeReport.origin.issueIdentifier, commentId: data.id, status: "ignored", detail: "native_report_publication", change: commentChange(webhook) });
    });
    return { kind: "ignored", reason: "native_report_publication" };
  }
  if (nativeReport) {
    const direct = await sourcePrimary(prisma, config, nativeReport.origin.issueIdentifier);
    if (direct.primary?.id !== nativeReport.origin.sessionId) throw new Error("Native report edit no longer has its original source owner");
    return queueOwnerComment({ ...input, nativeReport, sessionId: direct.primary.id });
  }
  const authorId = data.userId ?? data.user?.id ?? null;
  const selfAuthored = isAgentUser(config, authorId) || Boolean(config.repository.toolingComments?.some((start) => data.body.startsWith(start)));
  const linked = !selfAuthored && data.issue ? await linkedSession(prisma, config, data.issue.identifier) : null;
  // Reading the comment is only worth it if a mention would do something.
  const mayStart = !selfAuthored && Boolean(data.issue) && Object.values(config.repository.workflows)
    .some(({ deliver }) => deliver === "start-issue" || (deliver === "start-thread" && !linked?.exists));
  const comment = mayStart ? await readDeliveryComment(config.linearApiKey, data.id) : null;
  const matched = matchWorkflows({ config, on: "comment.created", fields: {
    "comment.action": webhook.action, "comment.authorId": authorId ?? undefined,
    "comment.mentions": mentionedAgents(config, comment?.bodyData),
    "issue.identifier": data.issue?.identifier, "issue.hasSession": String(linked?.exists ?? false),
  } });
  const commentWorkflows = matched.filter(({ deliver }) => ["queue-session", "start-issue"].includes(deliver) || (deliver === "start-thread" && !linked?.exists));
  // Whoever has the issue or the comment's thread now, the agent that builds it gets the comment.
  const startsIssue = commentWorkflows.some(({ deliver }) => deliver === "start-issue");
  // Registered threads are conversations: replies deliver without a mention,
  // like replying to a person. Linear threads are single-level, so
  // parentId ?? id is the thread root.
  const threadRootCommentId = data.parentId ?? data.id;
  const registration = selfAuthored
    ? null
    : await findThreadSession(prisma, {
        provider: "linear",
        connectionId: config.activeConnectionId,
        threadRootCommentId,
      });
  let ownerRoutingFailure: string | null = null;
  let childRoutingFailure: string | null = null;
  // Direct ownership supersedes a historical parent-child link. Otherwise a
  // child promoted into its own task would retry forever against the parent.
  if (!selfAuthored && data.issue?.identifier && isSubscribedOwner(config, authorId)) {
    const direct = await sourcePrimary(prisma, config, data.issue.identifier);
    if (direct.primary && (!registration || registration.runtimeSessionId === direct.primary.id)) {
      return queueOwnerComment({ ...input, ...(nativeReport ? { nativeReport } : {}), sessionId: direct.primary.id, ...(registration ? { questionId: threadRootCommentId } : {}) });
    }
    ownerRoutingFailure = direct.primary && registration ? "source_thread_owner_mismatch" : direct.reason;
  }
  if (!selfAuthored && !ownerRoutingFailure && data.issue?.identifier) {
    let ownership = await childPrimary(prisma, config, data.issue.identifier);
    let discoveredParentId: string | null = null;
    // A child created by the owner must not wait for the primary to refresh its
    // graph. Discover only for a subscribed owner and never revive stale links
    // or steal an issue that already has its own task.
    if (!ownership.owner && !ownership.reason && isSubscribedOwner(config, authorId)) {
      const direct = await sourcePrimary(prisma, config, data.issue.identifier);
      if (!direct.primary && !direct.reason) {
        const issue = await getSourceIssueParent(config, { id: data.issue.id });
        if (issue?.id === data.issue.id && issue.identifier === data.issue.identifier && issue.parent) {
          const parent = await sourcePrimary(prisma, config, issue.parent.identifier);
          if (parent.primary) {
            ownership = { owner: { primary: parent.primary, parentIdentifier: issue.parent.identifier }, reason: null };
            discoveredParentId = issue.parent.id;
          } else if (parent.reason) ownership = { owner: null, reason: parent.reason };
        }
      }
    }
    if (ownership.owner) {
      if (!isSubscribedOwner(config, authorId)) childRoutingFailure = "unauthorized_child_comment";
      else if (registration && registration.runtimeSessionId !== ownership.owner.primary.id) childRoutingFailure = "child_thread_owner_mismatch";
      else {
        // A remembered link never grants continued ownership after reparenting.
        // Failure to read Linear throws before receipt creation so delivery can
        // retry; a confirmed changed parent is rejected, including mentions.
        const graph = await getIssueWorkGraph(config, { id: ownership.owner.parentIdentifier });
        const child = graph.children.find((candidate) => candidate.identifier === data.issue!.identifier && candidate.id === data.issue!.id);
        if (graph.identifier !== ownership.owner.parentIdentifier || child?.parent?.id !== graph.id || (discoveredParentId && graph.id !== discoveredParentId)) childRoutingFailure = "child_no_longer_owned";
        else {
          return queueOwnerComment({ ...input, sessionId: ownership.owner.primary.id, parentIdentifier: ownership.owner.parentIdentifier,
            discoveredChild: Boolean(discoveredParentId),
            ...(registration ? { questionId: threadRootCommentId } : {}) });
        }
      }
    } else childRoutingFailure = ownership.reason;
  }
  const wanted = !selfAuthored && Boolean(authorId) && !childRoutingFailure && !ownerRoutingFailure && (commentWorkflows.length > 0 || registration !== null || input.configuredControl === true);
  // An agent that comments through Linear's MCP does so as its user, and would be sent its own comment.
  const postedByApp = wanted && (comment ?? await readDeliveryComment(config.linearApiKey, data.id))?.sourceActor?.type === "oauthClient";
  const accepted = wanted && !postedByApp;
  const detail = selfAuthored
    ? "self_authored"
    : postedByApp
      ? "posted_by_app"
      : accepted
        ? null
        : childRoutingFailure ?? ownerRoutingFailure ?? "no_comment_workflow";
  const recorded = await prisma.$transaction(async (tx) => {
  let receipt = await createWebhookReceipt(tx as PrismaClient, {
    webhookId: config.activeWebhookId,
    connectionId: config.activeConnectionId,
    repositoryId: config.activeRepositoryId,
    provider: "linear",
    deliveryId,
    eventType: "comment",
    trigger: registration ? "thread" : "comment",
    resourceId: data.issue?.identifier ?? null,
    commentId: data.id,
    status: accepted ? "accepted" : "ignored",
    detail,
    change: commentChange(webhook),
  });
  if (!receipt && input.resumeRouting) receipt = await tx.webhookReceipt.findFirst({ where: { provider: "linear", connectionId: config.activeConnectionId, deliveryId } });
  if (!receipt) return null;
  const needsFeedback = !selfAuthored && isSubscribedOwner(config, authorId) && (ownerRoutingFailure || childRoutingFailure);
  const source = data.issue && authorId && (accepted || needsFeedback) ? await recordSourceMessage(tx, messageSource(config, webhook)) : null;
  if (!accepted && source) {
      await tx.runtimeSourceMessage.updateMany({ where: { id: source.id, state: "routing", sessionId: null }, data: { state: "unrouted", detail,
        replyBody: "I couldn't deliver this comment because its owning session is unavailable or ambiguous. No new task was started.", projectionPending: true } });
  }
  // Another delivery of the comment was handled first, so nothing will run for this one.
  const alreadyHandled = accepted && source !== null && source.state !== "routing";
  if (alreadyHandled && !input.resumeRouting) {
    await tx.webhookReceipt.update({ where: { id: receipt.id }, data: { status: "ignored", detail: "comment_already_handled" } });
  }
  return { receipt, source, alreadyHandled };
  });
  if (!recorded) return { kind: "duplicate" };
  if (!accepted) return { kind: "ignored", reason: detail! };
  const { receipt, source, alreadyHandled } = recorded;
  if (alreadyHandled) return { kind: "duplicate" };

  if (source) routing.add(source.id);
  void dispatchEvent({
    prisma,
    config,
    commandClient: bunCommandClient,
    agentRuntime,
    receiptId: receipt.id,
    event: {
      type: DispatchEventType.TrackerCommentReceived,
      webhook,
      ...(source ? { sourceMessageId: source.id } : {}),
      ...(startsIssue ? { starts: "issue" as const } : registration
        ? {
            routedSessionId: registration.runtimeSessionId,
            threadRelationship: registration.relationship,
          }
        : linked?.id
          ? { routedSessionId: linked.id }
          : commentWorkflows.some(({ deliver }) => deliver === "start-thread")
            ? { starts: "thread" as const }
            : {}),
    },
  }).finally(() => { if (source) routing.delete(source.id); });
  return {
    kind: "accepted",
    deliveryId,
    resourceId: data.issue?.identifier ?? null,
  };
}
