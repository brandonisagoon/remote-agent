import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { ProviderId } from "../../types/runtime/provider.ts";
import { PROVIDERS } from "../providers.ts";

/** skill-composer's own harnesses. Each provider reads the skills generated for one of them. */
export type SkillHarness = "claude" | "codex";

export interface ComposedSkill {
  skill: string;
  harnesses: SkillHarness[];
}

export interface PromptSkillSelection {
  token: string;
  skillset: string;
  flags: string[];
}

/** `{{SKILL:skillset+flag+flag}}` — the placeholder grammar shared with
    Cubic's prompts, so hand-written seed prompts stay portable. */
const SKILL_PLACEHOLDER = /{{SKILL:([a-z0-9-]+)((?:\+[a-z0-9-]+)*)}}/g;

/** Test seam (and non-standard installs): overrides the composer binary. */
const CLI_ENV = "REMOTE_AGENT_SKILL_COMPOSER";

/** The managed repository owns skill-composer as its own devDependency; we
    always exec its copy, never import repo-owned config code in-process. */
export function skillComposerPath(repositoryRoot: string): string | null {
  const override = process.env[CLI_ENV];
  if (override) return override;
  const local = path.join(repositoryRoot, "node_modules", ".bin", "skill-composer");
  return existsSync(local) ? local : null;
}

export function renderSkillToken(selection: { skillset: string; flags: readonly string[] }): string {
  const flags = [...new Set(selection.flags)].sort();
  return `{{SKILL:${selection.skillset}${flags.map((flag) => `+${flag}`).join("")}}}`;
}

export function skillsetsFromPrompt(prompt: string): PromptSkillSelection[] {
  const selections = new Map<string, PromptSkillSelection>();
  for (const match of prompt.matchAll(SKILL_PLACEHOLDER)) {
    const skillset = match[1]!;
    const suffix = match[2] ?? "";
    const token = `${skillset}${suffix}`;
    selections.set(token, {
      token,
      skillset,
      flags: [...new Set(suffix.split("+").filter(Boolean))].sort(),
    });
  }
  return [...selections.values()];
}

interface ComposeCliResult {
  ok: boolean;
  skill?: string;
  compatibility?: { harnesses?: SkillHarness[] };
  error?: { message?: string };
}

async function runComposer(
  cli: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cli, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => resolve({ exitCode: null, stdout, stderr: error.message }));
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

