import type { ReceiptChange } from "../../../services/receipts/store.ts";
import type { LinearCommentWebhook, LinearIssueWebhook } from "../webhook-types/index.ts";

function change(key: string, updatedAt: string | null | undefined, catchUp: LinearIssueWebhook["catchUp"]): ReceiptChange {
  const at = catchUp?.observedAt ?? updatedAt;
  return {
    key,
    at: at ? new Date(at) : null,
    ...(catchUp ? { handledAfter: catchUp.handledAfter ? new Date(catchUp.handledAfter) : null } : {}),
  };
}

export function commentChange({ data, catchUp }: LinearCommentWebhook): ReceiptChange {
  return change(`comment:${data.id}`, data.updatedAt, catchUp);
}

/** Keyed by the state entered: Linear's `updatedAt` also moves for unrelated
 * edits, so it orders changes but cannot identify one. */
export function issueStateChange({ data, catchUp }: LinearIssueWebhook): ReceiptChange {
  return change(`issue:${data.id}:${data.state?.id ?? data.state?.name}`, data.updatedAt, catchUp);
}
