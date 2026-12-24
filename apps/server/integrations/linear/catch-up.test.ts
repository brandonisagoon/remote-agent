import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { createFakeAgentRuntime } from "../../../../test-support/agent-runtime.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import type { ServerConfig, WorkflowConfig } from "../../../../lib/config.ts";
import { createApp } from "../../app.ts";
import * as dispatcher from "../../services/dispatcher/index.ts";
import * as nativeOrigin from "../../services/sessions/native-report-origin.ts";
import { dispatchPlacements, routingRequest } from "../../services/tasks/routing.ts";
import { catchUpLinear, startLinearCatchUp } from "./catch-up.ts";

const OWNER = "owner";
const MINUTE = 60_000;
const START = Date.parse("2026-12-01T12:00:00.000Z");
const WEBHOOK = "linear-test";
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
const TEAM = { id: "team", key: "RA" };

const config = testConfig();
(config.repository.workflows as Record<string, WorkflowConfig>).comments = {
  id: "comments", connectionId: null, on: "comment.created", when: null,
  skill: { skillset: "", flags: [] }, deliver: "queue-session", providerId: null, model: null, plan: null,
};
config.webhooks[WEBHOOK]!.repositoryRouting[config.repository.id] = { when: [{ "linear.userId": [OWNER, config.agentUserId] }] };

type Row = Record<string, any> & { id: string; updatedAt: string };
let db: TestDatabase;
let linear: { issues: Row[]; comments: Row[]; pageSize: number; queries: Array<{ name: string; since: string; after: string | null }>; respond: ((name: string) => Response | void) | null };
let dispatch: ReturnType<typeof spyOn<typeof dispatcher, "dispatchEvent">>;
let errors: ReturnType<typeof spyOn<typeof console, "error">>;
let failures: Map<string, number>;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  db = await createTestDatabase();
  failures = new Map();
  linear = { issues: [], comments: [], pageSize: 50, queries: [], respond: null };
  dispatch = spyOn(dispatcher, "dispatchEvent").mockResolvedValue();
  errors = spyOn(console, "error").mockImplementation(() => {});
  // A fake Linear: filters, orders and pages like the real connections.
  globalThis.fetch = (async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const name = /query (\w+)/.exec(query)?.[1] ?? "unknown";
    if (name !== "ChangedIssues" && name !== "ChangedComments") return Response.json({ data: { comment: null, issue: null } });
    linear.queries.push({ name, ...variables });
    const forced = linear.respond?.(name);
    if (forced) return forced;
    const rows = (name === "ChangedIssues" ? linear.issues : linear.comments)
      .filter((row) => row.updatedAt >= variables.since)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const from = variables.after ? rows.findIndex((row) => row.id === variables.after) + 1 : 0;
    const nodes = rows.slice(from, from + linear.pageSize);
    return Response.json({ data: { organization: { id: "org" }, page: { nodes, pageInfo: {
      hasNextPage: from + linear.pageSize < rows.length, endCursor: nodes.at(-1)?.id ?? null,
    } } } });
  }) as typeof fetch;
});

afterEach(async () => {
  dispatch.mockRestore();
  errors.mockRestore();
  globalThis.fetch = originalFetch;
  await db.cleanup();
});

