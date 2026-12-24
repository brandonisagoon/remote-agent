import path from "node:path";

import * as acp from "@agentclientprotocol/sdk";

import packageJson from "../../package.json" with { type: "json" };
import { DeltaError } from "./delta-cli.ts";
import { Session, type SessionOptions } from "./session.ts";

/** A prompt with only this sends nothing: it returns the answer to the last message, waiting for it if needed. */
const REATTACH = "/reattach";

function promptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "resource_link") return `[${block.name}](${block.uri})`;
      throw acp.RequestError.invalidParams(undefined, `Delta can't receive ${block.type} content`);
    })
    .join("\n");
}

/** Plain errors reach the client as "Internal error"; this keeps their message. */
async function withReadableErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof acp.RequestError) throw error;
    const signedOut = error instanceof DeltaError && error.code === "authentication_required";
    throw new acp.RequestError(signedOut ? -32000 : -32603, error instanceof Error ? error.message : String(error));
  }
}

export function createDeltaAgent(options: SessionOptions): { app: acp.AgentApp; close: () => void } {
  const sessions = new Map<string, Session>();

  const open = (sessionId: string, client: acp.AgentContext): Session => {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const state = options.store.read(sessionId);
    if (!state) throw acp.RequestError.invalidParams(undefined, `delta-acp has no session ${sessionId}`);
    const session = new Session(state, options, (update) =>
      client.notify(acp.methods.client.session.update, { sessionId, update }),
    );
    sessions.set(sessionId, session);
    return session;
  };

  const threadMeta = (session: Session) => ({ _meta: { delta: { threadId: session.state.threadId } } });

  const attach = ({ sessionId, cwd }: { sessionId: string; cwd: string }, client: acp.AgentContext, replay: boolean) =>
    withReadableErrors(async () => {
      const session = open(sessionId, client);
      await session.attach({ replay, cwd: path.normalize(cwd) });
      return threadMeta(session);
    });

  const app = acp
    .agent({ name: "delta-acp" })
    .onRequest("initialize", () =>
      withReadableErrors(async () => {
        await options.delta.checkReady();
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentInfo: { name: "delta-acp", title: "Delta", version: packageJson.version },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        };
      }),
    )
    .onRequest("session/new", ({ params }) =>
      withReadableErrors(async () => {
        if (!path.isAbsolute(params.cwd)) throw acp.RequestError.invalidParams(undefined, "cwd must be an absolute path");
        return { sessionId: options.store.create(path.normalize(params.cwd)).sessionId };
      }),
    )
    .onRequest("session/load", ({ params, client }) => attach(params, client, true))
    .onRequest("session/resume", ({ params, client }) => attach(params, client, false))
    .onRequest("session/prompt", ({ params, client }) =>
      withReadableErrors(async () => {
        const session = open(params.sessionId, client);
        const text = promptText(params.prompt);
        const stopReason = await (text === REATTACH ? session.reattach() : session.prompt(text));
        return { stopReason, ...threadMeta(session) };
      }),
    )
    .onNotification("session/cancel", ({ params }) => sessions.get(params.sessionId)?.cancel())
    .onRequest("session/close", ({ params }) => {
      sessions.get(params.sessionId)?.close();
      sessions.delete(params.sessionId);
      return {};
    });

  return { app, close: () => sessions.forEach((session) => session.close()) };
}
