import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "remote-agent-mcp.ts");

/** Drives the stdio MCP server against a stub control socket. */
async function withServer(
  handler: (request: Request) => Response | Promise<Response>,
  run: (rpc: (message: object) => Promise<Record<string, unknown>>) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "remote-agent-mcp-"));
  const socketPath = path.join(directory, "control.sock");
  const server = Bun.serve({ unix: socketPath, fetch: handler });
  const child = Bun.spawn(["bun", SCRIPT], {
    env: { ...process.env, REMOTE_AGENT_SESSION_ID: "session-7", REMOTE_AGENT_SOCKET: socketPath },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let nextId = 1;
  const rpc = async (message: object) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`);
    await child.stdin.flush();
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.id === id) return parsed;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("mcp server exited");
      buffer += decoder.decode(value);
    }
  };
  try {
    await run(rpc);
  } finally {
    child.kill();
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("remote-agent MCP server", () => {
  test("advertises tools and relays delegate_session over the socket", async () => {
    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    await withServer(
      async (request) => {
        seen.push({ method: request.method, url: new URL(request.url).pathname, body: await request.json() });
        return Response.json({ sessionId: "runtime-9", name: "x › research", status: "active" }, { status: 201 });
      },
      async (rpc) => {
        const init = await rpc({ method: "initialize", params: {} });
        expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("remote-agent");
        const list = await rpc({ method: "tools/list" });
        const names = (list.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
        expect(names).toEqual(["read_reply_context", "reply_to_source", "read_work_graph", "record_work_map", "publish_child_issue_update", "read_source_issue", "download_source_attachment", "ask_question", "inspect_task", "resolve_tooling_capability", "request_update", "report_task", "register_resource", "publish_plan", "publish_issue_update", "delegate_session", "inspect_delegates", "instruct_delegate", "register_thread"]);
        const call = await rpc({
          method: "tools/call",
          params: { name: "delegate_session", arguments: { prompt: "Research auth", name: "research" } },
        });
        const content = (call.result as { content: Array<{ text: string }>; isError?: boolean });
        expect(content.isError).toBeUndefined();
        expect(JSON.parse(content.content[0]!.text)).toMatchObject({ sessionId: "runtime-9" });
        expect(seen).toEqual([
          { method: "POST", url: "/api/sessions/session-7/delegate", body: { prompt: "Research auth", name: "research", requestKey: expect.any(String) } },
        ]);
      },
    );
  });

  test("waits for a server that's down, and repeats a request whose reply was lost with the same key", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "remote-agent-mcp-"));
    const socketPath = path.join(directory, "control.sock");
    const child = Bun.spawn(["bun", SCRIPT], {
      env: { ...process.env, REMOTE_AGENT_SESSION_ID: "session-7", REMOTE_AGENT_SOCKET: socketPath },
      stdin: "pipe", stdout: "pipe", stderr: "inherit",
    });
    const keys: unknown[] = [];
    let server: ReturnType<typeof Bun.serve> | undefined;
    const serve = (answers: boolean) => {
      rmSync(socketPath, { force: true });
      server = Bun.serve({ unix: socketPath, async fetch(request) {
        keys.push((await request.json() as { requestKey: string }).requestKey);
        if (answers) return Response.json({ sessionId: "child" }, { status: 201 });
        void server!.stop(true);
        return new Promise<Response>(() => {});
      } });
    };
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate_session", arguments: { prompt: "work" } } })}\n`);
      await child.stdin.flush();
      await Bun.sleep(300);
      serve(false);
      while (!keys.length) await Bun.sleep(10);
      serve(true);
      const { value } = await child.stdout.getReader().read();
      expect(JSON.parse(new TextDecoder().decode(value)).result).toEqual({ content: [{ type: "text", text: '{"sessionId":"child"}' }] });
      expect(keys).toHaveLength(2);
      expect(keys[0]).toEqual(expect.any(String));
      expect(keys[1]).toBe(keys[0]);
    } finally {
      child.kill();
      await server?.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("delegate supervision keeps the caller fixed and escapes target IDs", async () => {
    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    await withServer(async (request) => {
      const url = new URL(request.url);
      seen.push({ method: request.method, url: url.pathname + url.search, body: request.method === "GET" ? null : await request.json() });
      return Response.json({ accepted: true });
    }, async (rpc) => {
      await rpc({ method: "tools/call", params: { name: "inspect_delegates", arguments: { sessionId: "child/one" } } });
      await rpc({ method: "tools/call", params: { name: "instruct_delegate", arguments: { sessionId: "child/one", requestKey: "fix-1", text: "Fix the observed issue", parentSessionId: "untrusted" } } });
    });
    expect(seen).toEqual([
      { method: "GET", url: "/api/sessions/session-7/delegates?delegateId=child%2Fone", body: null },
      { method: "POST", url: "/api/sessions/session-7/delegates/child%2Fone/instructions", body: { requestKey: "fix-1", text: "Fix the observed issue" } },
    ]);
  });

  test("surfaces server errors as tool errors", async () => {
    await withServer(
      () => Response.json({ error: "session is closed: session-7" }, { status: 400 }),
      async (rpc) => {
        const call = await rpc({ method: "tools/call", params: { name: "register_thread", arguments: { commentId: "c1" } } });
        const result = call.result as { content: Array<{ text: string }>; isError?: boolean };
        expect(result.isError).toBeTrue();
        expect(result.content[0]!.text).toContain("session is closed");
      },
    );
  });

  test("named capability resolution fixes the caller and never forwards arbitrary source paths", async () => {
    await withServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/sessions/session-7/tooling-capability");
      expect(request.method).toBe("POST");
      expect(await request.json()).toEqual({ capability: "development-credentials" });
      return Response.json({ receipt: { contract: "remote-agent.tooling-capability/v1", capability: "development-credentials", adapter: "/immutable/src/credentials-backup.ts" }, instructions: "Inspect names; verify integrity; export task-required keys only." });
    }, async (rpc) => {
      const call = await rpc({ method: "tools/call", params: { name: "resolve_tooling_capability", arguments: {
        capability: "development-credentials", sessionId: "someone-else", adapter: "/tmp/untrusted.ts", revision: "latest",
      } } });
      expect(JSON.parse((call.result as { content: Array<{ text: string }> }).content[0]!.text).receipt.capability).toBe("development-credentials");
    });
  });

  test("attachment downloads bind to the caller's session and expose only a local receipt", async () => {
    const url = "https://uploads.linear.app/workspace/image/file";
    await withServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/sessions/session-7/source-attachment");
      expect(request.method).toBe("POST");
      expect(await request.json()).toEqual({ url });
      return Response.json({ path: "/private/attachment.png", contentType: "image/png", size: 123 });
    }, async (rpc) => {
      const call = await rpc({ method: "tools/call", params: { name: "download_source_attachment", arguments: { url, sessionId: "someone-else", path: "/untrusted/destination" } } });
      expect(JSON.parse((call.result as { content: Array<{ text: string }> }).content[0]!.text)).toMatchObject({ path: "/private/attachment.png", size: 123 });
    });
  });

  test("issue updates use the caller's fixed session and relay review evidence", async () => {
    const input = { requestKey: "review-1", body: "1. Open the preview and save an item.", state: "Manual Review", expectedState: "On Course", evidence: [{ path: "/task/result.png", title: "Saved item" }] };
    await withServer(async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/sessions/session-7/issue-update");
      expect(request.method).toBe("POST");
      expect(await request.json()).toEqual(input);
      return Response.json({ published: true, commentId: "comment" });
    }, async (rpc) => {
      const call = await rpc({ method: "tools/call", params: { name: "publish_issue_update", arguments: input } });
      expect(JSON.parse((call.result as { content: Array<{ text: string }> }).content[0]!.text)).toEqual({ published: true, commentId: "comment" });
    });
  });

  test("child graph and updates use the existing caller session without launching another", async () => {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    const input = { childIssueId: "DRA-29", requestKey: "child-start", body: "Implementation started", expectedState: "Todo", state: "Implementing" };
    await withServer(async (request) => {
      seen.push({ method: request.method, path: new URL(request.url).pathname, body: request.method === "GET" ? null : await request.json() });
      return Response.json({ accepted: true });
    }, async (rpc) => {
      await rpc({ method: "tools/call", params: { name: "read_work_graph", arguments: { sessionId: "unrelated" } } });
      await rpc({ method: "tools/call", params: { name: "record_work_map", arguments: { version: 1, requestKey: "scope", expectedRevision: 0 } } });
      await rpc({ method: "tools/call", params: { name: "publish_child_issue_update", arguments: input } });
    });
    expect(seen).toEqual([
      { method: "GET", path: "/api/sessions/session-7/work-graph", body: null },
      { method: "PUT", path: "/api/sessions/session-7/work-graph", body: { version: 1, requestKey: "scope", expectedRevision: 0 } },
      { method: "POST", path: "/api/sessions/session-7/child-issue-update", body: input },
    ]);
  });
});
