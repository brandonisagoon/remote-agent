import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { createApp } from "../../app.ts";
import { createFakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import type { ServerConfig } from "../../../../lib/config.ts";
import type { PrismaClient } from "../../../../generated/prisma/client.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import * as dispatcher from "../../services/dispatcher/index.ts";

const SECRET = "test-webhook-secret";
const AGENT_USER_ID = "11111111-2222-3333-4444-555555555555";
const originalFetch = globalThis.fetch;

const config: ServerConfig = testConfig({
  webhookSecret: SECRET,
  agentUserId: AGENT_USER_ID,
});

(config.repository.workflows as Record<string, import("../../../../lib/config.ts").WorkflowConfig>).comments = {
  id: "comments", connectionId: null, on: "comment.created", when: null,
  skill: { skillset: "", flags: [] }, deliver: "queue-session", providerId: null, model: null, plan: null,
};

let db: TestDatabase;
let prisma: PrismaClient;
const dispatchEvent = dispatcher.dispatchEvent;
let dispatches: Array<Promise<void>>;
let dispatchSpy: ReturnType<typeof spyOn<typeof dispatcher, "dispatchEvent">>;

beforeEach(async () => {
  db = await createTestDatabase();
  prisma = db.prisma;
  dispatches = [];
  dispatchSpy = spyOn(dispatcher, "dispatchEvent").mockImplementation((...args) => {
    const pending = dispatchEvent(...args);
    dispatches.push(pending);
    // The webhook intentionally returns before dispatch completes. Observe
    // rejection now, then assert its actual result before deleting the DB.
    void pending.catch(() => undefined);
    return pending;
  });
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    if (
      body.query.includes("AgentIssueById") ||
      body.query.includes("SourceIssueWithAgentIssues")
    ) {
      return Response.json({ data: { issue: null } });
    }
    if (body.query.includes("CreateReaction") || body.query.includes("CreateIssueReaction")) {
      return Response.json({
        data: { reactionCreate: { success: true } },
      });
    }
    return Response.json({ data: {} });
  }) as typeof fetch;
});

afterEach(async () => {
  try {
    await Promise.all(dispatches);
    expect(await prisma.webhookReceipt.count({ where: {
      status: "accepted",
      OR: [{ runs: { none: {} } }, { runs: { some: { status: "pending" } } }],
    } })).toBe(0);
  } finally {
    dispatchSpy.mockRestore();
    globalThis.fetch = originalFetch;
    await db.cleanup();
  }
});

function commentPayload(overrides: Record<string, unknown> = {}) {
  return {
    type: "Comment",
    action: "create",
    webhookTimestamp: Date.now(),
    organizationId: "org-1",
    data: {
      id: "comment-1",
      body: `Hey @cubic-agent please check this`,
      issueId: "issue-1",
      parentId: null as string | null,
      userId: "user-brandon",
      user: { id: "user-brandon", name: "Brandon" },
      issue: { id: "issue-1", identifier: "CUBE-2600", title: "Remote agent" },
    },
    ...overrides,
  };
}

function issuePayload({
  identifier = "CUBE-2774",
  state = "Planning",
  team = "CUBE",
  includePreviousState = true,
  updatedFrom,
}: {
  identifier?: string;
  state?: string;
  team?: string;
  includePreviousState?: boolean;
  updatedFrom?: { stateId?: string | null } | null;
} = {}) {
  return {
    type: "Issue",
    action: "update",
    webhookTimestamp: Date.now(),
    data: {
      id: "issue-1",
      identifier,
      state: { name: state, type: "unstarted" },
      team: { key: team },
    },
    ...(includePreviousState
      ? {
          updatedFrom:
            updatedFrom === undefined
              ? { stateId: "previous-state-id" }
              : updatedFrom,
        }
      : {}),
  };
}

