import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { watch } from "chokidar";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";

import example from "../../../remote-agent.config.example.json";
import schema from "../../../remote-agent.config.schema.json";
import {
  readConfigDocument,
  readRepoConfigDocument,
  watchConfigDocument,
  writeConfigDocument,
  writeRepoConfigDocument,
  type RepoConfigDocument,
} from "../../../lib/config-file.ts";
import {
  checkForUpdates,
  doctor,
  installCli,
  installService,
  openInTerminal,
  installUpdate,
  restartService,
  serviceStatus,
} from "../../../management/service.ts";
import { runChecks } from "../../../management/checks.ts";
import { REPO_CONFIG_FILE } from "../../../lib/config.ts";
import { PROVIDERS } from "../../../lib/providers.ts";
import { PROVIDER_IDS, type ProviderId } from "../../../types/runtime/index.ts";
import os from "node:os";
import { scopedConfigFile } from "../../../lib/config-scope.ts";
import { checkSkills } from "../../../lib/skills/check.ts";
import { detectEditors } from "./editor-detect.ts";
import { listProviderModels } from "./provider-models.ts";
import { tunnelInfo } from "./tunnel-info.ts";
import type { DesktopApi, Keybindings, SessionSummary } from "../shared.ts";

import { DesktopHostManager } from "./hosts.ts";
import { installHostIpc } from "./host-ipc.ts";
import { closePreviewForwards } from "./preview-forward.ts";

let hosts: DesktopHostManager | null = null;
let mainWindow: BrowserWindow | null = null;
let stopWatching: (() => Promise<void>) | null = null;
let stopWatchingKeybindings: (() => Promise<void>) | null = null;
let ipcRegistered = false;

// Keep the traffic lights vertically centered in the renderer's 48px header
// (h-12), which scales with page zoom while the native buttons do not.
const HEADER_HEIGHT = 48;
const TRAFFIC_LIGHT_HEIGHT = 16;
const TRAFFIC_LIGHT_X = 16;

function trafficLightPositionForZoom(zoom: number): { x: number; y: number } {
  return {
    x: TRAFFIC_LIGHT_X * zoom,
    y: (HEADER_HEIGHT * zoom - TRAFFIC_LIGHT_HEIGHT) / 2,
  };
}

const DEFAULT_KEYBINDINGS: Keybindings = {
  "toggle-sidebar": "Mod+B",
  "back": "Mod+[",
  "forward": "Mod+]",
  "save": "Mod+S",
  "revert": "Escape",
  "toggle-secrets": "Mod+Shift+.",
  "prev-item": "Mod+Alt+ArrowUp",
  "next-item": "Mod+Alt+ArrowDown",
  // Modifier prefix: the sidebar item's number 1-9 is appended (Mod+1..Mod+9).
  "jump-item": "Mod",
  "add-repository": "Mod+O",
};

function keybindingsPath(configFile: string): string {
  return path.join(path.dirname(configFile), "keybindings.json");
}

function ensureKeybindings(file: string): void {
  if (!existsSync(file)) {
    writeFileSync(file, `${JSON.stringify(DEFAULT_KEYBINDINGS, null, 2)}\n`, { mode: 0o644 });
    return;
  }
  // Additive migration: newly introduced actions get their defaults appended
  // without touching the user's existing chords.
  const current = readKeybindings(file);
  const missing = Object.entries(DEFAULT_KEYBINDINGS).filter(([action]) => !(action in current));
  if (missing.length > 0) {
    writeFileSync(file, `${JSON.stringify({ ...current, ...Object.fromEntries(missing) }, null, 2)}\n`, { mode: 0o644 });
  }
}

function readKeybindings(file: string): Keybindings {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => typeof value === "string" && value.length > 0),
    ) as Keybindings;
  } catch {
    return {};
  }
}

/** Repository roots from the on-disk app config: ~ expanded, relative
    resolved against the config directory — matching lib/config resolution. */
