<!-- SYNC NOTE: CLAUDE.md (read by Claude Code) and AGENTS.md (read by Codex) are manually maintained mirrors.
     When editing either file, apply the same change to the other. -->

# Remote Agent

Control plane that turns Linear activity into durable coding-agent sessions,
executed by acpx (Codex / Claude Code) in isolated git worktrees. One repo,
three artifacts on a single release cadence: the CLI (`apps/cli/`), the server
(`apps/server/server.ts`), and the Electron desktop app (`apps/desktop/`). This repo is
its own Homebrew tap (`Formula/`) and Scoop bucket (`bucket/`).

## Architecture

- **Server** (Hono + Bun, port from config) — webhooks, session router,
  workflow engine, acpx sessions, own Prisma/SQLite store. Reads config once
  at boot; runs from the deployed copy under the install root, supervised by
  launchd (macOS) / a Task Scheduler logon task (Windows).
- **Agent host** (`apps/host/agent-host.ts`) — runs the agents through acpx and owns
  acpx's saved sessions. `transports/acpx/session-runtime.ts` decides what may run and
  keeps the records. They only talk through `AgentHost` (`types/runtime/agent-host.ts`), and
  everything that crosses it must survive JSON. They share a process unless
  `machine.acpx.agentHost` is on (macOS only, off by default). Then the host is its own service
  (`apps/host/main.ts`, `<label>.host`) that the server reaches over `hosts/<id>/host.sock`
  (`transports/agent-host/client.ts`), and turns go on while the server restarts or crashes.
  The host keeps a turn's events until the server has saved its end. A server that starts
  during a turn gets all of them again, so whatever an event changes must be safe to repeat.
  Questions for a client that's away wait 10 minutes for it to come back.
  After an update there can be several hosts, each with its own copy of the app. New work goes to
  the one that `hosts/current` names. `transports/agent-host/hosts.ts` moves each session there once its
  turn is over, then removes the old host. A host takes a session in `owners.sqlite`
  (`apps/host/session-owners.ts`) before it starts the agent, so no session has two.
- **Desktop app** (electron-vite + React + Tailwind v4 + vanilla shadcn) — a
  pure control plane editing the config JSON. TanStack Router (hash history,
  code-based routes in `apps/desktop/renderer/src/router.tsx`) + TanStack
  Query (`@renderer/lib/queries/`; NO TanStack DB). Saves are explicit: draft state
  over host-qualified `['config', hostId]` queries, sonner save/revert — never save per keystroke. The sidebar lists all hosts together with machine badges;
  machine links open details, never select a global host. Server, Providers and
  Connections are tabs inside each machine page; the sidebar lists Machines and
  Repositories only. Routes, requests and draft controllers retain their owner
  across navigation.
- **CLI** (`remote-agent`) — thin commander skin over `management/`.
- **`apps/delta-acp`** — standalone ACP agent that runs sessions as Delta threads
  through the Delta CLI. Usable by any ACP client; it imports nothing from the
  server. See `apps/delta-acp/README.md`. The server runs it as the `delta` provider and
  saves each session's thread as a resource link (`services/delta/threads.ts`).
  `POST /api/sessions/link` (`services/sessions/link.ts`) makes a Delta thread that's already running an
  issue's session, without starting an agent. The first comment resumes it; closing leaves the thread as it is.
  `services/delta/thread-watcher.ts` watches each open session's thread. A turn started by typing in the Delta app keeps
  the session `active`, is journaled with a `delta-app:` request ID, and has its final reply posted on the issue. It's
  never ours to stop or continue. Turns started by another agent, or by no message, are ignored.
- **`management/`** — the platform layer shared by CLI and GUI:
  provisioning, self-updating deploy with rollback, the doctor checklist
  (`checks.ts` — single source for CLI doctor AND the GUI status tables),
  the `supervisor/` seam, and `tunnel.ts` (`remote-agent tunnel`: login →
  create → route DNS → run cloudflared as a second supervised service
  `<label>.tunnel` → verify publicUrl; every step idempotent; doctor rows
  `tunnel-login`/`tunnel`/`tunnel-dns`/`tunnel-service`/`public-url`).
  **No shell scripts** — everything is TypeScript.
- **`lib/skills/`** — skill-composer boundary. The product or configured
  external tooling repository owns skill-composer; we always **exec** its copy (or a bun child
  process for the inventory shim), never import repo-owned config in-process.
