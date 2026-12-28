import { z } from "zod";

/** A repository's key in the machine config. */
export const RepositoryIdSchema = z.string().max(128).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);

/** Such as `ART-1`. */
export const IssueIdentifierSchema = z.string().max(32).regex(/^[A-Z][A-Z0-9]*-\d+$/);

const WEB_PROTOCOLS = ["http:", "https:"];
/** Apps that open an issue's worktree or thread. */
const DESKTOP_PROTOCOLS = ["zed:", "delta:"];

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** A repository's command supplies these, and a browser follows them, so `javascript:` and the like are refused. */
export const WebUrlSchema = z.string().max(4096).refine((value) => hasProtocol(value, WEB_PROTOCOLS), "must be an http(s) URL");
export const LinkUrlSchema = z.string().max(4096).refine(
  (value) => hasProtocol(value, [...WEB_PROTOCOLS, ...DESKTOP_PROTOCOLS]),
  "must be an http(s), zed or delta URL",
);

export const IssueLinkSchema = z.object({
  label: z.string().min(1).max(64),
  url: LinkUrlSchema,
  /** Only opens on a computer. */
  desktop: z.boolean().optional(),
});
export type IssueLink = z.infer<typeof IssueLinkSchema>;

export const IssueStepSchema = z.object({
  step: z.string().min(1),
  message: z.string(),
});
export type IssueStep = z.infer<typeof IssueStepSchema>;

/** closed: nothing to start. new: not started. running: being opened. failed: opening it stopped. ready: it can be worked on. */
export const IssueStateSchema = z.enum(["closed", "new", "running", "failed", "ready"]);
export type IssueState = z.infer<typeof IssueStateSchema>;
