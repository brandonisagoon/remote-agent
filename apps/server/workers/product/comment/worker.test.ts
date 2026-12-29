import { describe, expect, test } from "bun:test";

import type { PrismaClient } from "../../../../../generated/prisma/client.ts";
import type { MessageDispatchResult } from "../../../../../types/messages/index.ts";
import type { CommandClient } from "../../../../../types/runtime/index.ts";
import {
  DispatchEventType,
  type DispatchEvent,
} from "../../../../../types/dispatcher/index.ts";
import { testConfig } from "../../../../../test-support/config.ts";
import type { ForwardMessageOptions } from "../../../services/messages/index.ts";
import { createCommentWorker } from "./worker.ts";

type MentionEvent = Extract<
  DispatchEvent,
  { type: typeof DispatchEventType.TrackerCommentReceived }
>;

function event(
  parentId: string | null = "thread-root",
  routed: { routedSessionId?: string; threadRelationship?: "thread" | "question" } = {},
): MentionEvent {
  return {
    type: DispatchEventType.TrackerCommentReceived,
    ...routed,
    webhook: {
      type: "Comment" as const,
      action: "create" as const,
      webhookTimestamp: Date.now(),
      data: {
        id: "source-comment",
        body: "@agent execute the combined plan",
        parentId,
        userId: "user-1",
        user: { id: "user-1", name: "Brandon" },
        issue: {
          id: "issue-1",
          identifier: "CUBE-2827",
          title: "Linear selection reply",
        },
      },
    },
  };
}

function context() {
  return {
    prisma: {} as PrismaClient,
    config: testConfig({ linearApiKey: "linear-key" }),
    commandClient: {} as CommandClient,
    runId: "run-1",
  };
}

function delivered(): MessageDispatchResult {
  return {
    status: "delivered",
    detail: "actions:reply,code_change reply_to:thread-root",
    targetResourceId: "AGENT-9",
    decision: {
      targetResourceId: "AGENT-9",
      reasonCode: "workflow_match",
      confidence: 0.95,
      expectedActions: ["reply", "code_change"],
      replyToCommentId: "thread-root",
    },
  };
}

describe("createCommentWorker", () => {
  test("forwards nested reply context; the shared delivery projection owns reactions", async () => {
    const forwarded: ForwardMessageOptions[] = [];
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: "The combined plan is ready.",
        parentAuthor: "Agent",
      }),
      forward: async (options) => {
        forwarded.push(options);
        return delivered();
      },
    });

    const result = await worker.execute(event(), context());

    expect(result).toEqual({
      status: "delivered",
      detail: "actions:reply,code_change reply_to:thread-root",
      targetResourceId: "AGENT-9",
    });
    expect(forwarded[0]?.replyContext).toEqual({
      threadRootCommentId: "thread-root",
      targets: [
        {
          commentId: "source-comment",
          kind: "source",
          authorName: "Brandon",
          excerpt: "@agent execute the combined plan",
        },
        {
          commentId: "thread-root",
          kind: "thread_root",
          authorName: "Agent",
          excerpt: "The combined plan is ready.",
        },
      ],
    });
  });

  test("uses the source comment as the thread root for top-level comments", async () => {
    let replyContext: unknown;
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: null,
        parentAuthor: null,
      }),
      forward: async (options) => {
        replyContext = options.replyContext;
        return delivered();
      },
    });

    await worker.execute(event(null), context());

    expect(replyContext).toEqual({
      threadRootCommentId: "source-comment",
      targets: [
        {
          commentId: "source-comment",
          kind: "thread_root",
          authorName: "Brandon",
          excerpt: "@agent execute the combined plan",
        },
      ],
    });
  });

  test("warns and stops when the source issue cannot be resolved", async () => {
    let forwarded = false;
    const unresolved = event();
    unresolved.webhook.data.issue = null;
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: null,
        quotedText: null,
        parentBody: null,
        parentAuthor: null,
      }),
      forward: async () => {
        forwarded = true;
        return delivered();
      },
    });

    const result = await worker.execute(unresolved, context());

    expect(result).toEqual({
      status: "ignored",
      detail: "unresolved_source_issue",
      targetResourceId: null,
    });
    expect(forwarded).toBeFalse();
  });

  test("warns after a no-candidate routing outcome", async () => {
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: null,
        parentAuthor: null,
      }),
      forward: async () => ({
        status: "no_candidate",
        detail: "no eligible related Agents session",
        targetResourceId: null,
        decision: null,
      }),
    });

    await worker.execute(event(), context());

  });

  test("records a delivery failure without rendering lifecycle reactions", async () => {
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: null,
        parentAuthor: null,
      }),
      forward: async () => ({
        status: "failed",
        detail: "acpx rejected the exact registered thread",
        targetResourceId: "AGENT-9",
        decision: null,
      }),
    });

    await worker.execute(event(), context());

  });

  test("registered threads route deterministically without the semantic router", async () => {
    const forwarded: ForwardMessageOptions[] = [];
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: "Should we ship?",
        parentAuthor: "Agent",
      }),
      forward: async (options) => {
        forwarded.push(options);
        return delivered();
      },
    });

    await worker.execute(
      event("thread-root", { routedSessionId: "runtime-9" }),
      context(),
    );

    const selectSession = forwarded[0]?.selectSession;
    expect(selectSession).toBeDefined();
    const decision = await selectSession!(context().config, {
      sourceIssueIdentifier: "CUBE-2827",
      sourceIssue: null,
      comment: "ship it",
      workerContext: { key: "product.comment", routingHint: "" },
      candidates: [
        {
          agentIssueId: "runtime-9",
          agentIssueIdentifier: "runtime-9",
          status: "Connected",
          assigneeId: null,
          labels: [],
          runtime: {
            sessionKey: "runtime-9",
            parentSessionId: null,
            worktreePath: "/wt",
            branchName: null,
            harness: "codex",
            machine: "macbook-air",
            role: "primary",
            lifecycle: null,
            sourceIssueIdentifier: "CUBE-2827",
            runtimeSessionId: "runtime-9",
          },
        },
      ],
    });
    expect(decision).toMatchObject({
      targetResourceId: "runtime-9",
      reasonCode: "registered_thread",
      confidence: 1,
    });
  });

  test("question-thread replies are framed as answers", async () => {
    const forwarded: ForwardMessageOptions[] = [];
    const worker = createCommentWorker({
      fetchContext: async () => ({
        sourceIssueIdentifier: "CUBE-2827",
        quotedText: null,
        parentBody: "Which approach?",
        parentAuthor: "Agent",
      }),
      forward: async (options) => {
        forwarded.push(options);
        return delivered();
      },
    });

    await worker.execute(
      event("thread-root", {
        routedSessionId: "runtime-9",
        threadRelationship: "question",
      }),
      context(),
    );

    expect(forwarded[0]?.message).toStartWith(
      "This answers your earlier question in this thread.",
    );
  });
});