- **Thread registry** (`apps/server/services/sessions/threads.ts`) — conversation
  threads live in `RuntimeSessionResourceLink` (`comment-thread`, relationship
  `thread`/`question`): registered threads deliver without a mention or a
  router call; `question` threads frame the next human reply as the answer.
  `read_source_issue` and `ask_question` use the session's linked issue and
  server-held credential. `RuntimeQuestion` persists a client-assigned comment
  UUID before delivery; retries reuse it and preserve an already-answered thread.
- **Comment delivery** (`services/sessions/source-messages.ts`, `message-controls.ts`) —
  ordinary comments use durable `RuntimeSourceMessage` origins and the existing
  inbox; turn binding precedes tool execution. `read_reply_context` and
  `reply_to_source` validate the prompt's source ID against the executing turn.
  Reply UUIDs reconcile publication; explicit replies suppress automatic duplicates.
  Repository `comment.created`/`comment.reaction` workflows select `queue-session`/
  `steer-session` without skill composition; `conversationReactions` maps lifecycle
  facts to integration presentation. Mentioning one of the connection's
  apps starts a thread on an issue without a session (`start-thread`, `services/issues/thread.ts`) or has the issue
  built (`start-issue`, `buildIssue`). Post through `asSessionAgent`, so that the right app answers. Native steering is
  capability-gated: acpx 0.13.2 reports unsupported and keeps the normal queue.
  See `docs/comment-delivery.md`; source verification is separate from live rollout.
- **Linear catch-up** (`apps/server/integrations/linear/catch-up.ts`) — on
  start and every 10 minutes, reads issues and comments changed since the
  webhook's `LinearSyncCursor` and passes missed ones to the webhook handlers
  (through placement on an ingress host; never on a receiver). The position
  moves only after a complete run. `WebhookReceipt.changeKey`/`changedAt`
  identify the change itself, so a webhook and catch-up never both act on it.
  The first run starts from now. Status changes come from issue history, which
  supplies the previous state and actor; reactions are not caught up.
  After rolling back to a version without it, delete the `LinearSyncCursor` rows,
  or the next update replays everything since.
- **Source attachments** (`apps/server/services/sessions/source-attachments.ts`) —
  `download_source_attachment` validates membership in the linked issue,
  comments or attachments and uses that connection's server-held credential.
  Only the exact HTTPS Linear uploads origin receives authentication; redirects
  are refused, app-token 401s renew once and downloads are capped at 50 MiB.
  Completed files are private session-cache inputs outside the product worktree.
  Tooling recovery policy belongs in the external skills and uses the existing
  supervised Codex delegate/inbox flow, not a second session orchestrator.
- **Source-issue updates** (`apps/server/services/sessions/issue-updates.ts`) —
  `publish_issue_update` is primary-only and bound to the session's source issue.
  `RuntimeIssueUpdate` persists the request, upload receipts and comment UUID.
  Evidence uploads/attachments and the routed comment precede the state change;
  `expectedState` guards against stale owner changes. Completed receipts replay
  without rewriting later states. Status policy lives in the tooling skills;
  selecting a completed-type state never closes the session or its preview.
- **Plan capture** (`apps/server/services/sessions/plan-capture.ts`) — a
  workflow with `plan: { captureToIssue, thenState? }` launches its session
  in plan mode (`RuntimeSession.workflowId` records provenance); the acpx
  `onPermissionRequest` hook intercepts the exit-plan-mode approval (tool
  kind `switch_mode` + `rawInput.plan`), writes the plan into the source
  issue's `## Implementation Plan` section (spliced in place), transitions
  the issue to `thenState` only after the write succeeds, then defers to
  approve-all. Failures log and defer — never block the turn. Claude only.
- **Editor bridge** (`apps/server/acp/`) — `bun run acp` pipes ACP between an
  editor and the server's socket. `ReconnectingServer` reconnects when the server
  restarts and sends cut-off requests again. A resent prompt says which updates it
  already has (`_meta.remoteAgentReceived`), and `TurnFollower` sends only the
  rest, including the turn a restart continued it with. That relies on update IDs
  being `<turn ID>:<place in the turn>`.