function issueRef(id: string) {
  return { id, identifier: `RA-${id}`, title: "Title", team: TEAM, project: null };
}
function entry(minutes: number, fromStateId: string | null, toStateId: string | null, actorId: string | null = OWNER) {
  return { createdAt: at(minutes), updatedAt: at(minutes), actorId, fromStateId, toStateId };
}
/** History newest first, like Linear's. */
function issue(id: string, updated: number, history: ReturnType<typeof entry>[], state = { id: "planning", name: "Planning", type: "unstarted" }): Row {
  return { ...issueRef(id), updatedAt: at(updated), assignee: null, state, history: { nodes: history, pageInfo: { hasNextPage: false } } };
}
function comment(id: string, created: number, overrides: Record<string, unknown> = {}): Row {
  return { id, body: `Body ${id}`, createdAt: at(created), updatedAt: at(created), editedAt: null, parentId: null,
    user: { id: OWNER, name: "Owner" }, issue: issueRef("1"), documentContent: null, ...overrides };
}
function run(minutes: number, runConfig: ServerConfig = config) {
  return catchUpLinear({ prisma: db.prisma, config: runConfig, agentRuntime: createFakeAgentRuntime(), webhookId: WEBHOOK, failures, now: new Date(START + minutes * MINUTE) });
}
function deliver(payload: Record<string, unknown>, deliveryId: string = crypto.randomUUID(), sentAt = Date.now()) {
  const raw = JSON.stringify({ webhookTimestamp: sentAt, organizationId: "org", ...payload });
  return createApp({ config, prisma: db.prisma, agentRuntime: createFakeAgentRuntime() }).request(`/webhooks/${WEBHOOK}`, {
    method: "POST", body: raw,
    headers: { "content-type": "application/json", "linear-delivery": deliveryId, "linear-signature": createHmac("sha256", "test-webhook-secret").update(raw).digest("hex") },
  });
}
function issueDelivery(row: Row, updated: number, from = "todo") {
  return { type: "Issue", action: "update", actor: { id: OWNER }, updatedFrom: { stateId: from },
    data: { id: row.id, identifier: row.identifier, updatedAt: at(updated), state: row.state, team: TEAM } };
}
function commentDelivery(row: Row, overrides: Record<string, unknown> = {}) {
  return { type: "Comment", action: "create", data: { id: row.id, body: row.body, createdAt: row.createdAt, updatedAt: row.updatedAt,
    userId: OWNER, user: row.user, issue: { id: "1", identifier: "RA-1" }, ...overrides } };
}
const position = async () => (await db.prisma.linearSyncCursor.findUniqueOrThrow({ where: { webhookId: WEBHOOK } })).position.toISOString();
const dispatched = () => dispatch.mock.calls.map(([{ event }]) => event.webhook.data.id);

test("a first run starts from now and never replays history", async () => {
  linear.comments = [comment("old", -2)];
  linear.issues = [issue("1", -2, [entry(-2, "todo", "planning")])];
  await run(0);
  expect(linear.queries).toEqual([]);
  expect(await position()).toBe(at(0));

  // The next run's overlap must not reach behind the start either, nor may a
  // later unrelated edit bring an old status change or comment back.
  linear.issues[0]!.updatedAt = at(3);
  linear.issues[0]!.history.nodes[0]!.updatedAt = at(3);
  linear.comments[0]!.updatedAt = at(3);
  await run(10);
  expect(linear.queries.map((query) => query.since)).toEqual([at(0), at(0)]);
  expect(dispatched()).toEqual([]);
  expect(await position()).toBe(at(10));
});

test("a comment and a status change made while stopped are each handled once, in order", async () => {
  await run(0);
  linear.comments = [comment("c", 20)];
  linear.issues = [issue("1", 21, [entry(15, "todo", "planning")])];
  await run(22);
  expect(dispatched()).toEqual(["1", "c"]);
  expect(dispatch.mock.calls[0]![0].event).toMatchObject({ workflowId: "plan", webhook: {
    actor: { id: OWNER }, updatedFrom: { stateId: "todo" }, data: { updatedAt: at(15), state: { id: "planning" } },
  } });
  // Both are inside the next run's overlap.
  await run(24);
  expect(linear.queries.at(-1)!.since).toBe(at(17));
  expect(dispatched()).toEqual(["1", "c"]);
  expect(await db.prisma.webhookReceipt.count()).toBe(2);
});

test.each([["original", START], ["renewed", null]])("a webhook retry with its %s timestamp after catch-up is not handled again", async (_name, sentAt) => {
  await run(0);
  linear.comments = [comment("c", 5)];
  // An unrelated edit moved the issue's updatedAt past the status change's.
  linear.issues = [issue("1", 8, [entry(5, "todo", "planning")])];
  await run(10);
  expect(dispatched()).toHaveLength(2);
  const responses = [
    await deliver(commentDelivery(linear.comments[0]!), "retry-c", sentAt ?? undefined),
    await deliver(issueDelivery(linear.issues[0]!, 5), "retry-i", sentAt ?? undefined),
  ];
  expect(responses.map((response) => response.status)).toEqual(sentAt === null ? [200, 200] : [401, 401]);
  if (sentAt === null) for (const response of responses) expect(await response.json()).toMatchObject({ duplicate: true });
  expect(dispatched()).toHaveLength(2);
});

