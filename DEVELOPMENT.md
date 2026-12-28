# Development

## Architecture ownership

- `RuntimeSession.id` is the stable ID exposed to ACP clients and integrations.
- acpx owns provider startup, ACP protocol handling, transcripts, and provider
  reconnect state.
- SQLite maps that stable ID to acpx and provider session IDs. Reconnecting
  an ACP client loads the same row instead of registering another logical session.
- Linear workers launch and route sessions through the application-owned
  `AgentSessionRuntime` interface. Linear issues are resources linked to
  sessions, not a shadow session registry — the `SessionMirror` row maps a
  session to whatever provider-side object mirrors it.
- Storage vocabulary is provider-neutral (`WebhookReceipt`, `SessionMirror`,
  resource links); provider-specific names live only under
  `apps/server/integrations/<provider>/`.
- One machine server owns Prisma, acpx, and all configured repositories.
  The ACP command any client runs is a stateless stdio bridge to that server.

## Running from a checkout

```sh
cp remote-agent.config.example.json remote-agent.config.json
bun install
bun run db:deploy
bun run start        # the server
```

The CLI is runnable in place with `bun run cli -- doctor` (any subcommand).
Set `REMOTE_AGENT_CONFIG` only when the config file lives somewhere else; it
is a file locator, not a second configuration surface.

## Desktop app

```sh
bun run desktop:dev
```

Renderer changes hot-reload; main-process changes require restarting the dev
app. Production bundles: `bun run desktop:dist` (signing is env-gated — see
the release workflow).

## Web app

```sh
bun run web:dev      # http://localhost:3200
bun run web:build
```

It needs a server with a Clerk sign-in. See [docs/web-app.md](docs/web-app.md).

## Verification

```sh
bun run lint    # prisma generate + config schema + tsc
bun test
```

After changing a Prisma model or enum that `packages/shared-types` uses, run
`bun run db:generate` and commit `packages/shared-types/generated`.

After changing the config schema in `lib/config.ts`, regenerate the JSON
schema with `bun run config:schema`.

## Layout notes

- `management/` — the platform layer shared by CLI and GUI: provisioning
  (`provision.ts`), self-updating deploy with rollback (`deploy.ts`), the
  doctor checklist (`checks.ts`), and the `supervisor/` seam (launchd on
  macOS, a Task Scheduler logon task on Windows). There are no shell scripts;
  everything is TypeScript under Bun.
- `lib/skills/` — the skill-composer boundary: `check.ts` scans a
  repository's skillsets (exec + a sandboxed bun child process for the
  inventory), `compose.ts` is the `{{SKILL:...}}` token pipeline workflows
  compose sessions with.
- `apps/server/workflows/` + `apps/server/workers/product/workflow/` — trigger
  matching and the single workflow worker (start-session / message-session).
- Conventions and vocabulary live in `CLAUDE.md` / `AGENTS.md` (mirrored).
- `bin/remote-agent` (and `.cmd`) — the CLI wrappers package managers put on
  PATH.
- `Formula/` (CLI), `Casks/` (GUI), and `bucket/` (CLI + GUI) — this repo
  is its own Homebrew tap and Scoop bucket.

## Releases

Single cadence: tag `vX.Y.Z` and `.github/workflows/release.yml` runs tests,
creates the GitHub release (whose source tarball is what brew/scoop install),
builds the GUI artifacts for macOS (arm64 and x64 DMGs) and Windows (NSIS
installer), then commits the rendered formula, cask, and Scoop manifests
back to `main`. Signing (Apple Developer ID + notarization, Azure
Trusted Signing) activates automatically once the CI secrets exist; without
them the artifacts build unsigned.

Deployed installations update themselves from git via `remote-agent update`
(`management/deploy.ts`), independent of package-manager releases. Everything is built before
the server stops, and turns that were running continue on the new version.

## Design history

The migration inventory and design decisions are recorded in
[docs/acpx-migration-plan.md](docs/acpx-migration-plan.md) and the ADRs
under [docs/adr/](docs/adr/); the managed-repository contract is in
[docs/adoption.md](docs/adoption.md).