- **Session tools + control socket** (`apps/server/mcp/`,
  `apps/server/control-socket.ts`) — every session's harness spawns the
  `remote-agent` stdio MCP server (registered via acpx `mcpServers`); it
  exposes `delegate_session`, `inspect_delegates`, `instruct_delegate` and
  `register_thread`, calling the same Hono
  routes over `controlIpcPath` (`createApp({ trustLocal: true })`, socket
  mode 0600, no bearer). Identity comes from `REMOTE_AGENT_SESSION_ID` /
  `REMOTE_AGENT_SOCKET`, injected into every session's env by
  `sessionEnvironment`. The tools wait for a server that is restarting and repeat
  the call, so every write they make must be safe to repeat: it sets a value
  or carries a `requestKey`. `delegateSession` copies the parent's non-thread
  resource links, sets `spawned-by`, role `delegate`, lifecycle `one-shot`.
  Opt-in `notifyParent` workers are persistent and use the durable inbox
  for initial instructions, follow-ups and terminal results to the parent.
  The lifecycle journal reconciles result delivery after restart.
- **Interrupted turns** (`apps/server/services/sessions/interrupted-turns.ts`) —
  a restart or crash that cuts off a turn leaves an `InterruptedTurn`. The next
  server sends that session one "check, then carry on" message before anything
  queued, never the original again. Two crashes in a row stop it with a comment.
  Owner pause and closure win. A Delta turn isn't cut off: `/reattach` collects its answer.
  With an agent host, only the host stopping cuts off a turn. If the host accepted a turn whose
  agent never got the message, it's sent again with a new turn ID (`currentAttempt`), because
  the host answers a repeated ID from what it saved. The host saves each running agent's processes
  (`apps/host/session-owners.ts`), and the session waits until a killed host's are gone.
- **Updates** (`management/deploy.ts`) pause new turns (`management/pause.ts`), wait
  for merges and cleanups only, build while the other turns run, and restart.
  An agent asks for one with `request_update`, which returns straight away.
  With an agent host there's nothing to wait for, unless it's being turned off. `management/agent-host.ts`
  installs or removes it to match the config. If the host's code changed (`agentHostVersion`), it installs a new
  host next to the old one while the server still runs, and the update fails if that doesn't answer. When you change the
  messages in `lib/agent-host.ts`, add a version to `lib/agent-host-protocol.json` and keep the server speaking the one
  before it, for hosts that are finishing turns. After it's turned off, the server continues its open turns.
- **Issues in the web app** (`apps/server/services/issues/`, `docs/web-app.md`) —
  `/api/issues` runs the repository's own `issues.status`, `open` and `app`
  commands. The repository sets an issue up and says what an agent is told;
  `agent.ts` owns the Delta thread, its session and sending that prompt once.
  With `providers.delta.template`, `services/delta/template.ts` starts the thread from another one to get its agent and runner.
  Every option takes that one path. An `open` runs in its own process group and outlives the server:
  `IssueOpening` has its process ID and start time, and its output is read from
  files. Never add it to what `stopRepositoryCommands` stops. These are the only
  routes that accept a browser's Clerk sign-in (`middleware/web-app.ts`). Every
  other route takes the API key only, and a test checks each one.
- **Workflows** (`repositories.<id>.workflows`) — trigger (`on` +
  `when` conditions + optional `connectionId`) → skill (skillset + flags) →
  delivery (`start-session` | `message-session`). Matched in the webhook
  handlers (`apps/server/workflows/match.ts`), executed by the single workflow
  worker (`apps/server/workers/product/workflow/`), which composes
  `{{SKILL:skillset+flags}}` tokens via `composeForPrompt` inside the
  session's worktree. A start workflow after plan capture continues the sole
  idle primary with the configured provider/model and its original task,
  worktree and tooling pin. A durable inbox preparation reservation blocks
  follow-ups until setup commits with the workflow change and execution
  prompt; duplicate reactions cannot enqueue a second implementation.
  Fresh launches, plan continuation and native resume share one prompt
  construction (`launch-intent.ts`): intent comes only from the configured
  workflow, its own trigger and a configured-owner (`linear.userId`) actor
  with the original event time. Unverified execution, a closed source or a
  newer state starts nothing. Old restrictions count as history only within
  the skill's scope and when the description document revision predates the
  trigger and the full comment timeline was read; newer owner comments are
  quoted. Issue-wide activity timestamps never date description text. The
  durable prompt records the content revision and hash, without attributing
  agent-written filing notes to the owner. Unavailable evidence receives one
  bounded reread before dispatch and is reported as a read failure rather than
  a request to repeat implementation approval. Issue text is always
  fenced task data. Persisted pause/closure always wins. A later owner
  delivery retries a launch that failed before dispatch on its original task.