test("changes a webhook already delivered are skipped, even after unrelated edits", async () => {
  await run(0);
  linear.comments = [comment("c", 5)];
  linear.issues = [issue("1", 5, [entry(5, "todo", "planning")])];
  expect((await deliver(commentDelivery(linear.comments[0]!))).status).toBe(202);
  expect((await deliver(issueDelivery(linear.issues[0]!, 5))).status).toBe(202);
  linear.comments[0]!.updatedAt = at(7);
  linear.issues[0]!.updatedAt = at(8);
  await run(10);
  expect(dispatched()).toHaveLength(2);
});

test("a webhook racing catch-up for the same changes is handled once", async () => {
  await run(0);
  linear.comments = [comment("c", 5)];
  linear.issues = [issue("1", 5, [entry(5, "todo", "planning")])];
  await Promise.all([
    run(10),
    deliver(commentDelivery(linear.comments[0]!)), deliver(issueDelivery(linear.issues[0]!, 5)),
    deliver(commentDelivery(linear.comments[0]!)), deliver(issueDelivery(linear.issues[0]!, 5)),
  ]);
  expect(dispatched().sort()).toEqual(["1", "c"]);
});

test("a webhook landing between catch-up's read and its handling is handled once", async () => {
  await run(0);
  linear.issues = [issue("1", 5, [entry(5, "todo", "planning")])];
  let delivered = 0;
  const fake = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    const response = await fake(url, init);
    // Comments are read after issues, so catch-up already holds the issue.
    if (String(init?.body).includes("ChangedComments")) delivered = (await deliver(issueDelivery(linear.issues[0]!, 5))).status;
    return response;
  }) as typeof fetch;
  await run(10);
  expect(delivered).toBe(202);
  expect(dispatched()).toEqual(["1"]);
});

test("re-entering a status is a new change; the earlier visit's webhook does not hide it", async () => {
  await run(0);
  const row = issue("1", 1, [entry(1, "todo", "planning")]);
  await deliver(issueDelivery(row, 1));
  linear.issues = [issue("1", 6, [entry(6, "todo", "planning"), entry(4, "planning", "todo"), entry(1, "todo", "planning")])];
  await run(10);
  await run(12);
  expect(dispatched()).toEqual(["1", "1"]);
});

test("only the final status is handled when it changed twice", async () => {
  await run(0);
  linear.issues = [issue("1", 6, [entry(6, "planning", "pr"), entry(4, "todo", "planning")], { id: "pr", name: "Pull Request", type: "started" })];
  await run(10);
  expect(dispatch.mock.calls.map(([{ event }]) => "workflowId" in event && event.workflowId)).toEqual(["review"]);
});

test("an edit made while stopped is handled once and its older webhook cannot follow it", async () => {
  await run(0);
  const original = comment("c", 1);
  await deliver(commentDelivery(original));
  linear.comments = [{ ...original, body: "Edited", editedAt: at(6), updatedAt: at(6) }];
  await run(10);
  await run(12);
  expect(dispatch.mock.calls.map(([{ event }]) => [event.webhook.action, "body" in event.webhook.data && event.webhook.data.body]))
    .toEqual([["create", "Body c"], ["update", "Edited"]]);
  await deliver(commentDelivery(original));
  await deliver(commentDelivery(linear.comments[0]!, { action: "update" }));
  expect(dispatch).toHaveBeenCalledTimes(2);
});

test("every page is read before the position moves", async () => {
  await run(0);
  linear.pageSize = 2;
  linear.comments = [1, 2, 3, 4, 5].map((n) => comment(`c${n}`, n));
  linear.issues = [1, 2, 3].map((n) => issue(String(n), n, [entry(n, "todo", "planning")]));
  await run(10);
  expect(linear.queries.filter((query) => query.name === "ChangedComments").map((query) => query.after)).toEqual([null, "c4", "c2"]);
  expect(dispatched().sort()).toEqual(["1", "2", "3", "c1", "c2", "c3", "c4", "c5"]);
});

test("a failed page or a rate limit handles nothing twice and keeps the position", async () => {
  await run(0);
  linear.comments = [comment("c", 5)];
  linear.issues = [issue("1", 5, [entry(5, "todo", "planning")])];
  linear.respond = (name) => name === "ChangedComments" ? new Response("RATELIMITED", { status: 429 }) : undefined;
  await expect(run(10)).rejects.toThrow("429");
  expect(await position()).toBe(at(0));
  expect(dispatched()).toEqual([]);
  linear.respond = null;
  await run(20);
  expect(dispatched().sort()).toEqual(["1", "c"]);
  expect(await position()).toBe(at(20));
});

