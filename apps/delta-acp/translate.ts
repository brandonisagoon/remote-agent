import type { SessionUpdate, ToolCallContent, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";

import type { DeltaItem } from "./delta-cli.ts";

export interface ThreadMessage {
  text: string;
  /** Set when an agent sent it from another thread, as delta-acp does. */
  senderThreadId?: string;
}

/** The message in an item, or undefined if it isn't one. */
export function threadMessage(item: DeltaItem): ThreadMessage | undefined {
  const text = String(item.content.text ?? "");
  if (item.kind === "user_message") return { text };
  if (item.kind !== "cross_agent_message") return undefined;
  const match = text.match(/<agent-message [^>]*sender_id="([^"]+)"[^>]*>\n([\s\S]*)\n<\/agent-message>/);
  return match ? { senderThreadId: match[1], text: match[2]! } : { text };
}

export function textUpdate(
  sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
  text: string,
): SessionUpdate {
  return { sessionUpdate, content: { type: "text", text } };
}

const STATUSES: Record<string, ToolCallStatus> = {
  pending: "pending",
  in_progress: "in_progress",
  completed: "completed",
  // ACP has no cancelled status.
  cancelled: "failed",
  failed: "failed",
};

export function toolCall(item: DeltaItem) {
  const { toolCallId, title, name, kind, status, content, rawInput, rawOutput } = item.content;
  return {
    toolCallId: String(toolCallId ?? item.id),
    title: String(title ?? name ?? "tool"),
    kind: (kind ?? "other") as ToolKind,
    status: STATUSES[String(status)] ?? "in_progress",
    // Terminals belong to Delta; the client couldn't open them. Their output is also sent as text.
    content: ((content ?? []) as ToolCallContent[]).filter((part) => part.type !== "terminal"),
    rawInput,
    rawOutput,
  };
}
