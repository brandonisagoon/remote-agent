import { appendFileSync, existsSync, mkdirSync, rmdirSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configFilePath, readConfig, type ServerConfig } from "../lib/config.ts";
import { assertAgentHostCompatibility, prepareAgentHost, syncAgentHost } from "./agent-host.ts";
import { greetAgentHost } from "../lib/agent-host.ts";
import { findExecutable, installLayout, type InstallLayout } from "./paths.ts";
import { pauseServer, resumeServer } from "./pause.ts";
import { runOrThrow } from "./run.ts";
import { serverDefinition, serviceLabel, supervisor, type ServiceDefinition } from "./supervisor/index.ts";
import { syncTree } from "./sync-tree.ts";
import { waitForHealth } from "./provision.ts";
import { assertToolingServerCompatibility, assertToolingSnapshotRestoreSafe } from "./tooling-deployment.ts";

/** Bun-only SQLite snapshot/restore helper, always executed as an explicit
 * Bun child so bun:sqlite never enters the Electron/Node module graph. */
const SQLITE_HELPER = fileURLToPath(new URL("./sqlite-snapshot.ts", import.meta.url));
async function runSqliteHelper(context: DeployContext, args: string[]): Promise<void> {
  await context.effects.run(context.bun, ["--no-env-file", SQLITE_HELPER, ...args, String(context.databaseBusyTimeoutMs ?? 5_000)]);
}

/** Pull origin/<branch>, rebuild, migrate, restart, verify — roll back on
    failure (TS port of the retired deploy.sh).

    This restarts the very service that may have spawned it, so it must be
    safe to have its parent killed mid-run: everything before the restart is
    idempotent, and the rollback path re-runs the same steps. */

const LOCK_STALE_MS = 30 * 60_000;
/** Files that affect the standalone service; other diffs fast-forward
    without a rebuild. */
const RELEVANT_CHANGE = /^(apps\/|lib\/|management\/|types\/|patches\/|prisma\/|bin\/|scripts\/|package\.json$|bun\.lock$|tsconfig.*\.json$|prisma\.config\.ts$)/m;

export type DeployOutcome = "deployed" | "up-to-date" | "skipped" | "already-running" | "failed";

export interface DeployContext {
  config: ServerConfig;
  layout: InstallLayout;
  definition: ServiceDefinition;
  bun: string;
  branch: string;
  health: string;
  databasePath: string | null;
  snapshot: string | null | "absent";
  /** Set before requesting restart: even a failed start may admit effects. */
  serverStartedSinceSnapshot: boolean;
  /** How long a snapshot/restore waits for other connections to close
   * before refusing (default 5s). The lock, not the wait, is the proof. */
  databaseBusyTimeoutMs?: number;
  effects: DeployEffects;
  log: (line: string) => void;
}

export interface DeployEffects {
  run: typeof runOrThrow;
  sync: typeof syncTree;
  supervisor: typeof supervisor;
  health: typeof waitForHealth;
  settle: () => Promise<void>;
  pause: typeof pauseServer;
  resume: typeof resumeServer;
  greet: typeof greetAgentHost;
}
const deployEffects: DeployEffects = {
  run: runOrThrow, sync: syncTree, supervisor, health: waitForHealth,
  settle: () => new Promise(resolve => setTimeout(resolve, 2_000)),
  pause: pauseServer, resume: resumeServer, greet: greetAgentHost,
};

export async function deploy(options: { force?: boolean } = {}): Promise<DeployOutcome> {
  const config = readConfig();
  const layout = installLayout(config.installRoot);
  const bun = findExecutable("bun");
  if (!bun) throw new Error("bun was not found on PATH or in known install locations");

  mkdirSync(layout.state, { recursive: true });
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    appendFileSync(layout.deployLog, `${stamped}\n`);
    console.log(stamped);
  };

  if (!acquireLock(layout, log)) return "already-running";
  const lock = path.join(layout.state, "deploy.lock");
  // Waiting for merges and building can together take longer than a stale lock's age.
  const keepingLock = setInterval(() => {
    try { utimesSync(lock, new Date(), new Date()); } catch { /* Taken over, so there's nothing to keep. */ }
  }, 60_000);
  try {
    return await deployLocked({
      config,
      layout,
      definition: serverDefinition({
        serviceName: config.serviceName,
        appRoot: layout.app,
        configFile: configFilePath(),
        logFile: layout.serviceLog,
      }),
      bun,
      branch: config.deployBranch,
      health: `http://127.0.0.1:${config.port}/health`,
      databasePath: config.databaseUrl.startsWith("file:") ? config.databaseUrl.slice(5) : null,
      snapshot: null,
      serverStartedSinceSnapshot: false,
      effects: deployEffects,
      log,
    }, options.force ?? false);
  } finally {
    clearInterval(keepingLock);
    try {
      rmdirSync(lock);
    } catch {
      // Already released (e.g. a stale-lock takeover race); nothing to do.
    }
  }
}

