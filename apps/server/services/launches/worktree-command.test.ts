import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestDatabase, type TestDatabase } from "../../../../test-support/db.ts";
import { testConfig } from "../../../../test-support/config.ts";
import { parseRepoConfig, resolveRepositoryForCwd } from "../../../../lib/config.ts";
import { beginTask } from "../tasks/store.ts";
import { provisionTaskWorktree } from "../tasks/provision.ts";
import { provisionWorktree } from "./index.ts";
import { runRepositoryCommand } from "./repository-command.ts";

setDefaultTimeout(60_000);
let db: TestDatabase, directory: string;
beforeEach(async () => { db = await createTestDatabase(); directory = realpathSync(mkdtempSync(path.join(tmpdir(), "worktree-command-"))); });
afterEach(async () => { await db.cleanup(); rmSync(directory, { recursive: true, force: true }); });

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** Two side by side worktrees, like a repository whose env needs both. */
const CREATE = `
echo "run $*" >> "$PWD/../calls"
echo "installing"
env_dir="$PWD/../envs/$(echo "$1" | tr / -)"
if [ -e "$env_dir" ]; then echo "env already exists"; exit 1; fi
mkdir -p "$env_dir"
git worktree add -q -b "$1" "$env_dir/main" "$2"
git worktree add -q --detach "$env_dir/second" "$2"
printf '%s\\n' "$env_dir/main" > "$WORKTREE_RESULT_FILE"
`;

function repository(script = CREATE) {
  const root = path.join(directory, "product");
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  writeFileSync(path.join(root, "scripts", "new.sh"), `set -eu\n${script}`);
  writeFileSync(path.join(root, "scripts", "bootstrap.sh"), "touch .bootstrapped\n");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Fixture"); git(root, "config", "user.email", "fixture@example.com");
  git(root, "add", "."); git(root, "commit", "-m", "fixture");
  return { ...testConfig().repository, root, worktreeRoot: path.join(directory, "worktrees"), baseBranch: "main",
    worktreeCommand: ["bash", "scripts/new.sh"], worktreeCommandRoot: path.join(directory, "envs"),
    tooling: { root, revision: "a".repeat(40) } };
}
const begin = (repo: ReturnType<typeof repository>, branchName = "feature/one") =>
  beginTask(db.prisma, { requestKey: branchName, repository: repo, machineId: "macbook-air", branchName });
const calls = () => existsSync(path.join(directory, "calls")) ? readFileSync(path.join(directory, "calls"), "utf8").trim().split("\n") : [];
const saved = (id: string) => db.prisma.remoteTask.findUniqueOrThrow({ where: { id } });

test("the repository's command creates the env and a retry reuses it", async () => {
  const repo = repository(), task = await begin(repo);
  const worktree = await provisionTaskWorktree(db.prisma, task.id, repo, "ignored");
  expect(worktree).toBe(path.join(directory, "envs", "feature-one", "main"));
  expect(existsSync(path.join(directory, "envs", "feature-one", "second"))).toBeTrue();
  expect(existsSync(repo.worktreeRoot)).toBeFalse();
  expect(existsSync(path.join(worktree, ".bootstrapped"))).toBeFalse();
  expect(calls()).toEqual(["run feature/one main"]);
  expect(await saved(task.id)).toMatchObject({ worktreePath: worktree, worktreeFromCommand: true, baseCommit: git(repo.root, "rev-parse", "HEAD") });

  writeFileSync(path.join(worktree, "unfinished.txt"), "keep");
  expect(await provisionTaskWorktree(db.prisma, task.id, repo, "ignored")).toBe(worktree);
  expect(calls()).toHaveLength(1);
  expect(readFileSync(path.join(worktree, "unfinished.txt"), "utf8")).toBe("keep");

  git(worktree, "switch", "-q", "-c", "other");
  await expect(provisionTaskWorktree(db.prisma, task.id, repo, "ignored")).rejects.toThrow("on branch 'other'");
});

test("branch and base are passed as arguments, never through a shell", async () => {
  const repo = repository();
  await provisionWorktree({ repository: repo, branchName: "a;touch${IFS}pwned" });
  expect(calls()).toEqual(["run a;touch${IFS}pwned main"]);
  expect(existsSync(path.join(repo.root, "pwned"))).toBeFalse();
});

test("without the setting Git creates the worktree and the bootstrap runs", async () => {
  const { worktreeCommand: _command, worktreeCommandRoot: _root, ...repo } = repository();
  const worktree = await provisionWorktree({ repository: repo, branchName: "feature/one" });
  expect(worktree).toBe(path.join(repo.worktreeRoot, "feature-one"));
  expect(existsSync(path.join(worktree, ".bootstrapped"))).toBeTrue();
  const task = await begin(repo as ReturnType<typeof repository>, "feature/two");
  await provisionTaskWorktree(db.prisma, task.id, repo, "two");
  expect(await saved(task.id)).toMatchObject({ worktreePath: path.join(repo.worktreeRoot, "two"), worktreeFromCommand: false });
  expect(calls()).toEqual([]);
});

