import type {
  TrackerCommentWebhook,
  TrackerIssueWebhook,
  TrackerReactionWebhook,
} from "../../apps/server/integrations/tracker/index.ts";

export const DispatchEventType = {
  TrackerCommentReceived: "tracker.comment.received",
  /** A repository workflow's trigger matched an incoming event. */
  TrackerWorkflowTriggered: "tracker.workflow.triggered",
  TrackerIssueEndRequested: "tracker.issue.end-requested",
} as const;

export type DispatchEventTypeValue =
  (typeof DispatchEventType)[keyof typeof DispatchEventType];

export type DispatchEvent =
  | {
      type: typeof DispatchEventType.TrackerCommentReceived;
      webhook: TrackerCommentWebhook;
      sourceMessageId?: string;
      /** Set when the comment's thread is registered to a session, or its issue
          has just one: delivery bypasses the semantic router. */
      routedSessionId?: string;
      threadRelationship?: "thread" | "question";
      /** Its issue has no session, and the comment asks for one. */
      startsThread?: boolean;
    }
  | {
      type: typeof DispatchEventType.TrackerWorkflowTriggered;
      webhook: TrackerIssueWebhook | TrackerReactionWebhook;
      workflowId: string;
    }
  | {
      type: typeof DispatchEventType.TrackerIssueEndRequested;
      webhook: TrackerIssueWebhook;
    };