## Layout

- `apps/server` (Hono entry, routes, middleware, ACP, services,
  integrations, workers, workflows, transports, Prisma), `apps/desktop`,
  `apps/cli` — the three artifacts, plus the standalone `apps/delta-acp` and
  `apps/web`, a Vite app on Vercel. The shared kernel at the repo root is
  deliberately small: `lib/` (config, skills, machines), `management/`,
  `types/` (+ `generated/`, `test-support/` as tooling).
- The desktop app, CLI, delta-acp and `apps/host` may import only `lib/`, `management/`, and
  `types/` — enforced by `test/contracts/app-boundaries.test.ts`.
  Everything under `apps/server` is server-only, except its contracts.
- `apps/server`, `apps/web` and `packages/*` are Bun workspaces. Packages that only the server needs go in
  `apps/server/package.json`, because the root's end up in the desktop app.
  `bunfig.toml` keeps installs hoisted. `apps/web` has its own `tsconfig.json`,
  so a mistake in it can't stop a server deploy.

## Vocabulary (enforced across JSON, code, and UI)

- **provider** (codex | claude | delta) — never "harness". The list is
  `types/runtime/provider.ts`; every difference between providers is an entry in
  `lib/providers.ts`, not an `if`. Frozen carve-outs:
  skill-composer's own `harnesses` API; the `harness` JSON field key in the
  `/api/launches` and `/api/session-events` request bodies (wire contracts
  with repo hooks — internal identifiers around them still say provider);
  the "Harness session ID" description row and `Harness /` Linear labels
  (provider-side data formats).
- **label groups / labels** — `repositories.<id>.labels` +
  `sessionDefaults.labels`; `exclusive` (not cardinality), `routerVisible`.
  The Prisma `tags` rows are the one storage-internal exception, mapped to
  `labels` at every seam.
- **WebhookReceipt / SessionMirror** — provider-neutral storage: a receipt
  records one inbound delivery (`provider`, `deliveryId`, `resourceId` +
  `commentId` — container + threadable item); a session mirror is the
  provider-side object mirroring a session (Linear agent issue today).
  `WorkerRun.targetResourceId` names delivery targets. Provider-specific
  vocabulary (AgentIssue, Linear webhook shapes) belongs inside
  `apps/server/integrations/<provider>/` — documented exceptions: the
  agent-issue mirror lifecycle (`apps/server/services/sessions/lifecycle/
  agent-issue/`, `types/sessions/agent-issue.ts`) and the resolved-config
  `linearApiKey`/`agentTeamKey` accessors, both pending the multi-provider
  work; the `"Harness session ID"` string in
  agent-issue descriptions is Linear-side data format, not code vocabulary.
- **connection** owns machineId, repository allowlist, one webhook, router,
  editors. **machine** is physical (server, sockets, sshHost, installation).
- IDs are opaque (`wh-xxxx`, `repo-xxxx`); fields referencing them end in
  `Id`; maps are keyed by ID.

## Conventions

- Types follow Cubic's chain, from the database to the client. So far only the
  issue routes do; new routes must.
  1. The Prisma model and its enums are the source. `bun run db:generate` turns
     the models listed in `prisma/scripts/generate.ts` into Zod schemas in
     `packages/shared-types/generated`. They're committed, and `bun run lint`
     fails if they're out of date. Never edit them.
  2. `packages/shared-types/<entity>/index.ts` has one independent type per
     entity, with ISO strings for dates, built on the generated schemas. Import
     it from the package root.
  3. Services return Prisma's types. The route turns them into the shared ones,
     and answers with flat siblings (`{ issue, opening, links }`), never nested.
  4. A `*.contract.ts` file beside the route holds its parameter and response
     schemas, made of shared types. It imports only Zod, shared types and other
     contracts, and is exported through `apps/server/contracts.ts`. The route
     parses its input with it, and the client parses the answer with the same
     schema in a `hooks/api/<entity>` hook. Write no types by hand on the client.
