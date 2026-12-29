import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { scopedConfigFile } from "./config-scope.ts";

import { z } from "zod";
import { LinearCredentialSchema, type LinearCredential } from "./linear-auth.ts";
import { readToolingSource } from "./tooling-source.ts";
import { PROVIDERS } from "./providers.ts";
import {
  PROVIDER_IDS,
  ProviderIdSchema,
  RouterProviderIdSchema,
  type ProviderId,
  type RouterProviderId,
} from "../types/runtime/provider.ts";
import { RoutingConfigSchema, type RoutingConfig } from "./routing-config.ts";

import { sshLinkSupported } from "./machines/editor-link.ts";
import { defaultInstallRoot } from "../management/paths.ts";
import {
  configureMachines,
  MachineSchema,
  type Machine,
  type MachineRecord,
} from "./machines/index.ts";

/** Linear caps webhook payloads well below this size. */
export const MAX_REQUEST_BYTES = 1_000_000;

const PositiveIntegerSchema = z.number().int().positive();
const CommandSchema = z.array(z.string().min(1)).min(1);
const ConfigIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
const RepositoryRelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value), "must be relative to the repository");
const RoutingConditionSchema = z.record(
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
);
/** What only a mention may do. */
const STARTS_ON_MENTION: string[] = ["start-thread", "start-issue"];
/** Trigger -> conditions -> skill -> delivery. Skills are repo-owned
    skill-composer skillsets; remote-agent only matches events and runs the
    compose pipeline. */
const RepositoryWorkflowSchema = z.object({
  /** Restricts the workflow to events arriving via one connection. */
  connectionId: ConfigIdSchema.optional(),
  on: z.enum(["issue.state-changed", "issue.reaction", "comment.created", "comment.reaction"]),
  /** OR of AND-groups over event fields (same semantics as connection
      repository routing). Absent = always. */
  when: z.array(RoutingConditionSchema).min(1).optional(),
  skill: z.object({
    skillset: z.string(),
    flags: z.array(z.string().min(1)).default([]),
  }).default({ skillset: "", flags: [] }),
  deliver: z.enum(["start-session", "message-session", "queue-session", "start-thread", "start-issue", "steer-session"]),
  /** Session provider; defaults to the machine's ACP provider. */
  providerId: ProviderIdSchema.optional(),
  model: z.string().min(1).optional(),
  /** start-session only: launch the session in plan mode; the server captures
      the plan on exit-plan-mode approval, writes it into the source issue's
      "## Implementation Plan" section, and (if thenState is set) transitions
      the issue. Requires the claude provider — codex has no plan mode. */
  plan: z
    .object({
      captureToIssue: z.literal(true),
      thenState: z.string().min(1).optional(),
    })
    .optional(),
});
/** One label group (Linear-style): a dimension sessions are labeled by.
    `labels` lists the allowed labels (absent = free text); `exclusive` means
    a session holds one label from the group at a time. */
const LabelGroupSchema = z.object({
  description: z.string().min(1).optional(),
  labels: z.array(z.string().min(1)).min(1).optional(),
  exclusive: z.boolean().default(true),
  routerVisible: z.boolean().default(false),
});

/** A branch template renders provider facts into the session branch:
    {branch} = provider's suggested name, {issue} = resource identifier,
    {title} = title slug. Must keep {branch} or {issue} so the identifier
    survives in the branch (session ↔ issue re-association parses it). */
const BranchTemplateSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.includes("{branch}") || value.includes("{issue}"),
    "must contain {branch} or {issue}",
  );

/** Machine-local repository entry: paths and local taste. Team-shared
    policy lives in the repository's committed .remote-agent.json. */
const RepositorySchema = z.object({
  name: z.string().min(1).optional(),
  root: z.string().min(1),
  worktreeRoot: z.string().min(1),
  /** Optional external policy/skill repository. The product needs no adoption files. */
  tooling: z.object({
    root: z.string().min(1),
    ref: z.string().min(1).default("HEAD"),
  }).optional(),
  /** Worktree directory templates, keyed by connection ("*" = default) —
      {branch} = the app's suggested branch, plus {issue}/{title}; the
      result is flattened for the filesystem. Local filesystem taste, so it
      stays machine-local where connection ids are meaningful. */
  worktreeNaming: z
    .record(z.union([z.literal("*"), ConfigIdSchema]), z.string().min(1))
    .default({ "*": "{branch}" }),
});

/** The repository's committed settings file (like .vscode/settings.json):
    policy coupled to the repo's own content — bootstrap entry point,
    skillsets, label vocabulary, branch conventions, workflows — versioned
    with the code it configures. */
export const REPO_CONFIG_FILE = ".remote-agent.config.json";

