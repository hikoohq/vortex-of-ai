import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DETAIL_CODES, HOST_PREFERENCES_CHANGED_EVENT, invalidArgument, isValidPluginId, notFound, notSupported, unavailable, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { resolveHikooHome, verifyWorkspacePath } from "@hikoo-core/ai-scroll-spec";
import { configureProcessLogFile, servicePaths, setProcessLogBatching } from "@hikoo-core/ai-throne-runtime";
import {
  buildMarketInstallNavigatePayload,
  createDeepLinkIntentId,
  findDeepLinkArg,
  isHikooDeepLinkUri,
  parseMarketDeepLink,
  HIKOO_PROTOCOL_SCHEME,
  type MarketDeepLink,
} from "./deep-link.js";
import { PreferencesStore, validateWorkspaceDirectoryPatch } from "./preferences.js";
import { prepareSkyProtocol } from "./protocol.js";
import { invalidatePluginPages, type SkyThrone } from "./plugin-page.js";
import { launchSkyShell, type LaunchSkyShellOptions, type SkyShellInstance } from "./shell.js";
import { logShell, watchAppProcesses } from "./watchdog.js";

export interface SkyDesktopOptions extends Omit<LaunchSkyShellOptions, "preferences" | "userDataDir" | "hikooHome" | "avatarsDir" | "openTool" | "closeTool" | "emitMainEvent" | "throne"> {
  home?: string;
  /** Default standalone plugin ID opened instead of the main host window. */
  defaultTool?: string;
  /** Relative subdirectory under `home` for Electron `userData` (defaults to `"desktop"`). */
  userDataSubdir?: string;
  userDataDir?: string;
  argv?: readonly string[];
  onReady?: (desktop: SkyDesktop) => void | Promise<void>;
  throne: SkyThrone | (() => Promise<SkyThrone>);
  /** Set true/false to force or disable registering `hikoo://` as default protocol client (defaults to registering when packaged). */
  registerProtocol?: boolean;
  /** Internal/test override for launching a window shell instance. */
  launchShell?: typeof launchSkyShell;
}
export interface SkyDesktop {
  openTool(pluginId: string): Promise<SkyShellInstance>;
  openMain(): Promise<SkyShellInstance>;
  emitMainEvent(topic: string, payload: unknown): void;
  openDeepLink(rawUrl: string): Promise<void>;
}

function toolId(value: unknown): string {
  if (!isValidPluginId(value) || value === "app") throw invalidArgument("Expected harness or an installed plugin ID for --open.");
  return value;
}
function requestedTool(argv: readonly string[]): string | undefined {
  const i = argv.indexOf("--open");
  return i < 0 ? undefined : toolId(argv[i + 1]);
}
export function resolveDesktopUserDataDir(realHome: string, userDataSubdir?: string): string {
  const subdir = userDataSubdir?.trim() || "desktop";
  const segments = subdir.split(/[/\\]+/);
  if (isAbsolute(subdir) || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw invalidArgument("Invalid userDataSubdir.");
  }
  return join(realHome, ...segments);
}

async function desktopWorkspaceTarget(params: Record<string, unknown>, allowRoot: boolean) {
  const { path, root, relativePath, identity } = params;
  if (typeof path !== "string" || !isAbsolute(path) || typeof root !== "string" || !isAbsolute(root) ||
      typeof relativePath !== "string" || (!allowRoot && !relativePath) || typeof identity !== "string") {
    throw invalidArgument("Invalid workspace location request.");
  }
  const target = await verifyWorkspacePath(root, relativePath, identity);
  if (target.path !== path) throw invalidArgument("Workspace path mismatch.");
  return target;
}
export function resolveDesktopTarget(requested: unknown, defaultTool?: string): string {
  const fallback = defaultTool ? toolId(defaultTool) : "app";
  return requested == null ? fallback : toolId(requested);
}

