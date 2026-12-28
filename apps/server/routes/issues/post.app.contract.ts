import { WebUrlSchema } from "@remote-agent/shared-types";
import { z } from "zod";

/** 200 with a link that works once, or 202 when the app is still starting: ask again. */
export const IssueAppLinkResponseSchema = z.union([
  z.object({ url: WebUrlSchema }),
  z.object({ pending: z.literal(true) }),
]);
export type IssueAppLinkResponse = z.infer<typeof IssueAppLinkResponseSchema>;