const report = (value: string) => `printf '%s' "${value}" > "$WORKTREE_RESULT_FILE"`;
test.each([
  ["fails", 'mkdir -p "$PWD/../envs/partial"; echo "disk full" >&2; exit 3', /Command failed \(3\)[\s\S]*disk full/],
  ["returns no path", "echo done", /did not write a path[\s\S]*done/],
  ["returns a missing path", report("$PWD/../envs/missing"), /does not exist/],
  ["returns a relative path", report("scripts"), /does not exist/],
  ["returns a path outside the root", `mkdir -p "$PWD/../envs"; git worktree add -q -b "$1" "$PWD/../outside" "$2"; ${report("$PWD/../outside")}`, /outside/],
  ["returns a symlink out of the root", `mkdir -p "$PWD/../envs"; git worktree add -q -b "$1" "$PWD/../outside" "$2"; ln -s "$PWD/../outside" "$PWD/../envs/link"; ${report("$PWD/../envs/link")}`, /outside/],
  ["returns a plain folder", `mkdir -p "$PWD/../envs/plain"; ${report("$PWD/../envs/plain")}`, /not a Git worktree/],
  ["returns another repository", `git init -q -b "$1" "$PWD/../envs/other"; ${report("$PWD/../envs/other")}`, /another repository/],
  ["returns the wrong branch", `git worktree add -q -b wrong "$PWD/../envs/wrong" "$2"; ${report("$PWD/../envs/wrong")}`, /on branch 'wrong'/],
])("a command that %s records no worktree and keeps its folder", async (_name, script, message) => {
  const repo = repository(script), task = await begin(repo);
  await expect(provisionTaskWorktree(db.prisma, task.id, repo, "ignored")).rejects.toThrow(message);
  expect(await saved(task.id)).toMatchObject({ worktreePath: null, worktreeFromCommand: true, primarySessionId: null });
  if (_name === "fails") expect(existsSync(path.join(directory, "envs", "partial"))).toBeTrue();
});

test("a separate checkout of the same origin is accepted", async () => {
  const repo = repository(`git clone -q "$PWD" "$PWD/../envs/clone"; git -C "$PWD/../envs/clone" remote set-url origin https://example.com/product.git
git -C "$PWD/../envs/clone" switch -q -c "$1"; ${report("$PWD/../envs/clone")}`);
  git(repo.root, "remote", "add", "origin", "https://example.com/product.git");
  expect(await provisionWorktree({ repository: repo, branchName: "feature/one" })).toBe(path.join(directory, "envs", "clone"));
});

test("progress reaches the caller, services left running do not block it, and a timeout stops the group", async () => {
  const progress: string[] = [];
  const last = await runRepositoryCommand(["bash", "-c", "sleep 5 & echo $!; echo postgres://user:hunter2@host/db; sleep 0.3; echo finished"], {
    cwd: directory, progressMs: 20, onOutput: async (output) => { progress.push(output); } });
  const service = Number(last.split("\n")[0]);
  expect(service).toBeGreaterThan(1);
  expect(process.kill(service, 0)).toBeTrue(); process.kill(service);
  expect(last).toEndWith("finished");
  expect(last).not.toContain("hunter2");
  expect(progress[0]).not.toContain("finished");

  const pidFile = path.join(directory, "pid"), started = Date.now();
  await expect(runRepositoryCommand(["bash", "-c", `sleep 30 & echo $! > ${pidFile}; echo waiting; wait`], { cwd: directory, timeoutMs: 300 })).rejects.toThrow(/timed out[\s\S]*waiting/);
  expect(Date.now() - started).toBeLessThan(10_000);
  await Bun.sleep(50);
  expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
});

test("the command and its root are configured together, and sessions resolve inside the root", () => {
  expect(parseRepoConfig({}).worktreeCommand).toBeUndefined();
  expect(() => parseRepoConfig({ worktreeCommand: ["new"] })).toThrow("must be set together");
  expect(() => parseRepoConfig({ worktreeCommandRoot: "~/envs" })).toThrow("must be set together");
  const config = testConfig(), repo = { ...config.repository, worktreeCommandRoot: "/envs" };
  expect(resolveRepositoryForCwd({ ...config, repositories: { [repo.id]: repo } }, "/envs/one/main").id).toBe(repo.id);
  expect(() => resolveRepositoryForCwd(config, "/envs/one/main")).toThrow("not inside");
});