function reactionPayload({
  action = "create",
  emoji = "pencil2",
  identifier = "CUBE-2804",
  userId = "user-brandon",
  target = "issue",
}: {
  action?: string;
  emoji?: string;
  identifier?: string;
  userId?: string;
  target?: "issue" | "comment";
} = {}) {
  const targetData =
    target === "issue"
      ? {
          issueId: "issue-1",
          issue: { id: "issue-1", identifier, title: "Describe me" },
        }
      : {
          commentId: "comment-1",
          comment: { id: "comment-1" },
        };
  return {
    type: "Reaction",
    action,
    webhookTimestamp: Date.now(),
    organizationId: "org-1",
    data: {
      id: "reaction-1",
      emoji,
      userId,
      user: { id: userId, name: "Brandon" },
      ...targetData,
    },
  };
}

function post(
  body: unknown,
  {
    secret = SECRET,
    deliveryId = crypto.randomUUID(),
    signature,
    requestConfig = config,
  }: { secret?: string; deliveryId?: string | null; signature?: string; requestConfig?: ServerConfig } = {},
) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "linear-signature":
      signature ?? createHmac("sha256", secret).update(raw).digest("hex"),
  };
  if (deliveryId) headers["linear-delivery"] = deliveryId;

  return createApp({ config: requestConfig, prisma, agentRuntime: createFakeAgentRuntime() }).request("/webhooks/linear-test", {
    method: "POST",
    headers,
    body: raw,
  });
}

describe("user-scoped routing", () => {
  const requestConfig = testConfig({
    webhookSecret: SECRET,
    repository: config.repository,
    webhooks: {
      ...config.webhooks,
      "linear-test": {
        ...config.webhooks["linear-test"]!,
        repositoryRouting: {
          [config.repository.id]: { when: [{ "linear.userId": ["user-brandon"] }] },
        },
      },
    },
  });

  test("accepts the configured comment author", async () => {
    const response = await post(commentPayload(), { requestConfig });
    expect(response.status).toBe(202);
  });

  test.each(["Comment", "Reaction", "Issue"])("rejects another user or an absent actor for %s before dispatch", async (type) => {
    for (const userId of ["someone-else", undefined]) {
      const payload = type === "Issue" ? issuePayload() : type === "Reaction" ? reactionPayload() : commentPayload();
      const data = { ...payload.data, userId, user: userId ? { id: userId } : undefined, assigneeId: "user-brandon", creatorId: "user-brandon" };
      const response = await post({ ...payload, data, actor: userId ? { id: userId } : undefined }, { requestConfig });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ accepted: false, ignored: true });
      expect(await prisma.webhookReceipt.count()).toBe(0);
      expect(await prisma.runtimeSession.count()).toBe(0);
    }
  });

  test("routes issue changes by the actor, not the assignee", async () => {
    const payload = issuePayload({ state: "Unconfigured state" });
    const response = await post({ ...payload, actor: { id: "user-brandon" }, data: { ...payload.data, assigneeId: "someone-else" } }, { requestConfig });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
  });
});

describe("signature verification", () => {
  test("rejects a wrong secret before doing any work", async () => {
    const response = await post(commentPayload(), { secret: "wrong" });

    expect(response.status).toBe(401);
    expect(await prisma.webhookReceipt.count()).toBe(0);
  });

  test("rejects a missing signature", async () => {
    const raw = JSON.stringify(commentPayload());
    const response = await createApp({ config, prisma, agentRuntime: createFakeAgentRuntime() }).request(
      "/webhooks/linear-test",
      {
        method: "POST",
        headers: { "linear-delivery": "d1" },
        body: raw,
      },
    );

    expect(response.status).toBe(401);
  });

  test("rejects a body altered after signing", async () => {
    const original = JSON.stringify(commentPayload());
    const signature = createHmac("sha256", SECRET).update(original).digest("hex");

    const response = await post(`${original} `, { signature });
    expect(response.status).toBe(401);
  });
});

describe("replay window", () => {
  test("rejects a stale timestamp", async () => {
    const response = await post(
      commentPayload({ webhookTimestamp: Date.now() - 120_000 }),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "Stale webhook" });
  });

  test("rejects a future-dated timestamp too", async () => {
    const response = await post(
      commentPayload({ webhookTimestamp: Date.now() + 120_000 }),
    );

    expect(response.status).toBe(401);
  });

  test("accepts one inside the window", async () => {
    const response = await post(
      commentPayload({ webhookTimestamp: Date.now() - 5_000 }),
    );

    expect(response.status).toBe(202);
  });
});