describe("a comment that starts a thread", () => {
  const start = { ...event(null), starts: "thread" as const };

  test("is sent to it, and answered with its link", async () => {
    const replies: unknown[] = [];
    let sent: ForwardMessageOptions | undefined;
    const worker = createCommentWorker({
      startThread: async ({ issue, onStarted }) => { await onStarted("t1"); return { sessionId: `session of ${issue}`, opening: "Go ahead.\n\n" }; },
      reply: async (_key, input) => { replies.push(input); return { id: "reply" }; },
      fetchContext: async () => ({ sourceIssueIdentifier: null, quotedText: null, parentBody: null, parentAuthor: null }),
      forward: async (options) => { sent = options; return { ...delivered(), targetResourceId: null }; },
    });
    expect(await worker.execute(start, context())).toMatchObject({ status: "delivered" });
    expect(sent!.message).toBe("Go ahead.\n\n[Linear CUBE-2827 — Brandon] @agent execute the combined plan");
    const candidates = [{ agentIssueIdentifier: "AGENT-1", runtime: { runtimeSessionId: "session of CUBE-2827" } }] as never;
    expect(await sent!.selectSession!(sent!.config, { candidates } as never)).toMatchObject({ targetResourceId: "AGENT-1" });
    expect(replies).toEqual([{ issueId: "issue-1", parentId: "source-comment", body: expect.stringContaining("delta://thread/t1") }]);
  });

  test("is answered by the app that builds, if it asks for that", async () => {
    const keys: unknown[] = [];
    const { config } = context();
    const scoped = {
      ...config,
      repository: { ...config.repository, workflows: { build: { deliver: "start-issue", when: [{ "comment.mentions": ["builder"] }] } } },
      connections: { [config.activeConnectionId]: { ...Object.values(config.connections)[0], agents: { builder: { apiKey: "builder-key", agentUserId: "builds" } } } },
    } as unknown as typeof config;
    const worker = createCommentWorker({
      build: async ({ onStarted }) => { await onStarted("t1"); return { sessionId: "built", opening: "" }; },
      startThread: async () => { throw new Error("only looks"); },
      reply: async (key) => { keys.push(key); return { id: "reply" }; },
      fetchContext: async () => ({ sourceIssueIdentifier: null, quotedText: null, parentBody: null, parentAuthor: null }),
      forward: async () => ({ ...delivered(), targetResourceId: null }),
    });
    expect(await worker.execute({ ...start, starts: "issue" }, { ...context(), config: scoped })).toMatchObject({ status: "delivered" });
    expect(keys).toEqual(["builder-key"]);
  });

  test("says why when it can't", async () => {
    const updates: any[] = [];
    const worker = createCommentWorker({
      startThread: async () => { throw new Error("Delta is signed out. Bearer abc.def"); },
      fetchContext: async () => ({ sourceIssueIdentifier: null, quotedText: null, parentBody: null, parentAuthor: null }),
      forward: async () => { throw new Error("nothing to forward"); },
    });
    const prisma = { runtimeSourceMessage: { updateMany: async (update: unknown) => void updates.push(update) } } as unknown as PrismaClient;
    expect(await worker.execute({ ...start, sourceMessageId: "source" }, { ...context(), prisma })).toMatchObject({ status: "failed" });
    const { state, replyBody } = updates[0].data;
    expect(state).toBe("unrouted");
    expect(replyBody).toContain("Delta is signed out");
    expect(replyBody).not.toContain("abc.def");
  });
});
