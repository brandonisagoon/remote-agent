/** Messages between server and agent host: one JSON object per line. */
export const PROTOCOL_VERSION = 1;

export type ToHost =
  | { type: "hello"; protocols: number[] }
  | { type: "ensureSession"; requestId: string; sessionId: string; agent: string; cwd: string; mode?: string; model?: string }
  | { type: "startTurn"; requestId: string; sessionId: string; prompt: string }
  | { type: "answer"; requestId: string; questionId: string; answer: unknown }
  | { type: "cancel"; requestId: string; sessionId: string }
  | { type: "eventsAfter"; number: number }
  | { type: "confirm"; number: number };

export type HostEvent = {
  type: "event";
  number: number;
  sessionId: string;
  /** The startTurn this belongs to. */
  turnId: string;
  at: number;
  event:
    | { kind: "turnStarted" }
    | { kind: "update"; update: unknown }
    | { kind: "question"; questionId: string; questionKind: "permission" | "elicitation"; question: unknown }
    | { kind: "questionClosed"; questionId: string; answer: unknown }
    | { kind: "turnFinished"; result: { status: "completed" | "cancelled" | "failed" | "interrupted"; stopReason?: string; error?: string } };
};

export type ToServer =
  | { type: "hello"; protocol: number; hostId: string; lastNumber: number; confirmedNumber: number;
      runningTurns: { turnId: string; sessionId: string }[]; openQuestions: string[] }
  | { type: "reply"; requestId: string; repeated: boolean; result?: unknown; error?: { code: string; message: string } }
  | { type: "error"; code: "eventsGone" | "numberAhead" | "protocol"; message: string }
  | HostEvent;

/** Splits a byte stream into messages without breaking multi-byte characters. */
export function messageReader<T>(onMessage: (message: T) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      start = end + 1;
      if (line) onMessage(JSON.parse(line) as T);
    }
    if (start < chunk.length) parts.push(Buffer.from(chunk.subarray(start)));
  };
}