describe("delivery deduplication", () => {
  test("the same Linear-Delivery id is only acted on once", async () => {
    const deliveryId = "delivery-abc";
    const payload = commentPayload();

    const first = await post(payload, { deliveryId });
    const second = await post(payload, { deliveryId });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ duplicate: true });
    expect(await prisma.webhookReceipt.count()).toBe(1);
  });

  test("distinct deliveries are both recorded", async () => {
    await post(commentPayload(), { deliveryId: "d-1" });
    await post(commentPayload(), { deliveryId: "d-2" });

    expect(await prisma.webhookReceipt.count()).toBe(2);
  });

  test("a second delivery of a handled comment isn't left waiting for a run", async () => {
    await post(commentPayload(), { deliveryId: "d-1" });
    await Promise.all(dispatches);
    const second = await post(commentPayload(), { deliveryId: "d-2" });

    expect(await second.json()).toMatchObject({ duplicate: true });
    expect(await prisma.webhookReceipt.findFirst({ where: { deliveryId: "d-2" } })).toMatchObject({
      status: "ignored", detail: "comment_already_handled",
    });
    expect(dispatches).toHaveLength(1);
  });

  test("requires the Linear-Delivery header", async () => {
    const response = await post(commentPayload(), { deliveryId: null });
    expect(response.status).toBe(400);
  });
});

describe("description reaction trigger", () => {
  test.each(["pencil2", "✏️", "✏"])(
    "accepts the configured pencil emoji form %s",
    async (emoji) => {
      const response = await post(reactionPayload({ emoji }));

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        accepted: true,
        workflows: ["describe"],
      });
      expect(await prisma.webhookReceipt.findFirst()).toMatchObject({
        eventType: "reaction",
        trigger: "describe",
        resourceId: "CUBE-2804",
        status: "accepted",
      });
    },
  );

  test("deduplicates a replayed reaction delivery", async () => {
    const payload = reactionPayload();
    const first = await post(payload, { deliveryId: "reaction-delivery" });
    const second = await post(payload, { deliveryId: "reaction-delivery" });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ duplicate: true });
    expect(await prisma.webhookReceipt.count()).toBe(1);
  });

  test.each([
    ["remove action", { action: "remove" }, "not_create"],
    ["comment target", { target: "comment" as const }, "no_matching_workflow"],
    [
      "self-authored memo",
      { userId: AGENT_USER_ID, emoji: "memo" },
      "self_authored",
    ],
    ["different emoji", { emoji: "thumbsup" }, "no_matching_workflow"],
  ])("ignores %s without a receipt", async (_name, overrides, reason) => {
    const response = await post(reactionPayload(overrides));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true, reason });
    expect(await prisma.webhookReceipt.count()).toBe(0);
  });

  test("does not reserve AGENT-prefixed identifiers", async () => {
    const response = await post(
      reactionPayload({ identifier: "AGENT-42" }),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
    });
    expect(await prisma.webhookReceipt.findFirst()).toMatchObject({
      eventType: "reaction",
      trigger: "describe",
      resourceId: "AGENT-42",
      status: "accepted",
    });
  });

  test("logs and safely ignores an unrecognized reaction shape", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const payload = reactionPayload();
    delete (payload.data as { emoji?: string }).emoji;

    const response = await post(payload);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
    expect(await prisma.webhookReceipt.count()).toBe(0);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("linear_reaction_schema_mismatch"),
    );
    warning.mockRestore();
  });
});

