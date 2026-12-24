/** An ACP agent whose turns can be cut off. `bun interruptible-agent.ts <directory>`.
 * Prompts are logged to prompts.jsonl there. It never finishes one that contains "hang", nor any
 * while a file called `hang` exists, but it does answer a cancel. */
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const directory = process.argv[2]!;
const send = (data: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
const sessionId = `interruptible-${crypto.randomUUID()}`;
let hanging: number | undefined;

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/cancel" && hanging !== undefined) {
    send({ id: hanging, result: { stopReason: "cancelled" } });
    hanging = undefined;
  }
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === "session/new") return send({ id, result: { sessionId } });
  if (method !== "session/prompt") return send({ id, result: {} });
  const text = params.prompt.map((part: { text?: string }) => part.text ?? "").join("");
  appendFileSync(path.join(directory, "prompts.jsonl"), `${JSON.stringify({ sessionId, text })}\n`);
  if (text.includes("hang") || existsSync(path.join(directory, "hang"))) {
    hanging = id;
    return;
  }
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
  send({ id, result: { stopReason: "end_turn" } });
}).on("close", () => process.exit(0));
