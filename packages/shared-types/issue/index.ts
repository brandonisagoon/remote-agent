import { z } from "zod";

import { IssueActionSchema, type IssueAction } from "../generated/schemas/enums/IssueAction.schema";

// ============================================
// Enums
// ============================================

/** What to do with an issue, once it has been set up. set_up: nothing more. */
export { IssueActionSchema };
export type { IssueAction };

// ============================================
// Identifiers and links
// ============================================

/** A repository's key in the machine config. */
export const RepositoryIdSchema = z.string().max(128).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);

/** Such as `ART-1`. */
export const IssueIdentifierSchema = z.string().max(32).regex(/^[A-Z][A-Z0-9]*-\d+$/);

const WEB_PROTOCOLS = ["http:", "https:"];
/** Apps that open an issue's worktree or thread. */
const DESKTOP_PROTOCOLS = ["delta:", "zed:", "vscode:", "cursor:"];

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** A repository's command supplies these, and a browser follows them, so `javascript:` and the like are refused. */
export const WebUrlSchema = z.string().max(4096).refine((value) => hasProtocol(value, WEB_PROTOCOLS), "must be an http(s) URL");
export const DesktopUrlSchema = z.string().refine((value) => hasProtocol(value, DESKTOP_PROTOCOLS), "must be a link to a desktop app");

// ============================================
// Response Schemas
// ============================================

/** closed: nothing to start. new: not set up. running: being opened. failed: opening it stopped. ready: it can be worked on. */
export const IssueStateSchema = z.enum(["closed", "new", "running", "failed", "ready"]);
export type IssueState = z.infer<typeof IssueStateSchema>;

/** An issue as its repository's `issues.status` command describes it. The tracker owns it, so it has no table. */
export const IssueResponseSchema = z.object({
  repositoryId: RepositoryIdSchema,
  identifier: IssueIdentifierSchema,
  title: z.string(),
  /** The tracker's own name for it, such as "On Course". */
  status: z.string(),
  url: WebUrlSchema,
  state: IssueStateSchema,
});
export type IssueResponse = z.infer<typeof IssueResponseSchema>;

/** A desktop app that can open the issue. */
export const IssueAppResponseSchema = z.object({
  name: z.string().min(1).max(64),
  /** What to ask for when there's no `url` yet. */
  action: IssueActionSchema,
  url: DesktopUrlSchema.nullable(),
  /** Writes the starter prompt in the app, unsent. Only for apps whose `url` can't do that, and until an agent has started. */
  promptUrl: DesktopUrlSchema.nullable(),
});
export type IssueAppResponse = z.infer<typeof IssueAppResponseSchema>;
