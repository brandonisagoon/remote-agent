#!/usr/bin/env bun
/**
 * Stands in for the Delta CLI in delta-acp's tests, with the output shapes of delta 0.33.0.
 * FAKE_DELTA_DIR holds the thread's events; tests add to them as the agent or the Delta app would.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const directory = process.env.FAKE_DELTA_DIR!;
const args = process.argv.slice(2).filter((arg) => arg !== "--json");
const command = args.slice(0, 2).join(" ");
const stdin = ["thread append", "thread send"].includes(command) ? await Bun.stdin.text() : "";
appendFileSync(path.join(directory, "calls.jsonl"), `${JSON.stringify({ args, stdin })}\n`);

const eventsFile = path.join(directory, "events.jsonl");
const senderFile = path.join(directory, "sender.json");
const flag = (name: string) => existsSync(path.join(directory, name));
const print = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
const emit = (event: object) => appendFileSync(eventsFile, `${JSON.stringify(event)}\n`);
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

function fail(code: string, message: string, retryable = false, exitCode = 1): never {
  print({ error: { code, reason: code, message, retryable } });
  process.exit(exitCode);
}

if (flag("closed")) fail("app_unavailable", "could not reach the Delta app", true, 2);

switch (command) {
  case "auth status":
    if (flag("signed-out")) {
      print({ status: "signed_out" });
      process.exit(1);
    }
    print({ status: "signed_in" });
    break;
  case "org list":
    print({ operation: "listed", organizations: [{ id: "org_other", current: false }, { id: "org_mine", current: true }] });
    break;
  case "worktree create":
    print({ operation: "created", reference: "wt-created" });
    break;
  case "worktree attach":
    print({ operation: "attached" });
    break;
  case "thread create":
    if (args.includes("--start")) {
      // As when the template's turn takes a moment to start.
      if (!flag("template-running")) fail("invalid_invocation", "no agent turn of thread template-thread is running in this Delta app");
      if (!flag("template-tried")) {
        writeFileSync(path.join(directory, "template-tried"), "");
        fail("invalid_invocation", "no agent turn of thread template-thread is running in this Delta app");
      }
      print({ operation: "created", thread_id: "main-thread", created: true });
      emit({ type: "turn", state: "running", turn_id: "ready" });
      emit({ type: "item", item: { id: "ready", kind: "agent_message", turn_id: "ready", created_at: 1, content: { text: "Ready." } } });
      emit({ type: "turn", state: "idle", turn_id: null });
    } else if (args.includes("--source")) {
      if (!existsSync(senderFile)) writeFileSync(senderFile, JSON.stringify({ next_sequence: 1, turn: null }));
      print({ operation: "created", thread_id: "sender-thread", created: true });
    } else {
      const earlier = readFileSync(path.join(directory, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).args as string[])
        .filter((call) => call[0] === "thread" && call[1] === "create" && !call.includes("--source")).length - 1;
      print({ operation: "created", thread_id: earlier ? `main-thread-${earlier + 1}` : "main-thread", created: true });
    }
    break;
  case "thread invite":
    print({ operation: "invited", share_id: flag("not-uploaded") ? null : "thread_shared", results: [{ status: "failed", reason: "already_member" }] });
    break;
  case "thread archive":
    print({ operation: "archived" });
    break;
  case "thread status":
    print({ operation: "status", producer: JSON.parse(readFileSync(senderFile, "utf8")) });
    break;
  case "thread append":
    for (const record of stdin.trim().split("\n").map((line) => JSON.parse(line))) {
      const sender = JSON.parse(readFileSync(senderFile, "utf8"));
      if (record.sequence !== sender.next_sequence) fail("sequence_gap", `expected ${sender.next_sequence}`);
      sender.next_sequence++;
      if (record.update.state === "running") sender.turn = { sequence: record.sequence, status: "running" };
      if (record.update.state === "idle") sender.turn.status = "finished";
      writeFileSync(senderFile, JSON.stringify(sender));
      print({ operation: "appended", sequence: record.sequence, disposition: "recorded" });
    }
    break;
  case "thread send": {
    if (JSON.parse(readFileSync(senderFile, "utf8")).turn?.status !== "running") {
      fail("invalid_invocation", "no agent turn is running in thread sender-thread");
    }
    if (args[2] === "template-thread") {
      writeFileSync(path.join(directory, "template-running"), "");
      print({ operation: "sent", message_id: crypto.randomUUID(), wake: { status: "answering", reason: "started_turn" } });
      break;
    }
    const id = `sent-${events().filter((event) => event.item?.id.startsWith("sent-")).length + 1}`;
    emit({
      type: "item",
      item: {
        id,
        kind: "cross_agent_message",
        content: { sender: "s", text: `Received agent message: s\n<agent-message from="s" sender_id="sender-thread">\n${stdin}\n</agent-message>` },
      },
    });
    print({ operation: "sent", message_id: crypto.randomUUID(), wake: { status: "answering", reason: "started_turn" } });
    break;
  }
  case "thread stop": {
    if (args[2] === "template-thread") {
      rmSync(path.join(directory, "template-running"), { force: true });
      print({ operation: "stopped", stopped: true });
      break;
    }
    const running = events().filter((event) => event.type === "turn").at(-1)?.state === "running";
    if (running) emit({ type: "turn", state: "idle", turn_id: null });
    print({ operation: "stopped", stopped: running });
    break;
  }
  case "thread watch": {
    if (!args[2]?.startsWith("main-thread")) fail("invalid_reference", "expected a supported Delta link, share ID, or exact thread ID in this account");
    // As Delta does: the thread's current items, `live`, its state, then changes as they happen.
    const items = new Map<string, any>();
    let state = "idle";
    const existing = events();
    for (const event of existing) {
      if (event.type === "item") items.set(event.item.id, structuredClone(event.item));
      if (event.type === "item.append") items.get(event.id).content.text += event.text;
      if (event.type === "turn") state = event.state;
    }
    print({ type: "ready", thread_id: args[2], producer: null });
    for (const item of items.values()) print({ type: "item", item });
    print({ type: "live" });
    print({ type: "turn", state, turn_id: null });
    print({ type: "presence", users: [] });
    writeFileSync(path.join(directory, "watch.pid"), String(process.pid));
    for (let seen = existing.length, size = -1; ; await Bun.sleep(5)) {
      // The test is over; delta-acp may have been killed without stopping us.
      if (!existsSync(directory)) process.exit(0);
      if (flag("closed")) fail("session_ended", "the Delta app closed", true, 2);
      const now = existsSync(eventsFile) ? statSync(eventsFile).size : 0;
      if (now === size) continue;
      size = now;
      const all = events();
      for (const event of all.slice(seen)) print(event);
      seen = all.length;
    }
  }
  default:
    fail("invalid_invocation", `fake Delta doesn't know: ${args.join(" ")}`);
}
