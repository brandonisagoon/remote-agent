# Multi-repository adoption

Each machine runs one Remote Agent server configured by one
`remote-agent.config.json`. That file can declare multiple repositories,
Linear connections, and inbound webhooks. Copy the committed example and keep
the credential-bearing file untracked.

## Repository-owned contract

Team-shared policy lives in the repository's committed
`.remote-agent.config.json` (schema:
[remote-agent.repo-config.schema.json](../remote-agent.repo-config.schema.json),
example: [remote-agent.repo-config.example.json](../remote-agent.repo-config.example.json)):
`bootstrapCommand`, `skillsRoot`, `branchNaming`, `workflows`, `labels`, and
`sessionDefaults` — versioned with the code they configure. A missing file
yields the schema defaults. `branchNaming` keys are portable only — `"*"`,
`"linear"`, or `"linear:<workspace>"` matching the connection's `workspace`
field; committed files never reference machine-local connection ids.

The managed repository additionally provides:

- a stable checkout at `repositories.<id>.root` (machine-local config);
- a worktree parent at `repositories.<id>.worktreeRoot` (machine-local);
- [skill-composer](https://github.com/brandonisagoon/skill-composer) as a dev
  dependency, with skillsets under `skillsRoot` (default `agent-skills/`) —
  the instructions workflows compose into sessions;
- any project-specific tools, dependencies, or authentication needed by the
  configured Codex/Claude commands.

The bootstrap command runs exactly once per worktree the server creates; a
non-zero exit fails the launch before any session exists. What it does
inside the worktree is the repository's business — the one downstream
expectation is that workflow skill composition execs the worktree's own
`node_modules/.bin/skill-composer`, so a repo using workflows must end up
with its dependencies installed.

### Creating worktrees with the repository's own command

A repository whose environments need more than one `git worktree add` can set
both of these in `.remote-agent.config.json`:

```json
{
  "worktreeCommand": ["bun", "scripts/cli.ts", "worktree", "new"],
  "worktreeCommandRoot": "~/.worktrees/my-repository"
}
```

The server runs the command from the checkout root, without a shell, as
`<command> <branch> <baseBranch>`, and allows 15 minutes. It does its own setup,
so `bootstrapCommand` is skipped. It must write the absolute worktree path to
`$WORKTREE_RESULT_FILE`. The launch fails unless that path is inside
`worktreeCommandRoot`, on the requested branch, and either shares the
checkout's Git directory or has the same `origin` URL. The base is passed as
configured, not as a pinned commit.

A task records its verified path and reuses it on retry. A failed command keeps
its last lines on the task and leaves its folder; the retry runs the command
again.

To remove these worktrees when their issue is completed or canceled, add
[`cleanupOnClose`](cleanup-on-close.md).

### Opening issues from the web app

Set `issues` to let the web app show an issue, start it and link to it with the
repository's own commands. See [the web app](web-app.md).

## Service-owned contract

Remote Agent owns:

- webhook authentication and replay protection;
- workflow trigger matching (`repositories.<id>.workflows`: an event, optional
  `when` conditions, a skillset + flags, and a delivery — `start-session`
  provisions a worktree, composes the skill, and spawns a session;
  `message-session` composes in the running session's worktree and forwards);
- worktree creation and skill composition (always the repository's own
  skill-composer binary, executed in a child process). A worktree is created
  only by a `start-session` workflow whose issue has a branch name, when
  that branch doesn't exist yet and no live session handles the issue; the
  directory is the branch name with slashes flattened to hyphens under
  `worktreeRoot`. Branch names come from the repository's
  `branchNaming` templates (committed; keyed `"*"` | `"linear"` |
  `"linear:<workspace>"`, default `{branch}`)
  rendered from provider facts — `{branch}` the provider's suggested name,
  `{issue}` the identifier, `{title}` the title, slugified; templates must keep
  `{branch}` or `{issue}`. The worktree directory comes from the repository's
  `worktreeNaming` templates (machine-local, keyed by connection, default
  `{branch}`), flattened for the filesystem. The server validates, never
  invents;
- stable runtime identity, session labels, relationships, and integration
  links in SQLite. Storage is provider-neutral: webhook receipts, session
  mirrors, and resource links all carry a `provider` column, so future
  Slack/GitHub connections reuse the same tables;
- acpx/provider execution and ACP translation for any ACP client;
- registry-backed routing and shutdown;
- conversation-thread registration: once a thread is routed to a session,
  replies in it deliver deterministically without an @mention or a router
  call. Sessions can register their own threads (and mark them as pending
  questions) via `PUT /api/sessions/:sessionId/threads`
  (and unregister via `DELETE /api/sessions/:sessionId/threads/:commentId`);
- session tools over MCP: every session gets `delegate_session` (spawn a
  child on the same issue and worktree; lineage, links, and mirror inherit
  from the parent) and `register_thread` (claim a comment thread so replies
  route here). Skills decide *when* to delegate; the server owns how. The
  tools call the local control socket, so no URL, key, or curl choreography
  is needed in skill content;
- plan capture: a `start-session` workflow with
  `plan: { captureToIssue: true, thenState? }` (claude provider only)
  launches its session in plan mode; the server persists the plan into the
  source issue's `## Implementation Plan` section on exit-plan-mode approval
  — updated in place on re-plans — and transitions the issue only after the
  write succeeded. Repository skills should not write the plan or move the
  issue themselves.

Label groups and their allowed labels live under the repository that owns
them. SQLite stores only string keys and values. The names in the example
config use an `example.*` prefix deliberately; they are examples, not built-in
Remote Agent vocabulary.

Named Linear credentials live in `connections`. Each connection owns its
machine binding, repository allowlist, and one inbound `webhook`
(slug + secret). Within `when` — both in connection repository routing and in
workflow conditions — objects are OR alternatives, keys in an object are AND
conditions, and each key's values are OR choices. Ambiguous or unmatched events
fail closed.

The singular `machine` object owns the local server, ACP sockets, storage,
SSH host for editor links, installation, and update settings. Remote Agent
does not orchestrate a fleet in this version.

## Configuration lifecycle

1. Launch the desktop app with `bun run desktop:dev`, or copy
   `remote-agent.config.example.json` to `remote-agent.config.json`.
2. Set the repository paths, credentials, machine settings, and optional acpx agent
   command overrides.
3. Run `bun run db:deploy`, then start the machine server with `bun run start`.
4. Configure your ACP client (Zed, bb, T3 Code) to run `bun run acp`; this is a stdio bridge to the
   server socket, not a second runtime.
5. Persist both the SQLite file and `acpx.stateDir` across deploys.

The desktop app and CLI operate on exactly this JSON file. The app watches the
file and surfaces external changes without overwriting an unsaved UI draft.
Its **Open in Code Editor** action opens the file directly, and the adjacent
committed JSON Schema provides field completion and validation.

No dotenv file is read. `REMOTE_AGENT_CONFIG` may point to a differently named
JSON file when required by deployment layout.