describe("issue triggers", () => {
  test("does not treat a product issue state named End as a session trigger", async () => {
    const response = await post(
      issuePayload({ identifier: "CUBE-2801", state: "End" }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
    expect(await prisma.webhookReceipt.count()).toBe(0);
  });

  test("keeps the product reflection trigger unchanged", async () => {
    const response = await post(
      issuePayload({
        identifier: "CUBE-2801",
        team: "CUBE",
        state: "Pull Request",
      }),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      workflows: ["review"],
    });
    const receipt = await prisma.webhookReceipt.findFirst();
    expect(receipt).toMatchObject({ trigger: "review" });
  });
});

describe("event filtering", () => {
  test("ignores non-Comment event types without recording them", async () => {
    const response = await post({
      type: "Issue",
      action: "update",
      webhookTimestamp: Date.now(),
      data: { id: "issue-1" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
    expect(await prisma.webhookReceipt.count()).toBe(0);
  });

  test("ignores comment removal", async () => {
    const response = await post(commentPayload({ action: "remove" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
  });

  test("ignores ordinary comments when no comment workflow or owner is configured", async () => {
    const payload = commentPayload();
    payload.data.body = "just a normal comment";
    const requestConfig = structuredClone(config);
    delete (requestConfig.repository.workflows as Record<string, unknown>).comments;
    const response = await post(payload, { requestConfig });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });

    const row = await prisma.webhookReceipt.findFirst();
    expect(row?.status).toBe("ignored");
    expect(row?.detail).toBe("no_comment_workflow");
  });

  test("ignores a mention the agent wrote itself, preventing a loop", async () => {
    const payload = commentPayload();
    payload.data.userId = AGENT_USER_ID;
    payload.data.user = { id: AGENT_USER_ID, name: "Cubic Agent" };
    payload.data.body = `@cubic-agent ${AGENT_USER_ID} replying to myself`;

    const response = await post(payload);

    expect(response.status).toBe(200);
    const row = await prisma.webhookReceipt.findFirst();
    expect(row?.status).toBe("ignored");
    expect(row?.detail).toBe("self_authored");
  });

  test("accepts an ordinary comment and stores it pending routing", async () => {
    const response = await post(commentPayload());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      resourceId: "CUBE-2600",
    });

    const row = await prisma.webhookReceipt.findFirst();
    expect(row?.status).toBe("accepted");
    expect(row?.resourceId).toBe("CUBE-2600");
    expect(row?.eventType).toBe("comment");
    expect(row?.trigger).toBe("comment");
  });

  test("accepts an ordinary threaded comment with its parent id", async () => {
    const payload = commentPayload();
    payload.data.parentId = "root-1";

    const response = await post(payload);

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      resourceId: "CUBE-2600",
    });
  });

  test("a comment on an unregistered issue is still recorded", async () => {
    // Nullable FK on purpose — otherwise the row could not be written and the
    // retry would be delivered again forever.
    const response = await post(commentPayload());
    expect(response.status).toBe(202);

    const row = await prisma.webhookReceipt.findFirst();
    expect(row?.resourceId).toBe("CUBE-2600");
    expect(await prisma.webhookReceipt.count()).toBe(1);
  });
});

describe("issue state changes", () => {
  test("accepts Planning transitions for orchestration", async () => {
    const response = await post(issuePayload(), {
      deliveryId: "planning-transition",
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      workflows: ["plan"],
    });
    const receipt = await prisma.webhookReceipt.findFirstOrThrow();
    expect(receipt.eventType).toBe("issue");
    expect(receipt.trigger).toBe("plan");
  });

  test("ignores issue updates without a state transition", async () => {
    const response = await post(
      issuePayload({ includePreviousState: false }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true });
    expect(await prisma.webhookReceipt.count()).toBe(0);
  });

  test("does not reserve the AGENT team for runtime state", async () => {
    const response = await post(issuePayload({ team: "AGENT" }));

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      workflows: ["plan"],
    });
    expect(await prisma.webhookReceipt.count()).toBe(1);
  });

  test("keeps Pull Request reflection behavior", async () => {
    const response = await post(issuePayload({ state: "Pull Request" }), {
      deliveryId: "reflection-transition",
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      workflows: ["review"],
    });
    const receipt = await prisma.webhookReceipt.findFirstOrThrow();
    expect(receipt.trigger).toBe("review");
  });

  test("deduplicates repeated Planning deliveries", async () => {
    const payload = issuePayload();
    const first = await post(payload, { deliveryId: "planning-duplicate" });
    const second = await post(payload, { deliveryId: "planning-duplicate" });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ duplicate: true });
    expect(await prisma.webhookReceipt.count()).toBe(1);
  });
});

describe("malformed input", () => {
  test("rejects invalid JSON with 400, not 500", async () => {
    const response = await post("{not json");
    expect(response.status).toBe(400);
  });

  test("rejects an unrecognized envelope", async () => {
    const response = await post({ hello: "world" });
    expect(response.status).toBe(400);
  });
});