function repositoryRoots(configFile = desktopConfigPath()): Record<string, string> {
  const document = readConfigDocument(configFile);
  if (!document.valid) return {};
  const roots: Record<string, string> = {};
  for (const [id, repository] of Object.entries(document.value.repositories)) {
    const configuredRoot = repository.tooling?.root ?? repository.root;
    const raw = configuredRoot.startsWith("~")
      ? path.join(os.homedir(), configuredRoot.slice(1))
      : configuredRoot;
    roots[id] = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(configFile), raw);
  }
  return roots;
}

function readRepoConfigDocuments(file = desktopConfigPath()): Record<string, RepoConfigDocument & { root: string }> {
  return Object.fromEntries(
    Object.entries(repositoryRoots(file)).map(([id, root]) => [
      id,
      { ...readRepoConfigDocument(root), root },
    ]),
  );
}

function watchLocalConfigs(): () => Promise<void> {
  const stops = hosts!.list().hosts.filter((host) => host.kind === "local").map((host) => {
    const file = host.configPath ?? desktopConfigPath();
    let repoWatcher: ReturnType<typeof watch> | null = null;
    const rewatchRepos = () => {
      void repoWatcher?.close();
      const push = () => mainWindow?.webContents.send("repo-configs:changed", host.id, readRepoConfigDocuments(file));
      repoWatcher = watch(Object.values(repositoryRoots(file)).map((root) => path.join(root, REPO_CONFIG_FILE)), {
        ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 20 },
      });
      repoWatcher.on("all", push);
      push();
    };
    const stop = watchConfigDocument(file, (document) => {
      mainWindow?.webContents.send("config:changed", host.id, document);
      rewatchRepos();
    });
    rewatchRepos();
    return async () => { await stop(); await repoWatcher?.close(); };
  });
  return async () => { await Promise.all(stops.map((stop) => stop())); };
}

function desktopConfigPath(): string {
  const scoped = scopedConfigFile();
  if (scoped) return scoped;
  const explicit = process.env.REMOTE_AGENT_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  const development = path.resolve(process.cwd(), "remote-agent.config.json");
  if (!app.isPackaged && existsSync(development)) return development;
  return path.join(app.getPath("userData"), "remote-agent.config.json");
}

