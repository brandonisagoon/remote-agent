/** An ACP agent whose turns can be cut off. `bun interruptible-agent.ts <directory>`.
 * Prompts are logged to prompts.jsonl there. It never finishes one that contains "hang", nor any
 * while a file called `hang` exists, but it does answer a cancel. "half" makes it say something before that,
 * and more once it's cancelled. "outlived" starts a process that ends four seconds after the agent and then creates `gone`. "count to 9" streams the numbers slowly, "ask" waits for permission first, and
 * "choose" for an answer from the client. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const directory = process.argv[2]!;
const send = (data: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
const sessionId = `interruptible-${crypto.randomUUID()}`;
let hanging: number | undefined;
let half = false;
const say = (text: string) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

async function count(id: number, to: number) {
  hanging = id;
  for (let number = 1; number <= to; number++) {
    await Bun.sleep(15);
    if (hanging !== id) return;
    say(`${number} `);
  }
  hanging = undefined;
  send({ id, result: { stopReason: "end_turn" } });
}

let asking: number | undefined;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if ((id === "permission" || id === "choice") && asking !== undefined) {
    say(`told ${result.outcome?.optionId ?? result.content?.name ?? result.action}`);
    return send({ id: asking, result: { stopReason: "end_turn" } });
  }
  if (method === "session/cancel" && hanging !== undefined) {
    if (half) say("Stopping here. ");
    send({ id: hanging, result: { stopReason: "cancelled" } });
    hanging = undefined;
  }
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === "session/new") return send({ id, result: { sessionId } });
  if (method !== "session/prompt") return send({ id, result: {} });
  const text = params.prompt.map((part: { text?: string }) => part.text ?? "").join("");
  appendFileSync(path.join(directory, "prompts.jsonl"), `${JSON.stringify({ sessionId, text })}\n`);
  if (text.includes("outlived")) {
    // In its own process group, like the commands Codex runs.
    spawn("/bin/sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.1; done; sleep 4; touch "$0"`, path.join(directory, "gone")], { detached: true, stdio: "ignore" });
  }
  const counting = /count to (\d+)/.exec(text);
  if (counting) return void count(id, Number(counting[1]));
  if (text.includes("ask")) {
    asking = id;
    return send({ id: "permission", method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "tool", kind: "edit", title: "Edit" },
      options: [{ optionId: "yes", kind: "allow_once", name: "Yes" }, { optionId: "no", kind: "reject_once", name: "No" }] } });
  }
  if (text.includes("choose")) {
    asking = id;
    return send({ id: "choice", method: "elicitation/create", params: { sessionId, mode: "form", message: "Which?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } });
  }
  if (text.includes("hang") || existsSync(path.join(directory, "hang"))) {
    hanging = id;
    half = text.includes("half");
    if (half) say("Half of it. ");
    return;
  }
  say("done");
  send({ id, result: { stopReason: "end_turn" } });
}).on("close", () => process.exit(0));
