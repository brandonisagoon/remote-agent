import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";

/** An editor with an open session, on the real bridge. `text()` is what it shows of the agent. */
export async function openEditor(input: {
  configFile: string;
  cwd: string;
  createElicitation?: (request: acp.CreateElicitationRequest) => Promise<acp.CreateElicitationResponse>;
}) {
  const bridge = Bun.spawn([process.execPath, "--no-env-file", "apps/server/acp/main.ts"], {
    cwd: path.resolve(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH!, REMOTE_AGENT_CONFIG: input.configFile },
  });
  let text = "";
  const { createElicitation } = input;
  const client = new acp.ClientSideConnection(() => ({
    async sessionUpdate({ update }) { if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text; },
    async requestPermission() { return { outcome: { outcome: "cancelled" } }; },
    ...(createElicitation ? { createElicitation } : {}),
  }), acp.ndJsonStream(new WritableStream({ write(chunk) { bridge.stdin.write(chunk); void bridge.stdin.flush(); } }), bridge.stdout));
  await client.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  const { sessionId } = await client.newSession({ cwd: input.cwd, mcpServers: [] });
  return {
    bridge, client, sessionId, text: () => text,
    prompt: (message: string) => client.prompt({ sessionId, prompt: [{ type: "text", text: message }] }),
  };
}