/** macOS has no flock(1); mkdir is atomic on any filesystem, and works the
    same on Windows. A lock older than 30 minutes is assumed dead. */
function acquireLock(layout: InstallLayout, log: (line: string) => void): boolean {
  const lock = path.join(layout.state, "deploy.lock");
  try {
    mkdirSync(lock);
    return true;
  } catch {
    const stat = statSync(lock, { throwIfNoEntry: false });
    const age = stat ? Date.now() - stat.mtimeMs : Infinity;
    if (age > LOCK_STALE_MS) {
      log("removing stale lock");
      try {
        rmdirSync(lock);
        mkdirSync(lock);
        return true;
      } catch {
        log("lock contended, exiting");
        return false;
      }
    }
    log("deploy already running, exiting");
    return false;
  }
}

export async function deployLocked(context: DeployContext, force: boolean): Promise<DeployOutcome> {
  const { layout, branch, log } = context;
  await context.effects.run("git", ["-C", layout.repo, "fetch", "--quiet", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const previous = (await context.effects.run("git", ["-C", layout.repo, "rev-parse", "HEAD"])).trim();
  const target = (await context.effects.run("git", ["-C", layout.repo, "rev-parse", `origin/${branch}`])).trim();

  if (previous === target && !force) return "up-to-date";

  // Refuse an incompatible candidate before any reset, copy, service stop or
  // rollback attempt. A failed preflight leaves the running service alone.
  await assertToolingServerCompatibility({ databaseUrl: context.config.databaseUrl, repository: layout.repo, revision: target });
  await assertAgentHostCompatibility(context.config, { repository: layout.repo, revision: target });

  if (!force && previous !== target) {
    const changed = await context.effects.run("git", ["-C", layout.repo, "diff", "--name-only", previous, target]);
    if (!RELEVANT_CHANGE.test(changed)) {
      log(`no relevant changes (${previous} -> ${target}), fast-forwarding without rebuild`);
      await context.effects.run("git", ["-C", layout.repo, "reset", "--hard", "--quiet", target]);
      return "skipped";
    }
  }

  log(`deploying ${previous} -> ${target}`);

  const pause = () => context.effects.pause(context.config, { log });
  if (!(await pause())) {
    log("NOT DEPLOYED — a merge or cleanup is still running; try again later");
    return "failed";
  }
  const built = await tryBuild(context, target);
  // Again, because the build may have outlasted the first one.
  if (!built || !(await pause())) {
    log(`${built ? "NOT DEPLOYED, a merge or cleanup is still running" : `BUILD FAILED at ${target}`} — restoring ${previous}; the server kept running`);
    // Rebuild from the previous commit rather than only resetting the repo:
    // resetting git alone leaves the app copy populated with the new code,
    // and the supervisor would restart the service into it.
    if (!(await tryBuild(context, previous))) log("RESTORE FAILED — the server still runs the old version, but its files need a repair before it restarts");
    await context.effects.resume(context.config);
    return "failed";
  }

  if (!(await stopAndMigrate(context, target))) {
    log(`MIGRATION FAILED at ${target} — restoring ${previous}`);
    if (!(await prepareRollback(context, previous))) return "failed";
    if ((await tryBuild(context, previous)) && (await stopAndMigrate(context, previous)) && (await restartAndCheck(context))) {
      log(`restored ${previous}`);
    } else if (!(await restartAndCheck(context))) {
      log("RESTORE FAILED — service is down, manual intervention required");
    }
    return "failed";
  }

  if (await restartAndCheck(context)) {
    log(`deployed ${target} OK`);
    return "deployed";
  }

  // Roll back code and the exact pre-migration SQLite snapshot together:
  // after an intentionally destructive migration, old code cannot safely run
  // against the new schema.
  log(`HEALTH CHECK FAILED after deploying ${target} — rolling back to ${previous}`);
  if (!(await prepareRollback(context, previous))) return "failed";
  if ((await tryBuild(context, previous)) && (await stopAndMigrate(context, previous)) && (await restartAndCheck(context))) {
    log(`rolled back to ${previous} OK`);
  } else {
    log("ROLLBACK FAILED — service is down, manual intervention required");
  }
  return "failed";
}

/** Everything that can be done, and can fail, while the server is running. */
async function tryBuild(context: DeployContext, commit: string): Promise<boolean> {
  const { layout, bun, log } = context;
  const env = { REMOTE_AGENT_CONFIG: configFilePath() };
  try {
    await assertToolingServerCompatibility({ databaseUrl: context.config.databaseUrl, repository: layout.repo, revision: commit });
    await context.effects.run("git", ["-C", layout.repo, "reset", "--hard", "--quiet", commit]);
    context.effects.sync(layout.repo, layout.app);
    await context.effects.run(bun, ["install", "--silent"], { cwd: layout.app, env });
    await context.effects.run(bun, ["x", "prisma", "generate"], { cwd: layout.app, env });
    await context.effects.run(bun, ["x", "tsc", "--noEmit", "-p", "tsconfig.deploy.json"], { cwd: layout.app, env });
    await prepareAgentHost(context.config, bun, context.effects);
    return true;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** Migration runs with the service STOPPED: the running process
    holds the SQLite file open, and `migrate deploy` fails with "database is
    locked" against a live service — which once shipped new code over a
    silently failed migration while /health still returned 200. */
async function stopAndMigrate(context: DeployContext, commit: string): Promise<boolean> {
  const { layout, bun, log } = context;
  const env = { REMOTE_AGENT_CONFIG: configFilePath() };
  try {
    await context.effects.supervisor().stop(serviceLabel(context.config.serviceName));
    // The pause only gives shutdown time; the snapshot itself proves that no
    // connection remains before reading the database.
    await context.effects.settle();
    await snapshotDatabase(context, commit);
    await context.effects.run(bun, ["x", "prisma", "migrate", "deploy"], { cwd: layout.app, env });
    return true;
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function restartAndCheck(context: DeployContext): Promise<boolean> {
  // Persist in the deployment context before calling the supervisor. A thrown
  // restart or failed health response does not prove that no server ran.
  context.serverStartedSinceSnapshot = true;
  try {
    await syncAgentHost(context.config, context.bun, context.effects);
    await context.effects.supervisor().restart(context.definition);
    return await context.effects.health(context.health, 30);
  } catch (error) {
    context.log(error instanceof Error ? error.message : String(error));
    return false;
  }
}

const backupStamp = () => new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** A consistent SQLite backup (VACUUM INTO), including committed WAL frames
 * a stopped server may not have checkpointed. Refused while any connection
 * still has the database open; then migration never runs. */
async function snapshotDatabase(context: DeployContext, commit: string): Promise<void> {
  if (context.snapshot !== null) return;
  const { databasePath, layout, log } = context;
  if (!databasePath || !existsSync(databasePath)) {
    log("SQLite database not found; no pre-migration snapshot created");
    context.snapshot = "absent";
    return;
  }
  mkdirSync(layout.backups, { recursive: true });
  const snapshot = path.join(layout.backups, `remote-agent-${backupStamp()}-${commit}.sqlite`);
  await runSqliteHelper(context, ["snapshot", databasePath, snapshot]);
  context.snapshot = snapshot;
  log(`snapshotted SQLite database to ${snapshot}`);
}

/** Recovery refusals are an explicit failed deployment, never an uncaught
 * exception that hides which candidate and database were left in place. */
async function prepareRollback(context: DeployContext, previous: string): Promise<boolean> {
  try {
    await assertToolingServerCompatibility({ databaseUrl: context.config.databaseUrl, repository: context.layout.repo, revision: previous });
    await restoreDatabaseSnapshot(context);
    return true;
  } catch (error) {
    const state = context.serverStartedSinceSnapshot
      ? "a candidate server was started and may have admitted work"
      : "the service is STOPPED (stopped for migration, not restarted)";
    context.log(`ROLLBACK REFUSED — ${state}; preserving current code and database; manual coordinated recovery required: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function restoreDatabaseSnapshot(context: DeployContext): Promise<void> {
  if (context.snapshot === null || context.snapshot === "absent") return;
  const { databasePath, log } = context;
  if (!databasePath) return;
  if (context.serverStartedSinceSnapshot) await assertToolingSnapshotRestoreSafe(context.config.databaseUrl);
  await context.effects.supervisor().stop(serviceLabel(context.config.serviceName));
  await context.effects.settle();
  // The replaced database is kept, self-contained, beside the snapshot.
  const evidence = path.join(context.layout.backups, `remote-agent-${backupStamp()}-pre-restore.sqlite`);
  await runSqliteHelper(context, ["restore", databasePath, context.snapshot, evidence]);
  log(`restored SQLite database from ${context.snapshot}; previous database preserved at ${evidence}`);
}

// `bun management/deploy.ts [--force]` — invoked by the CLI/GUI update
// action and by hand.
if (import.meta.main) {
  const outcome = await deploy({ force: process.argv.includes("--force") });
  if (outcome === "failed") process.exitCode = 1;
}