- Kebab-case file names. Explicit named exports in barrels, no `export *`.
- Worktree seam: the server owns git (`worktree add`, path flattening). The
  configured remote base (for example `origin/staging`) is fetched before a
  new task pins its base commit; fetch failure blocks launch. Retries reuse
  the recorded commit and never pull or reset an existing task's worktree.
  Explicit commits and local branch bases retain their configured meaning. The
  default command preparation runs bootstrap once and fails on nonzero exit.
  Agent preparation starts in the created target worktree and reports actual
  readiness separately. External tooling is pinned to a committed revision;
  its policy and skills do not require product adoption files. A repository with
  `worktreeCommand` creates and sets up its own worktree instead; the server only
  verifies the returned path (`services/launches/worktree-command.ts`). Its
  opt-in `cleanupOnClose` runs the repository's delete command once the issue
  closes (`services/tasks/cleanup-on-close.ts`, `docs/cleanup-on-close.md`). The repository owns the branch convention
  (`branchNaming` templates keyed by connection, rendered from
  provider-supplied facts).
- Zod v4 schemas in `lib/config.ts` are the single config source; the UI
  mirrors the JSON shape exactly — when one changes, both change. TWO config
  files per repository: the app config's `repositories.<id>` holds machine
  truth (paths, worktree naming); the repo's committed
  `.remote-agent.config.json` (`RepoConfigSchema`, read at boot from the
  checkout root) holds team policy (bootstrap, skillsRoot, branchNaming,
  workflows, labels). BOTH are first-class watched config documents in the
  desktop app — one draft/dirty/save flow (`app-root.tsx` composite draft;
  `config-file.ts` document API); repo-config saves land in the repo's
  working tree for the user to commit. Committed `branchNaming` keys are
  portable only:
  `"*"` | `"linear"` | `"linear:<workspace>"` (connections carry an optional
  `workspace` identity); resolution is most-specific-first.
- Share libraries within TypeScript; **exec across real boundaries** (repo
  scripts, skill-composer, launchctl/schtasks, cloudflared).
- The GUI never does privileged or account-bound work: buttons open Terminal
  with a prefilled command (`openInTerminal`) — the sudo/brew/cloudflared
  runs in the user's own shell.
- UI patterns: settings pages are accordions of `SettingsSection` +
  `SettingsCard`; tables use `-mx-4` bleed, fixed column widths, h-14 rows,
  hover-revealed row actions, status = `StatusDot`, adds via a macOS System
  Settings-style footer bar (+). Page-specific components colocate under
  `pages/<page>/`.

## Working on this repo

- A product worktree/editor link is navigation and evidence, not delegation to
  this coordinating chat. For status requests, inspect the existing task and
  session read-only. Route implementation corrections to its owning primary;
  do not edit the linked product worktree or start another writer without an
  explicit assignment. Attribute results to the actual task, session and host.

- **Restart matrix**: renderer (`apps/desktop/renderer/`) hot-reloads;
  `apps/desktop/main/`, `lib/`, `management/` need a full
  `bun run desktop:dev` restart; server changes need a server restart.
  Never kill the user's running dev app — tell them what needs restarting.
- **TWO live configs on the dev machine**: the server's
  `~/Library/Application Support/remote-agent/remote-agent.config.json` AND
  the dev desktop app's userData copy at
  `~/Library/Application Support/Remote Agent/remote-agent.config.json`.
  Every schema migration must be applied to both (plus
  `remote-agent.config.example.json`), and the regenerated schema
  (`bun run config:schema`) copied next to both.
- **Verification loop**: `bunx tsc --noEmit && bun test && bun run
  desktop:build`. For `apps/web`: `bunx tsc --noEmit -p apps/web && bun run web:build`. CLI tsc is authoritative; editor diagnostics are often
  stale.
- **Test seams**: `test-support/fake-acpx.ts` (+ `withAcpxCli`) for the
  router, `test-support/fake-skill-composer.ts` via
  `REMOTE_AGENT_SKILL_COMPOSER` for composition, `test-support/config.ts`
  for resolved-config fixtures. Contract tests in `test/contracts/` pin
  deploy/skills invariants.
- Import cycles: webhook handlers import the dispatcher, which loads the
  worker registry **lazily** — don't add static imports from workers back
  into broad service barrels without checking the cycle.
