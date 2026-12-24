/** A scripted ACP agent, launched by acpx like a real one. The prompt is JSON, see Script. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Script = { mark?: { file: string; text: string }; events?: number; delayMs?: number; bytes?: number; ask?: "permission" | "elicitation"; done?: string };
const pending = new Map<number, (result: unknown) => void>();
let nextId = 1, cancelled = false;

/** Waits for the pipe, so a host that stopped reading would really block this agent. */
const write = (message: object) => new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n", () => resolve()));
const request = (method: string, params: object) => new Promise<unknown>((resolve) => { pending.set(nextId, resolve); void write({ id: nextId++, method, params }); });

async function prompt(id: number, sessionId: string, script: Script) {
  cancelled = false;
  const say = (text: string) => write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  if (script.mark) appendFileSync(script.mark.file, script.mark.text + "\n");
  for (let i = 0; i < (script.events ?? 0) && !cancelled; i++) {
    await say(`${i} ${"x".repeat(script.bytes ?? 0)}`);
    if (script.delayMs) await Bun.sleep(script.delayMs);
  }
  if (script.ask === "permission") await say("answer " + JSON.stringify(await request("session/request_permission", {
    sessionId, toolCall: { toolCallId: "t1", title: "touch file", kind: "execute" },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
  })));
  if (script.ask === "elicitation") await say("answer " + JSON.stringify(await request("elicitation/create", {
    sessionId, mode: "form", message: "Which colour?", requestedSchema: { type: "object", properties: { colour: { type: "string" } } },
  })));
  if (script.done) appendFileSync(script.done, `${Date.now()}\n`);
  await write({ id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  if (!method) { pending.get(id)?.(result ?? { error }); pending.delete(id); }
  else if (method === "initialize") void write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  else if (method === "session/new") void write({ id, result: { sessionId: `fake-${process.env.RA40_SESSION}` } });
  else if (method === "session/prompt") void prompt(id, params.sessionId, JSON.parse(params.prompt.map((part: { text?: string }) => part.text ?? "").join("")));
  else if (method === "session/cancel") cancelled = true;
  else if (id !== undefined) void write({ id, result: {} });
}