/** Call once from the Electron main entry, before ready. A secondary process hands off its request and quits. */
export async function launchSkyDesktop(options: SkyDesktopOptions): Promise<SkyDesktop | undefined> {
  const electron = options.electron ?? await import("electron");
  const { app, dialog, protocol } = electron;
  if (app.isReady()) throw invalidArgument("Initialize the desktop before Electron is ready.");
  if (options.entry.mode !== "main") throw invalidArgument("The desktop requires a main window entry.");
  const defaultTarget = resolveDesktopTarget(undefined, options.defaultTool);
  const launch = options.launchShell ?? launchSkyShell;
  const argv = options.argv ?? process.argv;
  const initialTool = requestedTool(argv);
  const initialDeepLink = options.defaultTool ? undefined : findDeepLinkArg(argv);
  const background = argv.includes("--background") && !initialTool && !initialDeepLink;
  const home = resolveHikooHome(options.home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const realHome = realpathSync(home);
  const dataDir = options.userDataDir || resolveDesktopUserDataDir(realHome, options.userDataSubdir);
  const avatarsDir = join(realHome, "avatars");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(avatarsDir, { recursive: true, mode: 0o700 });
  app.setPath("userData", dataDir);
  if (!app.requestSingleInstanceLock({
    tool: initialTool ?? null,
    background,
    ...(initialDeepLink ? { deepLinkUrl: initialDeepLink } : {}),
  })) {
    app.quit();
    return;
  }
  prepareSkyProtocol(protocol);
  if (process.platform === "win32") app.setAppUserModelId(options.entry.appId);
  if (process.platform === "linux") app.setDesktopName(options.entry.appId + ".desktop");
  if (!options.defaultTool && (options.registerProtocol ?? app.isPackaged)) {
    if (process.platform === "win32") app.setAsDefaultProtocolClient(HIKOO_PROTOCOL_SCHEME, process.execPath);
    else app.setAsDefaultProtocolClient(HIKOO_PROTOCOL_SCHEME);
  }
  // Initialize logging in parallel with window startup.
  let shellLogPath: string | undefined;
  const shellLogReady = servicePaths(home).then(({ privateRoot }) => {
    shellLogPath = join(privateRoot, "logs", "shell.log");
    configureProcessLogFile(privateRoot, "shell.log");
    setProcessLogBatching(true);
    logShell("info", `desktop shell started (pid ${process.pid})`);
  }).catch((error) => console.error("[sky:desktop] Could not open the shell log:", error));
  watchAppProcesses(app);
  const hostCaller = { callerKind: "host", callerId: "host", windowKind: "host" } as const;
  const isObject = (value: unknown): value is Partial<UiPreferences> =>
    Boolean(value && typeof value === "object" && !Array.isArray(value));
  const windows = new Map<string, Promise<SkyShellInstance>>();
  const emitWindowEvent = (id: string, topic: string, payload: unknown) => {
    void windows.get(id)?.then(view => view.emitEvent(topic, payload), () => {});
  };
  const throneReady = app.whenReady().then(async () => {
    const throne = typeof options.throne === "function" ? await options.throne() : options.throne;
    const syncHostPreferences = async () => {
      try {
        const next = await throne.call("vortex.core", "secretary.delegate", { target: "host", method: "preferences.get" }, hostCaller);
        if (isObject(next)) await preferences.applyExternal(next, { replace: true });
      } catch (error) {
        console.error("[sky:desktop] Could not refresh host preferences:", error);
      }
    };
    const unsubscribe = throne.onEvent?.((topic, payload, owner) => {
      if (topic === "throne.plugin.updated") {
        const id = (payload as { pluginId?: unknown } | undefined)?.pluginId;
        invalidatePluginPages(throne, isValidPluginId(id) ? id : undefined);
      } else if (topic === "throne.reconnected") {
        logShell("info", "daemon-reconnect: throne reconnected");
        invalidatePluginPages(throne);
        void syncHostPreferences();
      } else if (topic === "throne.registry.changed") {
        invalidatePluginPages(throne);
      } else if (topic === HOST_PREFERENCES_CHANGED_EVENT && owner === undefined && isObject(payload)) {
        void preferences.applyExternal(payload, { replace: true })
          .catch(error => console.error("[sky:desktop] Could not apply host preferences:", error));
      }
    });
    const offGet = options.autostart ? throne.onRequest?.("shell.autostart.get", () => options.autostart!.get()) : undefined;
    const offSet = options.autostart ? throne.onRequest?.("shell.autostart.set", ({ enabled }) => {
      if (typeof enabled !== "boolean") throw invalidArgument("Expected an enabled boolean.");
      return options.autostart!.set(enabled);
    }) : undefined;
    const offTrash = throne.onRequest?.("shell.trashItem", async params => {
      const { path } = await desktopWorkspaceTarget(params, false);
      try { await electron.shell.trashItem(path); }
      catch { throw notSupported("System Trash rejected this item.", { code: DETAIL_CODES.TRASH_UNAVAILABLE }); }
      return { trashed: true };
    });
    const offReveal = throne.onRequest?.("shell.revealInFileManager", async params => {
      const { path, relativePath } = await desktopWorkspaceTarget(params, true);
      if (relativePath) electron.shell.showItemInFolder(path);
      else if (await electron.shell.openPath(path))
        throw notSupported("Could not open the workspace directory.", { code: DETAIL_CODES.REVEAL_UNAVAILABLE });
      return { revealed: true };
    });
    app.once("before-quit", () => { unsubscribe?.(); offGet?.(); offSet?.(); offTrash?.(); offReveal?.(); });
    await syncHostPreferences();
    return throne;
  });
  const preferences = new PreferencesStore({
    filePath: join(dataDir, "ui-preferences.json"),
    validatePatch: patch => validateWorkspaceDirectoryPatch(patch, realHome),
    writeThroughReturnsFullSnapshot: true,
    onWriteError: (error) => logShell("warn", `host preferences kept locally until the service answers: ${
      error instanceof Error ? error.message : String(error)}`),
    writeThrough: async (patch) => {
      const throne = await throneReady;
      const committed = await throne.call("vortex.core", "secretary.delegate",
        { target: "host", method: "preferences.update", params: patch }, hostCaller);
      if (!isObject(committed)) throw unavailable("Invalid host preferences response.");
      return committed;
    },
  });
  function report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    // The second-instance handler must acknowledge the caller before the user dismisses the dialog.
    void dialog.showMessageBox({ type: "error", title: options.entry.title, message })
      .catch(dialogError => console.error(message, dialogError));
  }

  let desktopReady = false;
  let deepLinkSeq = 0;
  let dispatchChain = Promise.resolve();
  const pendingLinks: Array<{ url: string; link: MarketDeepLink }> = [];
  const pendingErrors: unknown[] = [];

  async function dispatchLink(link: MarketDeepLink): Promise<void> {
    const view = await open("app");
    view.dispatchNavigate(link.tab === "installed" ? { pageId: "market", ...link }
      : buildMarketInstallNavigatePayload(link.pin, createDeepLinkIntentId(++deepLinkSeq)));
  }

  function handleDeepLink(rawUrl: string): Promise<void> {
    let link: MarketDeepLink;
    try {
      link = parseMarketDeepLink(rawUrl);
    } catch (error) {
      if (desktopReady || app.isReady()) report(error);
      else pendingErrors.push(error);
      return Promise.resolve();
    }
    if (!desktopReady) {
      // Deduplicate identical URI received via both cold-start argv and OS open-url before first flush.
      if (!pendingLinks.some((entry) => entry.url === rawUrl.trim())) {
        pendingLinks.push({ url: rawUrl.trim(), link });
      }
      return Promise.resolve();
    }
    const task = dispatchChain.then(() => dispatchLink(link));
    dispatchChain = task.catch(report);
    return task;
  }

  app.on("open-url", (event, url) => {
    if (options.defaultTool || !isHikooDeepLinkUri(url)) return;
    event.preventDefault();
    void handleDeepLink(url);
  });

  if (initialDeepLink) void handleDeepLink(initialDeepLink);

  async function create(id: string): Promise<SkyShellInstance> {
    const throne = await throneReady;
    let entry = options.entry;
    if (id === "harness") {
      entry = { mode: "standalone", builtinTarget: "harness", appId: options.entry.appId,
        title: "Harness · AI 工具", entryUrl: options.entry.entryUrl };
    } else if (id !== "app") {
      const manifest = await throne.getPluginManifest(id);
      if (!manifest?.ui || (manifest.ui.modes && !manifest.ui.modes.includes("standalone"))) {
        throw notFound("No standalone window for plugin " + id);
      }
      entry = { mode: "standalone", appId: options.entry.appId, pluginId: id,
        title: id === defaultTarget && options.defaultTool ? options.entry.title : (manifest.ui.title ?? manifest.name),
        entryUrl: "vortex://" + id + "/" };
    }
    return launch({ ...options, entry, throne, electron, preferences, userDataDir: dataDir, hikooHome: realHome, avatarsDir,
      getShellLogPath: () => shellLogPath,
      staticRootDir: id === "app" || id === "harness" ? options.staticRootDir : undefined,
      openTool: async (key) => { await open(toolId(key)); },
      closeTool: (key) => close(toolId(key)),
      emitMainEvent: (topic, payload) => emitWindowEvent("app", topic, payload),
    });
  }

  async function close(id: string): Promise<void> {
    const pending = windows.get(id);
    windows.delete(id);
    const view = await pending?.catch(() => undefined);
    await view?.close();
  }

  async function open(id: string): Promise<SkyShellInstance> {
    if (id !== "app" && id !== "harness") {
      const throne = await throneReady;
      if (!(await throne.listPlugins()).some(plugin => plugin.id === id)) {
        await close(id);
        throw unavailable("插件已停用或未安装，请前往「插件与市场 → 已安装」处理。");
      }
    }
    let pending = windows.get(id);
    if (!pending) {
      pending = create(id);
      windows.set(id, pending);
      const forget = () => { if (windows.get(id) === pending) windows.delete(id); };
      void pending.then(({ window }) => {
        if (window.isDestroyed()) forget(); else window.once("closed", forget);
      }, forget);
    }
    const view = await pending;
    if (windows.get(id) !== pending || view.window.isDestroyed()) {
      if (windows.get(id) === pending) windows.delete(id);
      throw unavailable("Window closed before it could be focused.");
    }
    if (view.window.isMinimized()) view.window.restore();
    if (process.platform === "darwin") app.focus({ steal: true });
    view.window.show();
    view.window.focus();
    if (!view.views.restoreFocus()) view.window.webContents.focus();
    return view;
  }

  app.on("second-instance", (_event, secondArgv, _cwd, data) => {
    try {
      const deepLink =
        data && typeof data === "object" && "deepLinkUrl" in data && typeof data.deepLinkUrl === "string"
          ? data.deepLinkUrl
          : findDeepLinkArg(secondArgv);
      if (!options.defaultTool && deepLink) {
        void handleDeepLink(deepLink);
        return;
      }
      if (data && typeof data === "object" && "background" in data && data.background === true) return;
      const value = data && typeof data === "object" && "tool" in data ? data.tool : requestedTool(secondArgv);
      const id = resolveDesktopTarget(value, options.defaultTool);
      void open(id).catch(report);
    } catch (error) { report(error); }
  });
  app.on("activate", () => {
    if (!windows.size) void open(defaultTarget).catch(report);
  });
  try {
    await throneReady;
    const desktop: SkyDesktop = {
      openTool: (id) => open(toolId(id)), openMain: () => open(defaultTarget),
      emitMainEvent: (topic, payload) => emitWindowEvent(defaultTarget, topic, payload),
      openDeepLink: (rawUrl) => handleDeepLink(rawUrl),
    };
    await options.onReady?.(desktop);
    if (pendingErrors.length) {
      for (const err of pendingErrors.splice(0)) report(err);
    }
    if (!background || pendingLinks.length > 0) {
      await open(pendingLinks.length > 0 && !initialTool ? "app" : (initialTool ?? defaultTarget));
    }
    desktopReady = true;
    if (pendingLinks.length > 0) {
      const queued = pendingLinks.splice(0);
      dispatchChain = dispatchChain.then(async () => {
        for (const entry of queued) {
          await dispatchLink(entry.link);
        }
      });
      dispatchChain = dispatchChain.catch(report);
      await dispatchChain;
    }
    return desktop;
  } finally {
    await shellLogReady;
  }
}