test("a crash halfway is finished by the next run without repeating the first half", async () => {
  await run(0);
  linear.comments = [comment("c1", 1), comment("c2", 2), comment("c3", 3)];
  // Dying before the position is saved leaves exactly this state behind.
  const stop = new AbortController();
  dispatch.mockImplementationOnce(async () => { stop.abort(); });
  await expect(catchUpLinear({ prisma: db.prisma, config, agentRuntime: createFakeAgentRuntime(), webhookId: WEBHOOK, failures, signal: stop.signal, now: new Date(START + 10 * MINUTE) })).rejects.toThrow();
  expect(dispatched()).toEqual(["c1"]);
  expect(await position()).toBe(at(0));
  await run(40);
  expect(dispatched()).toEqual(["c1", "c2", "c3"]);
  expect(await position()).toBe(at(40));
});

test("one failing change does not block the others, and is given up after Linear's own retry span", async () => {
  await run(0);
  linear.comments = [comment("bad", 1), comment("good", 2)];
  const origin = spyOn(nativeOrigin, "readNativeReportOrigin").mockImplementation(async (_store, _connection, id) => {
    if (id === "bad") throw new Error("broken");
    return null;
  });
  try {
    await run(10);
    expect(dispatched()).toEqual(["good"]);
    expect(await position()).toBe(at(0));
    await run(20);
    expect(await position()).toBe(at(0));
    await run(10 + 7 * 60 + 1);
    expect(await position()).toBe(at(10 + 7 * 60 + 1));
    expect(dispatched()).toEqual(["good"]);
  } finally { origin.mockRestore(); }
});

test("our own comments and status changes, and other people's, start nothing", async () => {
  await run(0);
  const agent = config.agentUserId;
  linear.comments = [comment("own", 1, { user: { id: agent, name: "Agent" } }), comment("other", 2, { user: { id: "stranger", name: "S" } }), comment("bot", 2, { user: null })];
  linear.issues = [issue("1", 1, [entry(1, "todo", "planning", agent)]), issue("2", 2, [entry(2, "todo", "planning", "stranger")]), issue("3", 2, [entry(2, "todo", "planning", null)])];
  await run(10);
  await run(12);
  expect(dispatched()).toEqual([]);
  expect(await db.prisma.webhookReceipt.findMany()).toMatchObject([{ commentId: "own", status: "ignored", detail: "self_authored" }]);
});

test("ignores changes that are not status changes, edits or issue comments", async () => {
  await run(0);
  linear.comments = [comment("reacted", -5, { updatedAt: at(3) }), comment("project-update", 3, { issue: null })];
  linear.issues = [issue("1", 3, [entry(3, null, null)]), issue("2", 3, [])];
  await run(10);
  expect(dispatched()).toEqual([]);
  expect(await position()).toBe(at(10));
});

test("an ingress host queues each change once for its owning host, which skips what a webhook delivered", async () => {
  const ingress: ServerConfig = { ...config, routing: { ingress: true, receiverOnly: false, connectionHosts: {}, peers: {} } as ServerConfig["routing"] };
  await run(0, ingress);
  linear.comments = [comment("c", 5)];
  linear.issues = [issue("1", 5, [entry(5, "todo", "planning")])];
  await deliver(commentDelivery(linear.comments[0]!));
  await run(10, ingress);
  await run(12, ingress);
  expect(await db.prisma.taskDelivery.count()).toBe(2);
  const local = createApp({ config: ingress, prisma: db.prisma, agentRuntime: createFakeAgentRuntime(), trustLocal: true });
  const request = routingRequest(ingress, (incoming) => local.fetch(incoming));
  await dispatchPlacements(db.prisma, request);
  await dispatchPlacements(db.prisma, request);
  expect(await db.prisma.taskDelivery.count({ where: { state: "acknowledged" } })).toBe(2);
  expect(dispatched().sort()).toEqual(["1", "c"]);
});

test("runs on start once healthy, and never on a receiver-only host", async () => {
  const start = (runConfig: ServerConfig, healthy: boolean) =>
    startLinearCatchUp({ prisma: db.prisma, config: runConfig, agentRuntime: createFakeAgentRuntime(), healthy: async () => healthy });
  await start(config, false)();
  await start({ ...config, routing: { receiverOnly: true } as ServerConfig["routing"] }, true)();
  expect(await db.prisma.linearSyncCursor.count()).toBe(0);
  await start(config, true)();
  expect(await db.prisma.linearSyncCursor.count()).toBe(1);
});
