import type { DeltaCli, ProducerStatus, SendResult } from "./delta-cli.ts";

export interface Sender {
  threadId: string;
  externalId: string;
}

/** Delta answers with the same thread each time it's given the same `externalId`. */
export async function createSender(delta: DeltaCli, externalId: string, organization?: string): Promise<Sender> {
  const threadId = await delta.createThread(["--source", "delta-acp", "--external-id", externalId], { organization });
  // Nobody reads it. It can still send, and that leaves it in the archive.
  await delta.run(["thread", "archive", threadId]).catch((error) => console.error("delta-acp: couldn't archive the sender thread:", error));
  return { threadId, externalId };
}

/**
 * Delta only accepts messages from a thread whose agent is in the middle of a turn, so we record
 * one in our own sender thread around each send. It never contains the message itself.
 */
export async function sendMessage(delta: DeltaCli, { threadId: sender, externalId }: Sender, thread: string, text: string): Promise<SendResult> {
  const { producer } = await delta.run<{ producer: ProducerStatus }>([
    "thread", "status", sender, "--source", "delta-acp", "--external-id", externalId,
  ]);

  let sequence = producer.next_sequence;
  const record = (update: object, turnSequence?: number) => ({ schemaVersion: 1, sequence: sequence++, turnSequence, update });
  const turnState = (state: "running" | "idle", turn: number) => record({ sessionUpdate: "state_update", state }, turn);

  const records = [];
  if (sequence === 1) records.push(record({ sessionUpdate: "session_info_update", title: "delta-acp message sender" }));
  if (producer.turn?.status === "running") records.push(turnState("idle", producer.turn.sequence));
  const turn = sequence;
  records.push(turnState("running", turn));
  await delta.append(sender, externalId, records);
  try {
    return await delta.run<SendResult>(["thread", "send", thread, "--from", sender], { stdin: text });
  } finally {
    await delta.append(sender, externalId, [turnState("idle", turn)]).catch((error) => {
      console.error("delta-acp: couldn't end the sender's turn; the next message will:", error);
    });
  }
}
