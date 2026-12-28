import { afterAll, beforeAll, expect, test } from "bun:test";

import { createFakeAgentRuntime } from "../../../test-support/agent-runtime.ts";
import { clerkToken, webApp } from "../../../test-support/clerk.ts";
import { testConfig } from "../../../test-support/config.ts";
import { createTestDatabase, type TestDatabase } from "../../../test-support/db.ts";
import { createApp } from "../app.ts";

const ISSUE = "/api/issues/unknown-repository/ART-1";
let db: TestDatabase;
beforeAll(async () => { db = await createTestDatabase(); });
afterAll(() => db.cleanup());

const app = (config = testConfig({ webApp })) => createApp({ config, prisma: db.prisma, agentRuntime: createFakeAgentRuntime() });
const get = (token: string | undefined, path = ISSUE, config?: ReturnType<typeof testConfig>) =>
  app(config).request(path, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

// The repository doesn't exist, so 404 means that the request got past the check.
test("the owner's sign-in and the API key both reach the issue routes", async () => {
  expect((await get(clerkToken())).status).toBe(404);
  expect((await get("test-api-key")).status).toBe(404);
});

test.each<[string, string | undefined]>([
  ["is missing", undefined],
  ["is empty", ""],
  ["isn't a token", "nonsense"],
  ["expired", clerkToken({ iat: 1_700_000_000, nbf: 1_700_000_000, exp: 1_700_000_060 })],
  ["isn't valid yet", clerkToken({ nbf: Math.floor(Date.now() / 1000) + 600 })],
  ["was made for another site", clerkToken({ azp: "https://evil.example.com" })],
  ["doesn't say which site it was made for", clerkToken({ azp: undefined })],
  ["was signed with another key", clerkToken({}, { forged: true })],
  ["was made for another service", clerkToken({ sid: undefined })],
  ["still needs a second factor", clerkToken({ sts: "pending" })],
])("a sign-in that %s is refused", async (_, token) => {
  expect((await get(token)).status).toBe(401);
});

test("someone else's sign-in is refused, and they're told it's the account", async () => {
  const response = await get(clerkToken({ sub: "user_other" }));
  expect(response.status).toBe(403);
});

test("without the setting, only the API key works", async () => {
  expect((await get(clerkToken(), ISSUE, testConfig())).status).toBe(401);
  expect((await get("test-api-key", ISSUE, testConfig())).status).toBe(404);
  const preflight = await app(testConfig()).request(ISSUE, { method: "OPTIONS", headers: { origin: webApp.origin, "access-control-request-method": "GET" } });
  expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
});

test("the owner's sign-in reaches no other API route", async () => {
  const token = clerkToken(), server = app();
  const others = server.routes.filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/") && !path.startsWith("/api/issues/"));
  expect(others.length).toBeGreaterThan(20);
  const reached = [];
  for (const { method, path } of others) {
    const response = await server.request(path.replace(/:\w+(\{[^}]*\})?/g, "x"), { method, headers: { authorization: `Bearer ${token}` } });
    if (response.status !== 401) reached.push(`${method} ${path}: ${response.status}`);
  }
  expect(reached).toEqual([]);
  // Paths that only look like an issue's.
  for (const path of ["/api/issues", "/api/issuesx/a", "/api/issues/../sessions", "/api/issues/%2e%2e/sessions", "/API/issues/a/ART-1/../../../../api/sessions"]) {
    expect([path, (await get(token, path)).status]).toEqual([path, 401]);
  }
});

test("a browser may only call the issue routes, and only from the web app", async () => {
  const preflight = (path: string, origin: string) => app().request(path, {
    method: "OPTIONS",
    headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
  });
  const allowed = await preflight(ISSUE, webApp.origin);
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(webApp.origin);
  expect(allowed.headers.get("access-control-allow-methods")).toBe("GET,POST");
  expect(allowed.headers.get("access-control-allow-headers")).toBe("Authorization,Content-Type");
  expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();

  for (const [path, origin] of [[ISSUE, "https://evil.example.com"], [ISSUE, `${webApp.origin}.evil.com`], [ISSUE, "null"], ["/api/sessions", webApp.origin]] as const) {
    expect((await preflight(path, origin)).headers.get("access-control-allow-origin")).toBeNull();
  }
  // The page can read why it was refused.
  const refused = await app().request(ISSUE, { headers: { origin: webApp.origin } });
  expect([refused.status, refused.headers.get("access-control-allow-origin")]).toEqual([401, webApp.origin]);
});