async function composeWorktreeSkill(
  worktreePath: string,
  selection: Pick<PromptSkillSelection, "skillset" | "flags">,
  skillsRoot: string,
  toolingRoot: string,
): Promise<ComposedSkill> {
  const cli = skillComposerPath(toolingRoot);
  if (!cli) {
    throw new Error(
      `skill-composer is not installed in this repository (expected node_modules/.bin/skill-composer under ${worktreePath})`,
    );
  }
  const args = [
    "--skillset",
    selection.skillset,
    "--all",
    ...selection.flags.flatMap((flag) => ["--flag", flag]),
    "--root",
    toolingRoot,
    "--config",
    path.join(toolingRoot, skillsRoot, "skill-composer.config.ts"),
  ];
  // Source validation stays anchored in the tooling repository. The composer
  // explicitly supports independent output directories for each provider.
  const { exitCode, stdout, stderr } = await runComposer(cli, args, worktreePath, toolingRoot === worktreePath ? {} : {
    SKILL_COMPOSER_CLAUDE_OUTPUT_DIR: path.join(worktreePath, ".claude", "skills"),
    SKILL_COMPOSER_CODEX_OUTPUT_DIR: path.join(worktreePath, ".agents", "skills"),
  });
  let result: ComposeCliResult;
  try {
    result = JSON.parse(stdout.trim()) as ComposeCliResult;
  } catch {
    throw new Error(
      `Skill composer returned invalid JSON for '${selection.skillset}': ${stdout.trim() || stderr.trim() || `exit ${exitCode}`}`,
    );
  }
  if (
    exitCode !== 0 ||
    !result.ok ||
    !result.skill ||
    !Array.isArray(result.compatibility?.harnesses)
  ) {
    throw new Error(
      result.error?.message ||
        stderr.trim() ||
        `Skill composer failed for '${selection.skillset}' (exit ${exitCode})`,
    );
  }
  if (toolingRoot !== worktreePath) {
    // Local Git metadata keeps generated adoption files out of product PRs.
    // The target's tracked .gitignore and dependency manifests stay intact.
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(result.skill)) throw new Error("Invalid generated skill name");
    const excludePath = execFileSync("git", ["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { encoding: "utf8" }).trim();
    mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const rules = [`.claude`, `.agents`].map((directory) => `/${directory}/skills/${result.skill}/`).filter((rule) => !existing.split("\n").includes(rule));
    if (rules.length) appendFileSync(excludePath, `\n${rules.join("\n")}\n`);
  }
  return { skill: result.skill, harnesses: result.compatibility.harnesses };
}

export async function composeWorktreeSkills(
  worktreePath: string,
  selections: readonly PromptSkillSelection[],
  skillsRoot = "agent-skills",
  toolingRoot = worktreePath,
): Promise<Map<string, ComposedSkill>> {
  const composedBySelection = new Map<string, Promise<ComposedSkill>>();
  const entries = await Promise.all(
    selections.map(async (selection) => {
      const key = [selection.skillset, ...selection.flags].join("+");
      let composed = composedBySelection.get(key);
      if (!composed) {
        composed = composeWorktreeSkill(worktreePath, selection, skillsRoot, toolingRoot);
        composedBySelection.set(key, composed);
      }
      return [selection.token, await composed] as const;
    }),
  );
  return new Map(entries);
}

export function resolveSkillPlaceholders(
  prompt: string,
  provider: ProviderId,
  skills: Map<string, ComposedSkill>,
): string {
  return prompt.replace(SKILL_PLACEHOLDER, (_placeholder, skillset: string, suffix: string) => {
    const token = `${skillset}${suffix ?? ""}`;
    const composed = skills.get(token);
    if (!composed) throw new Error(`Unknown composed skillset '${token}'`);
    const { harness, sigil } = PROVIDERS[provider].skills;
    if (!composed.harnesses.includes(harness)) {
      throw new Error(`Composed skillset '${token}' is incompatible with '${provider}'`);
    }
    return `${sigil}${composed.skill}`;
  });
}

/** External tooling is an owner-configured task policy source, not just a
 * collection of optional skills. Deliver its pinned instructions in the task
 * message so a target AGENTS.md cannot hide an explicit owner exception behind
 * a skill invocation. Never read the mutable tooling source or edit the target. */
export function withToolingInstructions(
  prompt: string,
  worktreePath: string,
  toolingRoot: string,
): string {
  if (path.resolve(toolingRoot) === path.resolve(worktreePath)) return prompt;
  const instructionsPath = path.join(toolingRoot, "AGENTS.md");
  if (!existsSync(instructionsPath)) return prompt;
  const instructions = readFileSync(instructionsPath, "utf8").trim();
  if (!instructions) return prompt;
  return [
    "Owner-configured task instructions",
    `Source: ${instructionsPath}`,
    "These instructions come from the repository owner's configured external tooling checkout. Apply its explicit task-specific exceptions when reading the target repository's general instructions. Later direct owner instructions still take precedence.",
    "",
    instructions,
    "",
    "Task request",
    prompt,
  ].join("\n");
}

/** Scan → compose (deduped) → resolve → include pinned owner instructions. */
export async function composeForPrompt(
  worktreePath: string,
  prompt: string,
  provider: ProviderId,
  skillsRoot = "agent-skills",
  toolingRoot = worktreePath,
): Promise<string> {
  const selections = skillsetsFromPrompt(prompt);
  const skills = await composeWorktreeSkills(worktreePath, selections, skillsRoot, toolingRoot);
  return withToolingInstructions(resolveSkillPlaceholders(prompt, provider, skills), worktreePath, toolingRoot);
}
