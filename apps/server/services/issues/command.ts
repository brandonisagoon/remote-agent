import path from "node:path";

import { IssueOpeningStepSchema, IssueResponseSchema, WebUrlSchema, type IssueOpeningStep } from "@remote-agent/shared-types";
import { z } from "zod";

import type { IssueCommands } from "../../../../lib/config.ts";
import { redactCredentials } from "../../../../lib/redact.ts";
import { readRepositoryCommand, RepositoryCommandError } from "../launches/repository-command.ts";

/** What a repository's `issues.status` prints last. */
export const IssueStatusOutputSchema = IssueResponseSchema.pick({ title: true, status: true, url: true }).extend({
  closed: z.boolean(),
  /** Where the issue is worked on. Null until `issues.open` has made all of it. */
  workspace: z.object({
    path: z.string().refine(path.isAbsolute, "must be absolute"),
    branch: z.string().min(1),
    /** What an agent is told to start with. */
    prompt: z.string().min(1).max(8000),
  }).nullable(),
  /** What an agent is told that starts without a workspace, because somebody mentioned it on the issue. */
  threadPrompt: z.string().min(1).max(8000).nullish(),
});
export type IssueWorkspace = NonNullable<z.infer<typeof IssueStatusOutputSchema>["workspace"]>;
/** What a repository's `issues.app` prints last. */
export const IssueAppOutputSchema = z.object({ url: WebUrlSchema });

/** The repository's command is at fault, and the message says why, without credentials. */
export class IssueCommandError extends Error {}

function jsonLines(output: string): unknown[] {
  return output.split("\n").flatMap((line) => {
    if (!line.trimStart().startsWith("{")) return [];
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return []; // Still being written, or not meant for us.
    }
  });
}

export function parseSteps(output: string): IssueOpeningStep[] {
  return jsonLines(output).flatMap((line) => {
    const { data } = IssueOpeningStepSchema.safeParse(line);
    return data ? [{ step: data.step, message: redactCredentials(data.message) }] : [];
  });
}

/** Runs one of a repository's `issues` commands and returns the JSON it printed last. */
export async function askIssueCommand<T>(schema: z.ZodType<T>, command: string[], options: { cwd: string; timeoutMs: number }): Promise<T> {
  let output: string;
  try {
    output = await readRepositoryCommand(command, options);
  } catch (error) {
    if (error instanceof RepositoryCommandError && error.output && !error.timedOut) throw new IssueCommandError(error.output);
    throw new IssueCommandError(redactCredentials(error instanceof Error ? error.message : String(error)));
  }
  const parsed = schema.safeParse(jsonLines(output).at(-1));
  // Only the paths: the output itself can be a sign-in link.
  if (!parsed.success) {
    const wrong = parsed.error.issues.map((issue) => `${issue.path.join(".") || "the last line"}: ${issue.message}`).join("; ");
    throw new IssueCommandError(`${command.join(" ")} printed something else than it should. ${wrong}`);
  }
  return parsed.data;
}

const STATUS_TIMEOUT_MS = 30_000;

export const askIssueStatus = ({ status }: IssueCommands, cwd: string, issue: string) =>
  askIssueCommand(IssueStatusOutputSchema, [...status, issue], { cwd, timeoutMs: STATUS_TIMEOUT_MS });