export const RepoConfigSchema = z.object({
  $schema: z.string().optional(),
  baseBranch: z.string().min(1).default("main"),
  preparation: z.enum(["command", "agent"]).default("command"),
  bootstrapCommand: CommandSchema.default(["bash", "scripts/bootstrap.sh"]),
  /** Creates and sets up the worktree instead of the server's own `git
      worktree add` and bootstrap. Run from the checkout root with the branch
      and base appended; writes the new path to $WORKTREE_RESULT_FILE. */
  worktreeCommand: CommandSchema.optional(),
  /** Paths worktreeCommand returns must be inside this folder. `~` works;
      relative paths resolve from the checkout root. */
  worktreeCommandRoot: z.string().min(1).optional(),
  /** Owner approval to remove an env worktreeCommand created once its issue is
      completed or canceled. The command runs from the checkout root with the
      branch appended; it must save unmerged work and be safe to rerun. */
  cleanupOnClose: z.object({
    command: CommandSchema,
    /** Executables the command stops itself, such as a file mount or dev
        server. They may still have the worktree open when it starts. */
    ignoreProcesses: z.array(z.string().min(1)).default([]),
  }).strict().optional(),
  /** Lets the web app open this repository's issues. Each command runs from the
      checkout root with the issue identifier appended (docs/web-app.md). */
  issues: z.object({
    /** Prints the issue's title, status and links. Changes nothing. */
    status: CommandSchema,
    /** Makes whatever the issue needs, printing its steps. Safe to rerun. */
    open: CommandSchema,
    /** Prints a link that opens the issue's app signed in, once. */
    app: CommandSchema.optional(),
  }).strict().optional(),
  /** Where the skill-composer inputs live, relative to root. */
  skillsRoot: RepositoryRelativePathSchema.default("agent-skills"),
  /** Branch naming policy keyed by portable identifiers only — committed
      files cannot reference machine-local connection ids. Keys: "*",
      "<provider>", or "<provider>:<workspace>" (the connection's workspace
      key); most specific wins. */
  branchNaming: z
    .record(
      z.string().regex(/^(\*|linear(:[a-z0-9][a-z0-9._-]*)?)$/, 'key must be "*", "linear", or "linear:<workspace>"'),
      BranchTemplateSchema,
    )
    .default({ "*": "{branch}" }),
  workflows: z.record(ConfigIdSchema, RepositoryWorkflowSchema).default({}),
  /** How comments start that the repository's own tooling posts as a user. They're never delivered to an agent. */
  toolingComments: z.array(z.string().trim().min(1)).default([]),
  /** Integration presentation of shared delivery facts; absent = no reactions. */
  conversationReactions: z.object({
    queued: z.string().trim().min(1), processing: z.string().trim().min(1),
    replied: z.string().trim().min(1), attention: z.string().trim().min(1), failed: z.string().trim().min(1),
    planUpdate: z.string().trim().min(1), codeChange: z.string().trim().min(1),
  }).partial().strict().optional(),
  /** Label groups sessions in this repository are labeled by. */
  labels: z.record(ConfigIdSchema, LabelGroupSchema).default({}),
  /** Labels stamped on every new session, keyed by group. */
  sessionDefaults: z
    .object({
      labels: z.record(ConfigIdSchema, z.array(z.string().min(1))).default({}),
    })
    .default({ labels: {} }),
}).superRefine((settings, context) => {
  if (Boolean(settings.worktreeCommand) !== Boolean(settings.worktreeCommandRoot)) {
    context.addIssue({ code: "custom", path: ["worktreeCommandRoot"], message: "worktreeCommand and worktreeCommandRoot must be set together" });
  }
  if (settings.cleanupOnClose && !settings.worktreeCommand) {
    context.addIssue({ code: "custom", path: ["cleanupOnClose"], message: "cleanupOnClose requires worktreeCommand" });
  }
  for (const [workflowId, workflow] of Object.entries(settings.workflows)) {
    const conversation = workflow.on.startsWith("comment.");
    const valid = conversation
      ? workflow.skill.skillset === "" && workflow.skill.flags.length === 0 && (workflow.on === "comment.created" ? ["queue-session", ...STARTS_ON_MENTION].includes(workflow.deliver) : workflow.deliver === "steer-session")
      : workflow.skill.skillset.trim().length > 0 && ["start-session", "message-session"].includes(workflow.deliver);
    if (!valid) context.addIssue({ code: "custom", path: ["workflows", workflowId], message: "Comment workflows deliver raw input using queue-session/start-thread/start-issue/steer-session; issue workflows require a skill and start-session/message-session" });
    if (workflow.on === "comment.reaction" && !workflow.when?.every((condition) => condition["reaction.emoji"]?.length)) {
      context.addIssue({ code: "custom", path: ["workflows", workflowId, "when"], message: "Steering requires an explicit reaction.emoji condition" });
    }
    if (STARTS_ON_MENTION.includes(workflow.deliver) && !(settings.issues && workflow.when?.every((condition) => condition["comment.mentions"]?.length))) {
      context.addIssue({ code: "custom", path: ["workflows", workflowId, "when"], message: `${workflow.deliver} needs the issues commands, and an agent's name in "comment.mentions" in every condition` });
    }
    if (workflow.plan && workflow.deliver !== "start-session") {
      context.addIssue({ code: "custom", path: ["workflows", workflowId, "plan"], message: "plan capture requires deliver: start-session" });
    }
    if (workflow.plan && workflow.providerId && !PROVIDERS[workflow.providerId].modes.plan) {
      context.addIssue({ code: "custom", path: ["workflows", workflowId, "plan"], message: `plan capture requires the claude provider (${workflow.providerId} has no plan mode)` });
    }
  }
  for (const [key, values] of Object.entries(settings.sessionDefaults.labels)) {
    const group = settings.labels[key];
    if (!group) {
      context.addIssue({ code: "custom", path: ["sessionDefaults", "labels", key], message: `unknown label group: ${key}` });
      continue;
    }
    if (group.exclusive && values.length > 1) {
      context.addIssue({ code: "custom", path: ["sessionDefaults", "labels", key], message: "an exclusive group accepts at most one default" });
    }
    if (group.labels) {
      for (const value of values) {
        if (!group.labels.includes(value)) {
          context.addIssue({ code: "custom", path: ["sessionDefaults", "labels", key], message: `label is not configured: ${value}` });
        }
      }
    }
  }
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export function parseRepoConfig(value: unknown): RepoConfig {
  return RepoConfigSchema.parse(value);
}

/** Reads <root>/.remote-agent.json; a missing file yields the defaults so
    adoption is gradual. */
export function readRepoConfig(root: string): RepoConfig {
  const file = path.join(root, REPO_CONFIG_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return parseRepoConfig({});
  }
  try {
    return parseRepoConfig(JSON.parse(raw));
  } catch (error) {
    throw new Error(
      `invalid repository config ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
/** Lets one person use the web app (apps/web), which can't hold the API key.
    Every key is required: half a sign-in must stop the server, not open it. */
const WebAppSchema = z.object({
  /** Where the web app is served. The only origin whose requests are accepted. */
  origin: z.string().refine((value) => {
    const url = URL.parse(value);
    return url?.origin === value && (url.protocol === "https:" || url.hostname === "localhost");
  }, "must be an https origin without a path, such as https://web.example.com"),
  clerk: z.object({
    /** The Clerk instance's PEM public key, so that checking a sign-in needs no network. */
    jwtKey: z.string().trim().regex(/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----$/, "must be a PEM public key"),
    /** The only Clerk user let in. */
    userId: z.string().regex(/^user_[A-Za-z0-9]+$/),
  }).strict(),
}).strict();
const WebhookSchema = z.object({
  /** Path segment of the inbound endpoint: publicUrl + /webhooks/<slug>. */
  slug: ConfigIdSchema,
  secret: z.string().min(1),
  webhookMaxAgeMs: PositiveIntegerSchema.default(60_000),
});
const RouterSchema = z
  .object({
    /** Provider that runs the session-routing prompt. */
    providerId: RouterProviderIdSchema.default("codex"),
    model: z.string().min(1).optional(),
    timeoutMs: PositiveIntegerSchema.default(30_000),
  })
  .default({ providerId: "codex", timeoutMs: 30_000 });
const EditorSchema = z.object({
  /** Display name of the editor app (e.g. "Zed"). */
  name: z.string().min(1).default("Zed"),
  /** URL scheme used for worktree deep links. */
  scheme: z.string().min(1).default("zed"),
});
const LinearConnectionSchema = z.object({
  provider: z.literal("linear"),
  name: z.string().min(1),
  apiKey: LinearCredentialSchema,
  agentUserId: z.string().min(1),
  /** What workflows call this app in `comment.mentions`. */
  agentHandle: z.string().min(1).optional(),
  /** More apps that can be mentioned, by the name workflows call them. A name in Linear belongs to one app. */
  agents: z.record(ConfigIdSchema, z.object({ apiKey: LinearCredentialSchema, agentUserId: z.string().min(1) }).strict()).default({}),
  /** Portable workspace identity (Linear workspace URL key). Committed
      repo configs reference this — never the machine-local connection id. */
  workspace: z.string().min(1).optional(),
  /** The machine that serves this connection's webhook and runs its sessions. */
  machineId: MachineSchema.optional(),
  /** Repositories this connection's sessions may work in; "*" subscribes
      every repository, present and future. An empty map disables intake. */
  repositories: z.union([
    z.literal("*"),
    z.record(
      ConfigIdSchema,
      z.object({
        when: z.array(RoutingConditionSchema).min(1).optional(),
      }),
    ),
  ]).default("*"),
  webhook: WebhookSchema.optional(),
  /** Routes this connection's incoming events to sessions. */
  router: RouterSchema,
  /** The editors worktree deep links open for this workspace's viewers. */
  editors: z.array(EditorSchema).default([{ name: "Zed", scheme: "zed" }]),
});
const ConnectionSchema = LinearConnectionSchema;
const AcpxSchema = z
  .object({
    stateDir: z.string().min(1).optional(),
    maxConcurrentTurns: PositiveIntegerSchema.optional(),
    /** Run agents in their own service, so that restarting the server doesn't stop them. */
    agentHost: z.boolean().optional(),
  })
  .default({});
// Presence enables the provider in the UI; command (optional) overrides
// the provider's default adapter.
const ProviderSettingsSchema = z.object({ command: CommandSchema.optional() }).optional();
const DeltaSettingsSchema = z
  .object({
    command: CommandSchema.optional(),
    /** The thread that issue threads get their agent and computer from, and the email its owner signs in to Delta with. */
    template: z.object({ thread: z.string().min(1), email: z.email() }).optional(),
  })
  .optional();
const ProvidersSchema = z
  .object({
    codex: ProviderSettingsSchema,
    claude: ProviderSettingsSchema,
    delta: DeltaSettingsSchema,
  } satisfies Record<ProviderId, z.ZodType>)
  .default({});

export const ServiceFileSchema = z.object({
  $schema: z.string().optional(),
  schemaVersion: z.literal(2),
  serviceName: z
    .string()
    .min(1)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  machine: z.object({
    id: MachineSchema,
    name: z.string().min(1),
    server: z.object({
      publicUrl: z.string().min(1),
      apiKey: z.string().min(1),
      listen: z.object({
        host: z.string().min(1).default("127.0.0.1"),
        port: PositiveIntegerSchema.default(9000),
      }).default({ host: "127.0.0.1", port: 9000 }),
      databaseUrl: z.string().min(1).optional(),
      acpSocketPath: z.string().min(1).optional(),
      controlSocketPath: z.string().min(1).optional(),
      webApp: WebAppSchema.optional(),
    }),
    /** How editors reach this machine over SSH (e.g. user@host). */
    sshHost: z.string().min(1).optional(),
    acpx: AcpxSchema,
    acp: z.object({
      hostId: z.string().min(1).optional(),
      providerId: ProviderIdSchema.default("codex"),
      model: z.string().min(1).optional(),
    }).default({ providerId: "codex" }),
    installation: z.object({
      root: z.string().min(1).optional(),
      gitRemote: z.string().min(1).optional(),
      branch: z.string().min(1).default("main"),
      script: z.string().min(1).optional(),
      tunnelName: z.string().min(1).optional(),
    }).default({ branch: "main" }),
    updates: z.object({
      channel: z.enum(["stable", "beta"]).default("stable"),
    }).default({ channel: "stable" }),
  }),
  providers: ProvidersSchema,
  routing: RoutingConfigSchema.optional(),
  connections: z.record(ConfigIdSchema, ConnectionSchema),
  repositories: z.record(ConfigIdSchema, RepositorySchema),
}).superRefine((file, context) => {
  if (file.routing?.ingress && file.routing.receiverOnly) context.addIssue({ code: "custom", path: ["routing"], message: "Choose ingress or receiver, not both" });
  for (const [connectionId, machineId] of Object.entries(file.routing?.connectionHosts ?? {})) {
    if (!file.connections[connectionId] || (machineId !== file.machine.id && !file.routing?.peers[machineId])) {
      context.addIssue({ code: "custom", path: ["routing", "connectionHosts", connectionId], message: "Select a configured connection and owning host" });
    }
  }
  if (file.routing?.peers[file.machine.id]) context.addIssue({ code: "custom", path: ["routing", "peers"], message: "A peer cannot have this machine's ID" });
  const repositoryIds = new Set(Object.keys(file.repositories));
  for (const [connectionId, connection] of Object.entries(file.connections)) {
    const schemes = new Set<string>();
    for (const [index, editor] of connection.editors.entries()) {
      if (schemes.has(editor.scheme)) {
        context.addIssue({ code: "custom", path: ["connections", connectionId, "editors", index, "scheme"], message: `duplicate editor scheme: ${editor.scheme}` });
      }
      schemes.add(editor.scheme);
      if (file.machine.sshHost && !sshLinkSupported(editor.scheme)) {
        context.addIssue({ code: "custom", path: ["connections", connectionId, "editors", index, "scheme"], message: `editor scheme ${editor.scheme} has no SSH link format` });
      }
    }
    if (connection.machineId !== undefined && connection.machineId !== file.machine.id) {
      context.addIssue({ code: "custom", path: ["connections", connectionId, "machineId"], message: `unknown machine: ${connection.machineId}` });
    }
    if (connection.repositories !== "*") {
      const targets = Object.keys(connection.repositories);
      for (const repositoryId of targets) {
        if (!repositoryIds.has(repositoryId)) {
          context.addIssue({ code: "custom", path: ["connections", connectionId, "repositories", repositoryId], message: `unknown repository: ${repositoryId}` });
        }
      }
    }
  }
  for (const [repositoryId, repository] of Object.entries(file.repositories)) {
    for (const connectionId of Object.keys(repository.worktreeNaming)) {
      if (connectionId !== "*" && !file.connections[connectionId]) {
        context.addIssue({ code: "custom", path: ["repositories", repositoryId, "worktreeNaming", connectionId], message: `unknown connection: ${connectionId}` });
      }
    }
  }
  const webhookSlugs = new Set<string>();
  for (const [connectionId, connection] of Object.entries(file.connections)) {
    const webhook = connection.webhook;
    if (!webhook) continue;
    if (webhookSlugs.has(webhook.slug)) {
      context.addIssue({ code: "custom", path: ["connections", connectionId, "webhook", "slug"], message: `duplicate webhook slug: ${webhook.slug}` });
    }
    webhookSlugs.add(webhook.slug);
  }
});

export type ServiceFile = z.infer<typeof ServiceFileSchema>;

export interface WorkflowConfig {
  id: string;
  /** null = events from any connection routing to this repository. */
  connectionId: string | null;
  on: "issue.state-changed" | "issue.reaction" | "comment.created" | "comment.reaction";
  when: Array<Record<string, string[]>> | null;
  skill: { skillset: string; flags: string[] };
  deliver: "start-session" | "message-session" | "queue-session" | "start-thread" | "start-issue" | "steer-session";
  providerId: ProviderId | null;
  model: string | null;
  plan: { captureToIssue: true; thenState: string | null } | null;
}

export type IssueCommands = NonNullable<RepoConfig["issues"]>;
export type WebAppConfig = z.infer<typeof WebAppSchema>;

export interface RepositoryConfig {
  id: string;
  name: string;
  root: string;
  worktreeRoot: string;
  /** `policyBlob` is the committed team-policy blob at `revision`; it is
   * absent only in hand-built fixtures. */
  tooling?: { root: string; revision: string; policyBlob?: string };
  baseBranch?: string;
  preparation?: "command" | "agent";
  bootstrapCommand: string[];
  worktreeCommand?: string[];
  worktreeCommandRoot?: string;
  cleanupOnClose?: { command: string[]; ignoreProcesses: string[] };
  issues?: IssueCommands;
  skillsRoot: string;
  /** Worktree directory template per connection id; "*" is the default. */
  worktreeNaming: Record<string, string>;
  /** Branch template per connection id; "*" is the default. */
  branchNaming: Record<string, string>;
  workflows: Readonly<Record<string, WorkflowConfig>>;
  /** Absent only in hand-built fixtures. */
  toolingComments?: string[];
  conversationReactions?: Partial<Record<"queued" | "processing" | "replied" | "attention" | "failed" | "planUpdate" | "codeChange", string>>;
  labels: Record<string, LabelGroupConfig>;
  sessionDefaults: { labels: Record<string, string[]> };
}

export interface LabelGroupConfig {
  description?: string;
  labels?: string[];
  exclusive: boolean;
  routerVisible: boolean;
}

export interface EditorConfig {
  name: string;
  scheme: string;
  connection: "local" | "ssh";
  remoteHost: string | null;
}

export interface LinearConnectionConfig {
  id: string;
  provider: "linear";
  name: string;
  apiKey: LinearCredential;
  agentUserId: string;
  agentHandle: string | null;
  /** The connection's other apps. */
  agents: Readonly<Record<string, { apiKey: LinearCredential; agentUserId: string }>>;
  /** Portable workspace identity; committed repo configs key on it. */
  workspace: string | null;
  router: { providerId: RouterProviderId; model: string | null; timeoutMs: number };
  editors: ReadonlyArray<EditorConfig>;
  /** Whose issues it has. */
  repositoryIds: readonly string[];
}

export type ConnectionConfig = LinearConnectionConfig;

export interface WebhookConfig {
  id: string;
  provider: "linear";
  connectionId: string;
  webhookSecret: string;
  webhookMaxAgeMs: number;
  repositoryRouting: Record<string, { when?: Array<Record<string, string[]>> }>;
}

export interface ServerConfig {
  routing?: RoutingConfig;
  serviceName: string;
  configFile: string;
  installRoot: string;
  hostname: string;
  port: number;
  publicUrl: string;
  databaseUrl: string;
  acpIpcPath: string;
  controlIpcPath: string;
  /** Absent: only the API key is accepted. */
  webApp?: WebAppConfig;
  webhookSecret: string;
  apiKey: string;
  linearApiKey: LinearCredential;
  agentUserId: string;
  agentHandle: string | null;
  agentTeamKey: string;
  hosts: readonly MachineRecord[];
  machine: Machine;
  editors: ReadonlyArray<EditorConfig>;
  routerProviderId: RouterProviderId;
  routerModel: string | null;
  routerTimeoutMs: number;
  acpxStateDir: string;
  maxConcurrentTurns?: number;
  agentHost?: boolean;
  /** The ones the machine config turns on. */
  providerIds: readonly ProviderId[];
  acpxAgentCommands: Partial<Record<ProviderId, string[]>>;
  /** Without it, issue threads have Delta's own agent. */
  deltaTemplate?: { thread: string; email: string };
  webhookMaxAgeMs: number;
  deployScript: string;
  deployBranch: string;
  repository: RepositoryConfig;
  endOnState: string;
  acp: {
    hostId?: string;
    providerId: ProviderId;
    model?: string;
  };
  connections: Readonly<Record<string, ConnectionConfig>>;
  webhooks: Readonly<Record<string, WebhookConfig>>;
  repositories: Readonly<Record<string, RepositoryConfig>>;
  /** Present only on an event/session-scoped view. */
  activeConnectionId: string;
  /** Present only on an inbound webhook-scoped view. */
  activeWebhookId: string;
  /** Present only on an event/session-scoped view. */
  activeRepositoryId: string;
}

function expandHome(value: string): string {
  return value === "~"
    ? homedir()
    : value.startsWith("~/")
      ? path.join(homedir(), value.slice(2))
      : value;
}

function absolute(value: string, base: string = process.cwd()): string {
  return path.resolve(base, expandHome(value));
}

export function configFilePath(): string {
  return absolute(scopedConfigFile() ?? (process.env.REMOTE_AGENT_CONFIG?.trim() || "remote-agent.config.json"));
}

export function readServiceFile(file: string = configFilePath()): ServiceFile {
  try {
    return parseServiceFile(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(
      `invalid remote-agent config ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function parseServiceFile(value: unknown): ServiceFile {
  if (
    typeof value === "object" &&
    value !== null &&
    !("schemaVersion" in value)
  ) {
    throw new Error(
      "schemaVersion 2 is required; migrate server/runtime/hosts into the singular machine object",
    );
  }
  return ServiceFileSchema.parse(value);
}

function resolveDatabaseUrl(value: string | undefined, stateRoot: string): string {
  if (!value) return `file:${path.join(stateRoot, "remote-agent.sqlite")}`;
  if (!value.startsWith("file:")) return value;
  const file = value.slice("file:".length);
  return `file:${absolute(file, stateRoot)}`;
}

export function readConfig(filePath: string = configFilePath()): ServerConfig {
  const configFile = absolute(filePath);
  const file = readServiceFile(configFile);
  const machine = file.machine.id;
  const hosts = configureMachines([{
    id: machine,
    label: file.machine.name,
    acceptsTrackerInput: true,
    default: true,
  }]);

  const installRoot = absolute(
    file.machine.installation.root ?? defaultInstallRoot(file.serviceName),
  );
  const repositories = Object.fromEntries(
    Object.entries(file.repositories).map(([id, repository]) => {
      const root = absolute(repository.root, path.dirname(configFile));
      const worktreeRoot = absolute(repository.worktreeRoot, root);
      // Team-shared policy comes from the repo's committed settings file;
      // the machine-local entry contributes only paths and local taste.
      const toolingRoot = repository.tooling
        ? absolute(repository.tooling.root, path.dirname(configFile))
        : null;
      const source = toolingRoot ? readToolingSource(toolingRoot, repository.tooling!.ref) : null;
      const settings = source ? parseRepoConfig(source.settings) : readRepoConfig(root);
      return [id, {
        id,
        name: repository.name ?? id,
        root,
        worktreeRoot,
        ...(source && toolingRoot ? { tooling: { root: toolingRoot, revision: source.revision, policyBlob: source.policyBlob } } : {}),
        baseBranch: settings.baseBranch,
        preparation: settings.preparation,
        bootstrapCommand: [...settings.bootstrapCommand],
        ...(settings.worktreeCommand && settings.worktreeCommandRoot
          ? { worktreeCommand: [...settings.worktreeCommand], worktreeCommandRoot: absolute(settings.worktreeCommandRoot, root) }
          : {}),
        ...(settings.cleanupOnClose ? { cleanupOnClose: settings.cleanupOnClose } : {}),
        ...(settings.issues ? { issues: settings.issues } : {}),
        labels: Object.fromEntries(
          Object.entries(settings.labels).map(([key, group]) => [
            key,
            {
              ...(group.description ? { description: group.description } : {}),
              ...(group.labels ? { labels: [...group.labels] } : {}),
              exclusive: group.exclusive,
              routerVisible: group.routerVisible,
            },
          ]),
        ),
        sessionDefaults: {
          labels: Object.fromEntries(
            Object.entries(settings.sessionDefaults.labels).map(([key, values]) => [
              key,
              [...values],
            ]),
          ),
        },
        skillsRoot: settings.skillsRoot,
        toolingComments: settings.toolingComments,
        conversationReactions: settings.conversationReactions,
        worktreeNaming: { ...repository.worktreeNaming },
        branchNaming: { ...settings.branchNaming },
        workflows: Object.fromEntries(
          Object.entries(settings.workflows).map(([workflowId, workflow]) => [workflowId, {
            id: workflowId,
            connectionId: workflow.connectionId ?? null,
            on: workflow.on,
            when: workflow.when
              ? workflow.when.map((condition) => Object.fromEntries(
                  Object.entries(condition).map(([key, values]) => [key, [...values]]),
                ))
              : null,
            skill: { skillset: workflow.skill.skillset, flags: [...workflow.skill.flags] },
            deliver: workflow.deliver,
            providerId: workflow.providerId ?? null,
            model: workflow.model ?? null,
            plan: workflow.plan
              ? {
                  captureToIssue: workflow.plan.captureToIssue,
                  thenState: workflow.plan.thenState ?? null,
                }
              : null,
          } satisfies WorkflowConfig]),
        ),
      } satisfies RepositoryConfig];
    }),
  );
  const connections = Object.fromEntries(
    Object.entries(file.connections).map(([id, connection]) => [id, {
      id,
      provider: "linear" as const,
      name: connection.name,
      apiKey: connection.apiKey,
      agentUserId: connection.agentUserId,
      agentHandle: connection.agentHandle ?? null,
      agents: connection.agents,
      workspace: connection.workspace ?? null,
      router: {
        providerId: connection.router.providerId,
        model: connection.router.model ?? null,
        timeoutMs: connection.router.timeoutMs,
      },
      editors: connection.editors.map((editor) => ({
        name: editor.name,
        scheme: editor.scheme,
        connection: file.machine.sshHost ? ("ssh" as const) : ("local" as const),
        remoteHost: file.machine.sshHost ?? null,
      })),
      repositoryIds: Object.keys(connection.repositories === "*" ? file.repositories : connection.repositories),
    } satisfies LinearConnectionConfig]),
  );
  // Webhooks nest inside connections in the file; the resolved view stays a
  // slug-keyed map so routing lookups are unchanged. "*" expands to every
  // repository as an unconditional target.
  const webhooks = Object.fromEntries(
    Object.entries(file.connections).flatMap(([connectionId, connection]) => {
      const webhook = connection.webhook;
      if (!webhook) return [];
      const targets = connection.repositories === "*"
        ? Object.keys(file.repositories).map((repositoryId) => [repositoryId, {}] as const)
        : Object.entries(connection.repositories).map(([repositoryId, target]) => [
            repositoryId,
            target.when
              ? {
                  when: target.when.map((condition) => Object.fromEntries(
                    Object.entries(condition).map(([key, values]) => [key, [...values]]),
                  )),
                }
              : {},
          ] as const);
      return [[webhook.slug, {
        id: webhook.slug,
        provider: connection.provider,
        connectionId,
        webhookSecret: webhook.secret,
        webhookMaxAgeMs: webhook.webhookMaxAgeMs,
        repositoryRouting: Object.fromEntries(targets),
      } satisfies WebhookConfig]];
    }),
  );
  const firstRepository = Object.values(repositories)[0];
  // A desktop-only machine can have no repositories; a task server cannot.
  if (!firstRepository) throw new Error("Add a repository before starting this machine's server");
  const firstConnection = Object.values(connections)[0];
  const firstWebhook = Object.values(webhooks)[0];

  return {
    ...(file.routing ? { routing: file.routing } : {}),
    serviceName: file.serviceName,
    configFile,
    installRoot,
    hostname: file.machine.server.listen.host,
    port: file.machine.server.listen.port,
    publicUrl: file.machine.server.publicUrl,
    databaseUrl: resolveDatabaseUrl(file.machine.server.databaseUrl, path.dirname(configFile)),
    acpIpcPath: absolute(
      file.machine.server.acpSocketPath ?? path.join(installRoot, "remote-agent.sock"),
      path.dirname(configFile),
    ),
    controlIpcPath: absolute(
      file.machine.server.controlSocketPath ?? path.join(installRoot, "control.sock"),
      path.dirname(configFile),
    ),
    ...(file.machine.server.webApp ? { webApp: file.machine.server.webApp } : {}),
    webhookSecret: firstWebhook?.webhookSecret ?? "unused",
    apiKey: file.machine.server.apiKey,
    linearApiKey: firstConnection?.apiKey ?? "unused",
    agentUserId: firstConnection?.agentUserId ?? "unused",
    agentHandle: firstConnection?.agentHandle ?? null,
    // Legacy, unmounted Agent-team projection helpers still compile against
    // this alias. It is no longer configurable or used by production routes.
    agentTeamKey: "AGENT",
    hosts,
    machine,
    editors: firstConnection?.editors ?? [],
    routerProviderId: firstConnection?.router.providerId ?? "codex",
    routerModel: firstConnection?.router.model ?? null,
    routerTimeoutMs: firstConnection?.router.timeoutMs ?? 30_000,
    acpxStateDir: absolute(file.machine.acpx.stateDir ?? path.join(installRoot, "acpx")),
    maxConcurrentTurns: file.machine.acpx.maxConcurrentTurns,
    agentHost: file.machine.acpx.agentHost,
    providerIds: PROVIDER_IDS.filter((id) => file.providers[id]),
    acpxAgentCommands: {
      ...Object.fromEntries(PROVIDER_IDS.flatMap((id) => {
        const command = file.providers[id]?.command;
        return command ? [[id, [...command]]] : [];
      })),
    },
    deltaTemplate: file.providers.delta?.template,
    webhookMaxAgeMs: firstWebhook?.webhookMaxAgeMs ?? 60_000,
    deployScript:
      file.machine.installation.script ??
      path.join(installRoot, "app", "management", "deploy.ts"),
    deployBranch: file.machine.installation.branch,
    repository: firstRepository,
    endOnState: "End",
    acp: {
      ...(file.machine.acp.hostId ? { hostId: file.machine.acp.hostId } : {}),
      providerId: file.machine.acp.providerId,
      ...(file.machine.acp.model ? { model: file.machine.acp.model } : {}),
    },
    connections,
    webhooks,
    repositories,
    activeConnectionId: firstConnection?.id ?? "",
    activeWebhookId: firstWebhook?.id ?? "",
    activeRepositoryId: firstRepository.id,
  };
}

export function getRepositoryConfig(
  config: ServerConfig,
  repositoryId: string,
): RepositoryConfig {
  const repository = config.repositories[repositoryId];
  if (!repository) throw new Error(`unknown repository: ${repositoryId}`);
  return repository;
}

export function getLinearConnection(
  config: ServerConfig,
  connectionId: string,
): LinearConnectionConfig {
  const connection = config.connections[connectionId];
  if (!connection || connection.provider !== "linear") {
    throw new Error(`unknown Linear connection: ${connectionId}`);
  }
  return connection;
}

export function getWebhookConfig(
  config: ServerConfig,
  webhookId: string,
): WebhookConfig {
  const webhook = config.webhooks[webhookId];
  if (!webhook) throw new Error(`unknown webhook: ${webhookId}`);
  return webhook;
}

function pathContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function resolveRepositoryForCwd(
  config: ServerConfig,
  cwd: string,
): RepositoryConfig {
  const absoluteCwd = path.resolve(cwd);
  const candidates = Object.values(config.repositories).flatMap((repository) => {
    const roots = [repository.root, repository.worktreeRoot, ...(repository.worktreeCommandRoot ? [repository.worktreeCommandRoot] : [])]
      .filter((root) => pathContains(root, absoluteCwd))
      .sort((a, b) => b.length - a.length);
    return roots[0] ? [{ repository, matchLength: roots[0].length }] : [];
  }).sort((a, b) => b.matchLength - a.matchLength);
  if (candidates.length === 0) {
    throw new Error(`cwd is not inside a configured repository: ${absoluteCwd}`);
  }
  if (
    candidates[1] &&
    candidates[1].matchLength === candidates[0]!.matchLength &&
    candidates[1].repository.id !== candidates[0]!.repository.id
  ) {
    throw new Error(`cwd matches multiple configured repositories: ${absoluteCwd}`);
  }
  return candidates[0]!.repository;
}

export class WebhookNotSubscribedError extends Error {}

export function routeWebhookRepository(
  config: ServerConfig,
  webhookId: string,
  attributes: Readonly<Record<string, string | readonly string[] | null | undefined>>,
): RepositoryConfig {
  const webhook = getWebhookConfig(config, webhookId);
  const matchingRepositoryIds = new Set(
    Object.entries(webhook.repositoryRouting)
      .filter(([, target]) =>
        !target.when || target.when.some((condition) =>
          Object.entries(condition).every(([key, expected]) => {
            const actual = attributes[key];
            const values: readonly string[] = Array.isArray(actual)
              ? actual
              : typeof actual === "string"
                ? [actual]
                : [];
            return values.some((value) => expected.includes(value));
          }),
        ),
      )
      .map(([repositoryId]) => repositoryId),
  );
  if (matchingRepositoryIds.size === 0) throw new WebhookNotSubscribedError(`webhook ${webhookId} did not match a repository routing rule`);
  if (matchingRepositoryIds.size > 1) throw new Error(`webhook ${webhookId} matched multiple repositories`);
  const repositoryId = [...matchingRepositoryIds][0]!;
  return getRepositoryConfig(config, repositoryId);
}

/**
 * Produces an immutable event/session-scoped view for legacy integration
 * helpers while the Agent-team projection is being removed. Every alias is
 * derived from explicit connection and repository IDs, so concurrent events
 * from different Linear workspaces cannot share credentials or workflows.
 */
export function scopeConfig(
  config: ServerConfig,
  input: { connectionId: string; repositoryId: string; webhookId?: string },
): ServerConfig {
  const connection = getLinearConnection(config, input.connectionId);
  const repository = getRepositoryConfig(config, input.repositoryId);
  return {
    ...config,
    activeConnectionId: connection.id,
    activeWebhookId: input.webhookId ?? config.activeWebhookId,
    activeRepositoryId: repository.id,
    linearApiKey: connection.apiKey,
    agentUserId: connection.agentUserId,
    agentHandle: connection.agentHandle,
    routerProviderId: connection.router.providerId,
    routerModel: connection.router.model,
    routerTimeoutMs: connection.router.timeoutMs,
    agentTeamKey: config.agentTeamKey,
    repository,
    endOnState: config.endOnState,
  };
}

/** Whether a Linear user is one of the active connection's own apps. */
export function isAgentUser(config: ServerConfig, userId: string | null | undefined): boolean {
  const connection = getLinearConnection(config, config.activeConnectionId);
  return Boolean(userId) && [config, connection, ...Object.values(connection.agents)].some(({ agentUserId }) => agentUserId === userId);
}

/** The app that `start-issue` workflows are for. It posts for the agents it starts. */
export function asBuildAgent(config: ServerConfig): ServerConfig {
  const names = Object.values(config.repository.workflows).filter(({ deliver }) => deliver === "start-issue")
    .flatMap(({ when }) => when?.flatMap((condition) => condition["comment.mentions"] ?? []) ?? []);
  const { agents } = getLinearConnection(config, config.activeConnectionId);
  const name = names.find((candidate) => Object.hasOwn(agents, candidate));
  return name ? { ...config, linearApiKey: agents[name]!.apiKey, agentUserId: agents[name]!.agentUserId, agentHandle: name } : config;
}

/** `config` with the app that posts for a session. One that works in the checkout itself was only asked to look into an issue. */
export const asSessionAgent = (config: ServerConfig, session: { cwd: string }): ServerConfig =>
  session.cwd === config.repository.root ? config : asBuildAgent(config);
