import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RepositoryConfig } from "../../../../lib/config.ts";
import { runRepositoryCommand } from "./repository-command.ts";

async function git(root: string, args: string[]): Promise<string | null> {
  const child = Bun.spawn(["git", "-C", root, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? out.trim() : null;
}

/** The path a repository's command reported, once it is proven to be a
 * worktree of this repository, on this branch, inside its allowed root. */
export async function verifyCommandWorktree(repository: RepositoryConfig, branchName: string, reported: string): Promise<string> {
  if (!repository.worktreeCommandRoot) throw new Error("worktreeCommand requires worktreeCommandRoot");
  if (!path.isAbsolute(reported) || !existsSync(reported)) throw new Error(`Worktree command returned a path that does not exist: ${reported}`);
  if (!existsSync(repository.worktreeCommandRoot)) throw new Error(`Worktree command root does not exist: ${repository.worktreeCommandRoot}`);
  const real = realpathSync(reported);
  const relative = path.relative(realpathSync(repository.worktreeCommandRoot), real);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Worktree command returned a path outside ${repository.worktreeCommandRoot}: ${reported}`);
  if (real === realpathSync(repository.root) || await git(real, ["rev-parse", "--show-toplevel"]) !== real) throw new Error(`Worktree command returned a path that is not a Git worktree: ${reported}`);
  const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"], origin = ["config", "--get", "remote.origin.url"];
  const [actualCommon, expectedCommon, actualOrigin, expectedOrigin] = await Promise.all([
    git(real, common), git(repository.root, common), git(real, origin), git(repository.root, origin),
  ]);
  // Some worktree managers keep a separate Git directory per worktree, so a
  // checkout of the same origin also counts.
  if (actualCommon !== expectedCommon && (!expectedOrigin || actualOrigin !== expectedOrigin)) throw new Error(`Worktree command returned a worktree of another repository: ${reported}`);
  const branch = await git(real, ["branch", "--show-current"]);
  if (branch !== branchName) throw new Error(`Worktree command returned a worktree on branch '${branch ?? ""}', expected '${branchName}'`);
  // Spelled under the configured root, which is how sessions find their repository.
  return path.join(repository.worktreeCommandRoot, relative);
}

/** The repository's command owns creation and setup. It gets the branch and
 * the configured base, and reports the path through WORKTREE_RESULT_FILE. */
export async function createWorktreeWithCommand(input: {
  repository: RepositoryConfig; branchName: string; baseBranch?: string; onOutput?: (output: string) => Promise<unknown>;
}): Promise<string> {
  const { repository, branchName } = input;
  const directory = mkdtempSync(path.join(tmpdir(), "remote-agent-worktree-"));
  const resultFile = path.join(directory, "path");
  try {
    const output = await runRepositoryCommand([...repository.worktreeCommand!, branchName, input.baseBranch ?? repository.baseBranch ?? "main"],
      { cwd: repository.root, env: { WORKTREE_RESULT_FILE: resultFile }, onOutput: input.onOutput });
    const reported = existsSync(resultFile) ? readFileSync(resultFile, "utf8").trim() : "";
    if (!reported) throw new Error(`Worktree command did not write a path to WORKTREE_RESULT_FILE${output ? `\n${output}` : ""}`);
    return await verifyCommandWorktree(repository, branchName, reported);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export async function worktreeHead(worktreePath: string): Promise<string | null> {
  return git(worktreePath, ["rev-parse", "HEAD"]);
}
