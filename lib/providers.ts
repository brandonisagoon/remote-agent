import type { ProviderId } from "../types/runtime/provider.ts";
import type { SkillHarness } from "./skills/compose.ts";
import { AgentIssueLabel } from "../types/sessions/agent-issue.ts";

export interface ProviderProfile {
  label: string;
  icon: "openai" | "claudecode" | "delta";
  /** The ACP command that runs when the config sets none. */
  adapter: string;
  /** Set when the adapter is ours rather than one acpx knows. It is told these through its environment. */
  bundledAgent: { entry: string; modelVariable: string; stateDirVariable: string } | null;
  /** Whether its sessions get the server's MCP tools, such as `reply_to_source`. */
  serverTools: boolean;
  /** The provider's own CLI, which the user installs and signs in to. */
  cli: { command: string; pathVariable?: string; authStatus?: string[] };
  models: { fallback: string[]; pattern: { match: RegExp; exclude: RegExp } | null };
  /** `execute` is the mode that leaves planning, for a provider that needs to be told. */
  modes: { plan: boolean; execute: string | null };
  /** Which of skill-composer's outputs it reads, and how a prompt invokes a skill. */
  skills: { harness: SkillHarness; sigil: "/" | "$" };
  trackerLabel: string;
}

/** Every difference between providers. Adding one to PROVIDER_IDS without an entry here is a type error. */
export const PROVIDERS: Record<ProviderId, ProviderProfile> = {
  codex: {
    label: "Codex",
    icon: "openai",
    adapter: "codex-acp",
    bundledAgent: null,
    serverTools: true,
    cli: { command: "codex" },
    models: {
      fallback: [
        "gpt-5.3-codex",
        "gpt-5.2-codex",
        "gpt-5.1-codex-max",
        "gpt-5.1-codex-mini",
        "gpt-5.6",
        "gpt-5.6-pro",
      ],
      pattern: {
        match: /^gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/,
        exclude: /(tts|transcribe|audio|realtime|embed|image|moderation|search|instruct|chat)/,
      },
    },
    modes: { plan: false, execute: null },
    skills: { harness: "codex", sigil: "$" },
    trackerLabel: AgentIssueLabel.Harness.Codex,
  },
  claude: {
    label: "Claude Code",
    icon: "claudecode",
    adapter: "claude-agent-acp",
    bundledAgent: null,
    serverTools: true,
    cli: { command: "claude" },
    models: {
      fallback: ["claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"],
      pattern: {
        match: /^claude-(?:\d|opus|sonnet|haiku|fable|mythos)[a-z0-9-]*[a-z0-9]$/,
        exclude: /(count|latest)$/,
      },
    },
    modes: { plan: true, execute: "default" },
    skills: { harness: "claude", sigil: "/" },
    trackerLabel: AgentIssueLabel.Harness.Claude,
  },
  delta: {
    label: "Delta",
    icon: "delta",
    adapter: "delta-acp",
    bundledAgent: {
      entry: "apps/delta-acp/main.ts",
      modelVariable: "DELTA_ACP_MODEL",
      stateDirVariable: "DELTA_ACP_STATE_DIR",
    },
    // Delta starts the agent itself, with its own MCP servers.
    serverTools: false,
    cli: {
      command: "/Applications/Delta.app/Contents/MacOS/delta",
      pathVariable: "DELTA_CLI",
      authStatus: ["auth", "status"],
    },
    // Delta has no command that lists its models; a config can name any of them.
    models: { fallback: [], pattern: null },
    modes: { plan: false, execute: null },
    skills: { harness: "codex", sigil: "/" },
    trackerLabel: AgentIssueLabel.Harness.Delta,
  },
};