function ensureConfig(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const schemaFile = path.join(path.dirname(file), "remote-agent.config.schema.json");
  if (!existsSync(schemaFile)) {
    writeFileSync(schemaFile, `${JSON.stringify(schema, null, 2)}\n`, { mode: 0o644 });
  }
  if (!existsSync(file)) {
    writeFileSync(file, `${JSON.stringify(example, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
}

async function listSessions(repositoryId?: string): Promise<SessionSummary[]> {
  const document = readConfigDocument(desktopConfigPath());
  if (!document.valid) throw new Error(document.error);
  const { host, port } = document.value.machine.server.listen;
  const query = new URLSearchParams({ includeClosed: "true" });
  if (repositoryId) query.set("repositoryId", repositoryId);
  const response = await fetch(`http://${host}:${port}/api/sessions?${query}`, {
    headers: { authorization: `Bearer ${document.value.machine.server.apiKey}` },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`session API returned ${response.status}`);
  const body = await response.json() as { sessions: Array<Record<string, any>> };
  return body.sessions.map((session) => ({
    id: String(session.id),
    repositoryId: String(session.repositoryId),
    machineId: String(session.machineId),
    name: typeof session.name === "string" ? session.name : null,
    status: String(session.status),
    role: typeof session.role === "string" ? session.role : null,
    agentCommand: String(session.agentCommand),
    cwd: String(session.cwd),
    worktreePath: typeof session.worktreePath === "string" ? session.worktreePath : null,
    updatedAt: String(session.updatedAt),
    labels: Array.isArray(session.labels) ? session.labels : [],
    resourceLinks: Array.isArray(session.resourceLinks) ? session.resourceLinks : [],
  }));
}

function registerIpc(file: string): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown>();
  const handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown) => handlers.set(channel, listener);
  handle("config:get", () => readConfigDocument(desktopConfigPath()));
  handle("config:save", (_event, input: { expectedRevision: string; value: unknown }) =>
    writeConfigDocument({ file: desktopConfigPath(), ...input }));
  handle("config:open-in-editor", async () => {
    const error = await shell.openPath(desktopConfigPath());
    return error || null;
  });
  handle("config:reveal", () => shell.showItemInFolder(desktopConfigPath()));
  handle("keybindings:get", () => readKeybindings(keybindingsPath(file)));
  handle("tunnel:info", (_event, name: string) => tunnelInfo(name));
  handle("provider:models", (_event, providerId: ProviderId) => {
    const document = readConfigDocument(desktopConfigPath());
    const agents = document.valid ? document.value.providers : {};
    return listProviderModels(providerId, agents);
  });
  ipcMain.on("window:sync-traffic-lights", (event) => {
    if (process.platform !== "darwin") return;
    const window = BrowserWindow.fromWebContents(event.sender);
    window?.setWindowButtonPosition(trafficLightPositionForZoom(event.sender.getZoomFactor()));
  });
  handle("keybindings:open-in-editor", async () => {
    const error = await shell.openPath(keybindingsPath(file));
    return error || null;
  });
  handle("sessions:list", (_event, repositoryId?: string) => listSessions(repositoryId));
  const actions: Record<string, () => Promise<unknown>> = {
    status: serviceStatus,
    doctor,
    install: installService,
    "install-cli": installCli,
    "check-update": checkForUpdates,
    update: installUpdate,
    restart: restartService,
  };
  handle("repository:pick", async () => {
    const result = await dialog.showOpenDialog({
      title: "Add Repository",
      buttonLabel: "Add Repository",
      properties: ["openDirectory"],
    });
    const root = result.filePaths[0];
    if (result.canceled || !root) return null;
    if (!existsSync(path.join(root, ".git"))) return { error: "not-a-repository" as const };
    return { repository: { root, name: path.basename(root) } };
  });
  handle("config:path", () => desktopConfigPath());
  handle("management:checks", () => runChecks());
  handle("editors:detect", () => detectEditors());
  handle("fs:pick-folder", async (_event, title: string, defaultPath?: string) => {
    const result = await dialog.showOpenDialog({
      title,
      buttonLabel: "Select",
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle("fs:pick-file", async (_event, title: string, defaultPath?: string) => {
    const result = await dialog.showOpenDialog({
      title,
      buttonLabel: "Select",
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openFile", "showHiddenFiles"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle("skills:pick-root", async (_event, defaultPath: string) => {
    const result = await dialog.showOpenDialog({
      title: "Select Skills Root",
      buttonLabel: "Select",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle("skills:check", (_event, root: string, skillsRoot: string) => checkSkills(root, skillsRoot));
  handle("repo-configs:get", () => readRepoConfigDocuments());
  handle("repo-config:save", (_event, input: { id: string; expectedRevision: string; value: unknown }) => {
    const root = repositoryRoots()[input.id];
    if (!root) throw new Error(`unknown repository: ${input.id}`);
    return writeRepoConfigDocument({ root, expectedRevision: input.expectedRevision, value: input.value });
  });
  handle("shell:open-path", (_event, target: string) => shell.openPath(target));
  handle("shell:open-with", (_event, appPath: string, target: string) =>
    new Promise<void>((resolve, reject) => {
      execFile("open", ["-a", appPath, target], (error) => (error ? reject(error) : resolve()));
    }));
  handle("management:open-terminal", (_event, commandLine: string) => openInTerminal(commandLine));
  handle("management:run", (_event, action: keyof typeof actions) => {
    const run = actions[action];
    if (!run) throw new Error(`unknown management action: ${action}`);
    return run();
  });
  installHostIpc(hosts!, handlers, file);
}

async function createWindow(): Promise<void> {
  const file = desktopConfigPath();
  ensureConfig(file);
  hosts ??= new DesktopHostManager(path.join(app.getPath("userData"), "desktop-hosts.json"));
  process.env.REMOTE_AGENT_CONFIG = file;
  registerIpc(file);

  await stopWatching?.();
  await stopWatchingKeybindings?.();

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 920,
    minWidth: 1040,
    minHeight: 700,
    titleBarStyle: "hidden",
    trafficLightPosition: trafficLightPositionForZoom(1),
    // Native sidebar translucency: an NSVisualEffectView behind the window;
    // the renderer keeps the sidebar region transparent so it shows through.
    vibrancy: "sidebar",
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Renderer links (target=_blank) open in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const destination = new URL(url);
    if (destination.protocol === "http:" && ["localhost", "127.0.0.1"].includes(destination.hostname)) {
      const preview = new BrowserWindow({ width: 1180, height: 820, title: "Preview", webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
      preview.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      void preview.loadURL(url);
    } else if (destination.protocol === "codex:" && destination.hostname === "new" && destination.searchParams.has("prompt")) {
      void shell.openExternal(url);
    } else if (["https:", "zed:", "vscode:", "cursor:"].includes(destination.protocol)) void shell.openExternal(url);
    return { action: "deny" };
  });

  stopWatching = watchLocalConfigs();

  const bindingsFile = keybindingsPath(file);
  ensureKeybindings(bindingsFile);
  buildApplicationMenu(bindingsFile);
  const keybindingsWatcher = watch(bindingsFile, { ignoreInitial: true });
  keybindingsWatcher.on("all", () => {
    mainWindow?.webContents.send("keybindings:changed", readKeybindings(bindingsFile));
    buildApplicationMenu(bindingsFile);
  });
  stopWatchingKeybindings = () => keybindingsWatcher.close();

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    await mainWindow.loadFile(path.join(import.meta.dirname, "../renderer/index.html"));
  }
}

app.setName(process.env.REMOTE_AGENT_DESKTOP_NAME ?? (app.isPackaged ? app.getName() : "Remote Agent"));
if (process.env.REMOTE_AGENT_DESKTOP_HOME) app.setPath("userData", process.env.REMOTE_AGENT_DESKTOP_HOME);

/** Mirrors the sidebar's add controls in the macOS File menu. Accelerators
    come from keybindings.json so the menu stays in sync with in-app hotkeys. */
function buildApplicationMenu(bindingsFile: string): void {
  const bindings = readKeybindings(bindingsFile);
  const send = (payload: unknown) => mainWindow?.webContents.send("menu:action", payload);
  const accelerator = (chord: string | undefined) => chord?.replace("Mod", "CmdOrCtrl");
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        {
          label: "Add Repository…",
          accelerator: accelerator(bindings["add-repository"]) ?? "CmdOrCtrl+O",
          click: () => send({ action: "add-repository" }),
        },
        {
          label: "Add Connection",
          submenu: [
            { label: "Linear", click: () => send({ action: "add-connection" }) },
            { label: "Slack", enabled: false },
            { label: "GitHub", enabled: false },
          ],
        },
        {
          label: "Add Provider",
          submenu: PROVIDER_IDS.map((providerId) => ({
            label: PROVIDERS[providerId].label, click: () => send({ action: "add-provider", providerId }),
          })),
        },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
}

app.whenReady().then(async () => {
  // Dev runs the stock Electron binary; give the Dock our name and icon.
  // (The packaged app gets both from the bundle.)
  if (!app.isPackaged && process.platform === "darwin") {
    try {
      app.dock?.setIcon(path.join(app.getAppPath(), "build", "icon.png"));
    } catch {
      // Icon is cosmetic; never block startup on it.
    }
  }
  await createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  hosts?.close();
  closePreviewForwards();
  void stopWatching?.();
  void stopWatchingKeybindings?.();
});
