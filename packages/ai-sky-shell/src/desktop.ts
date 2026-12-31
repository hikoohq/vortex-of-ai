import { execFile } from "node:child_process";
import { constants as fsConstants, mkdirSync, realpathSync } from "node:fs";
import { access, lstat, open as openFile, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { busy, DETAIL_CODES, HOST_PREFERENCES_CHANGED_EVENT, RUNTIME_ACTIVITY_CHANGED_EVENT, forbidden, invalidArgument,
  isUnsafeSystemOpenTarget, isValidPluginId, notFound, notSupported, parseExternalHttpUrl, resolveSystemLocale, unavailable,
  type PluginHotUpdateBlockReason, type RuntimeActivityStatus } from "@hikoo-core/ai-law-contracts";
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
import { extractMacosAppBundlePath } from "./macos-app-location.js";
import { PreferencesStore, validateWorkspaceDirectoryPatch } from "./preferences.js";
import { prepareSkyProtocol } from "./protocol.js";
import { invalidatePluginPages, type SkyThrone } from "./plugin-page.js";
import {
  createNativeNotifications, launchSkyShell, SECRETARY_REPLY_COMPLETED_EVENT, SECRETARY_REPLY_EVENT_OWNER,
  type LaunchSkyShellOptions, type SkyShellInstance,
} from "./shell.js";
import { secretaryReplyNotice } from "./standalone-host-routing.js";
import { compareSemver, installMacosDmgUpdate, isValidFullSemver, sweepMacosUpdateStaging, verifyMacosUpdateBundle } from "./update-service.js";
import { logShell, watchAppProcesses } from "./watchdog.js";
import { PowerSaveController } from "./power-save-controller.js";
import { RuntimeSwitcher } from "./runtime-switcher.js";

const execFileAsync = promisify(execFile);
export const VERSION_HANDOFF_FLAG = "--hikoo-version-handoff";

export interface SkyDesktopOptions extends Omit<LaunchSkyShellOptions,
  "preferences" | "userDataDir" | "hikooHome" | "avatarsDir" | "openTool" | "closeTool" | "emitMainEvent" |
  "navigateHost" | "focusHostTerminal" | "throne" | "desktopRoutesSecretaryReplies" | "runtime" |
  "openRuntimeWindow" | "runtimeWindowId" | "installAndRestart" | "quitForInstaller" |
  "getExtraPluginUiActivity" | "onExtraPluginUiActivityChange" | "reportStandaloneUiActivity"> {
  home?: string;
  /** Default standalone plugin ID opened instead of the main host window. */
  defaultTool?: string;
  /** Relative subdirectory under `home` for Electron `userData` (defaults to `"desktop"`). */
  userDataSubdir?: string;
  userDataDir?: string;
  argv?: readonly string[];
  onReady?: (desktop: SkyDesktop) => void | Promise<void>;
  onMainWindow?: (window: SkyShellInstance["window"]) => void;
  throne: SkyThrone | (() => Promise<SkyThrone>);
  /** Set true/false to force or disable registering `hikoo://` as default protocol client (defaults to registering when packaged). */
  registerProtocol?: boolean;
  /** Internal/test override for launching a window shell instance. */
  launchShell?: typeof launchSkyShell;
  /** Internal/test override for relaunching a validated second instance. */
  handoffToNewerInstance?: (execPath: string, args: string[]) => void | Promise<void>;
  /** Lets the old background service drain before the new desktop connects. */
  finishVersionHandoff?: () => Promise<void>;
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

async function desktopLocalFileTarget(params: Record<string, unknown>): Promise<string> {
  const { path, dev, ino } = params;
  if (typeof path !== "string" || !isAbsolute(path) || typeof dev !== "string" || typeof ino !== "string")
    throw invalidArgument("Invalid local file location request.");
  const stat = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink() || String(stat.dev) !== dev || String(stat.ino) !== ino)
    throw forbidden("The local file changed before the desktop action.");
  return path;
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
  const appVersion = options.appVersion ?? app.getVersion();
  const lockData = {
    tool: initialTool ?? null,
    background,
    appVersion,
    execPath: process.execPath,
    ...(initialDeepLink ? { deepLinkUrl: initialDeepLink } : {}),
  };
  if (!app.requestSingleInstanceLock(lockData)) {
    app.quit();
    return;
  }
  prepareSkyProtocol(protocol);
  if (process.platform === "win32") app.setAppUserModelId(options.entry.appId);
  if (process.platform === "linux") app.setDesktopName(options.entry.appId + ".desktop");
  if (!options.defaultTool && process.env.HIKOO_DISABLE_PROTOCOL_REGISTRATION !== "1" && (options.registerProtocol ?? app.isPackaged)) {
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
  const isObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === "object" && !Array.isArray(value));
  const currentBundle = process.platform === "darwin" && app.isPackaged
    ? extractMacosAppBundlePath(process.execPath) : undefined;
  if (currentBundle) void sweepMacosUpdateStaging(currentBundle)
    .catch(error => logShell("warn", `could not remove the previous app update: ${String(error)}`));
  const relaunchArgs = [...argv.slice(1).filter(arg => !["--background", VERSION_HANDOFF_FLAG].includes(arg) && !arg.startsWith("-psn_")),
    VERSION_HANDOFF_FLAG];
  function quitAfterHandoff() {
    setImmediate(() => app.quit());
  }
  let handingOff = false;
  let applyingUpdate = false;
  async function finishVersionHandoff() {
    try { await options.finishVersionHandoff?.(); }
    catch (error) { logShell("warn", `could not stop the previous background service: ${String(error)}`); }
  }
  async function launchAfterUnlock(launchNext: () => void | Promise<void>) {
    if (handingOff) throw busy("Hikoo 正在交接到新版应用。");
    handingOff = true;
    app.releaseSingleInstanceLock();
    try {
      await launchNext();
    } catch {
      handingOff = false;
      if (!app.requestSingleInstanceLock(lockData)) quitAfterHandoff();
      throw unavailable("无法启动新版 Hikoo。");
    }
    await finishVersionHandoff();
  }
  const openMacosBundle = async (bundle: string, args: string[]) => {
    await execFileAsync("/usr/bin/open", ["-n", bundle, ...(args.length ? ["--args", ...args] : [])], { timeout: 15_000 });
  };
  async function tryNewerInstance(data: unknown): Promise<boolean> {
    if (applyingUpdate || !isObject(data) || typeof data.appVersion !== "string" || !isValidFullSemver(data.appVersion) ||
        !isValidFullSemver(appVersion) || compareSemver(appVersion, data.appVersion) >= 0 ||
        typeof data.execPath !== "string" || !isAbsolute(data.execPath)) return false;
    const execPath = await realpath(data.execPath).catch(() => undefined);
    if (!execPath) return false;
    const bundle = extractMacosAppBundlePath(execPath);
    try {
      if (!(await stat(execPath)).isFile()) return false;
      await access(execPath, fsConstants.X_OK);
      if (process.platform === "darwin" && app.isPackaged) {
        if (!currentBundle || !bundle ||
          await verifyMacosUpdateBundle(bundle, options.entry.appId, data.appVersion) !== execPath) return false;
      } else {
        // Without a verified bundle, only relaunch the executable from this installation.
        if (execPath !== await realpath(process.execPath)) return false;
        if (app.isPackaged) {
          const { version } = JSON.parse(await readFile(join(app.getAppPath(), "package.json"), "utf8"));
          if (typeof version !== "string" || !isValidFullSemver(version) || compareSemver(version, data.appVersion) !== 0) return false;
        } else if (!options.handoffToNewerInstance) return false;
      }
    } catch {
      return false;
    }
    const args = initialDeepLink || typeof data.deepLinkUrl !== "string" || !isHikooDeepLinkUri(data.deepLinkUrl)
      ? relaunchArgs : [...relaunchArgs, data.deepLinkUrl];
    await launchAfterUnlock(() => {
      if (options.handoffToNewerInstance) return options.handoffToNewerInstance(execPath, args);
      if (bundle && currentBundle) return openMacosBundle(bundle, args);
      app.relaunch({ execPath, args });
    });
    quitAfterHandoff();
    return true;
  }
  const windows = new Map<string, Promise<SkyShellInstance>>();
  const nodeRuntimes = new Set<RuntimeSwitcher>();
  const isNodeWindow = (id: string) => id.startsWith("node:");
  let mainWindow: SkyShellInstance | undefined;
  let runtime: RuntimeSwitcher | undefined;
  const nativeNotifications = createNativeNotifications(electron.Notification);
  const localSecretaryReplyWindow = () => windows.has("app") && (runtime?.target.hostId ?? "local") === "local" ? "app" : "node:local";
  const deliverSecretaryReply = (payload: unknown) => {
    const id = localSecretaryReplyWindow();
    const pending = windows.get(id);
    if (pending) {
      const onWindowChanged = () => {
        if (localSecretaryReplyWindow() !== id || windows.get(id) !== pending) deliverSecretaryReply(payload);
      };
      void pending.then(view => {
        if (localSecretaryReplyWindow() === id && windows.get(id) === pending && !view.window.isDestroyed())
          view.emitEvent(SECRETARY_REPLY_COMPLETED_EVENT, payload, SECRETARY_REPLY_EVENT_OWNER);
        else onWindowChanged();
      }, onWindowChanged).catch(error => logShell("warn", "Could not deliver the secretary completion: " + String(error)));
      return;
    }
    if (windows.has("app")) return;
    const prefs = preferences.get();
    if (prefs.secretaryCompleteNotification === false && prefs.secretaryCompleteSound === false) return;
    const notice = secretaryReplyNotice(payload, prefs);
    if (!notice) return;
    if (prefs.secretaryCompleteNotification === false) {
      electron.shell?.beep?.();
      return;
    }
    const { title, body, navigate } = notice;
    nativeNotifications.show({ title, body, silent: prefs.secretaryCompleteSound === false }, () => {
      void open("app").then(view => view.dispatchNavigate(navigate))
        .catch(error => logShell("warn", "Could not open the secretary conversation: " + String(error)));
    });
  };
  const emitWindowEvent = (id: string, topic: string, payload: unknown) => {
    void windows.get(id)?.then(view => view.emitEvent(topic, payload), () => {});
  };
  const throneReady = app.whenReady().then(async () => {
    const defaultLocale = resolveSystemLocale(app.getPreferredSystemLanguages?.()[0] || app.getLocale?.());
    await preferences.setDefaultLocale(defaultLocale);
    const throne = typeof options.throne === "function" ? await options.throne() : options.throne;
    if (!options.defaultTool) {
      runtime = new RuntimeSwitcher({
        userDataDir: dataDir, hikooHome: realHome, local: throne, localPreferences: preferences,
        powerSaveBlocker: Boolean(electron.powerSaveBlocker),
        beforeSwitch: () => {
          mainWindow?.resetRuntime?.();
          for (const id of windows.keys()) if (id !== "app" && !isNodeWindow(id)) void close(id);
        },
      });
    }
    const power = electron.powerSaveBlocker ? new PowerSaveController({
      blocker: electron.powerSaveBlocker,
      logger: { warn: (message, error) => logShell("warn", message + " " + String(error)) },
    }) : undefined;
    const refreshPower = () => power?.refresh(async () => {
      const status = await throne.call("vortex.core", "activity.status", {}, hostCaller) as RuntimeActivityStatus;
      return status.hasActiveWork === true;
    });
    power?.setEnabled(preferences.get().preventSleepWhileRunning === true);
    const offPowerPreferences = power && preferences.subscribe(prefs => power.setEnabled(prefs.preventSleepWhileRunning === true));
    const syncHostPreferences = async () => {
      try {
        const snapshot = await throne.call("vortex.core", "secretary.delegate", {
          target: "host", method: "preferences.get", params: { defaultLocale, withSavedFile: true },
        }, hostCaller);
        if (isObject(snapshot) && snapshot.hasSavedFile === true && isObject(snapshot.preferences)) {
          await preferences.applyExternal(snapshot.preferences, { replace: true, saved: true });
        }
      } catch (error) {
        console.error("[sky:desktop] Could not refresh host preferences:", error);
      }
    };
    const unsubscribe = throne.onEvent?.((topic, payload, owner) => {
      if (topic === SECRETARY_REPLY_COMPLETED_EVENT) {
        if (!options.defaultTool && owner === SECRETARY_REPLY_EVENT_OWNER) deliverSecretaryReply(payload);
      } else if (topic === "throne.plugin.updated") {
        const id = (payload as { pluginId?: unknown } | undefined)?.pluginId;
        invalidatePluginPages(throne, isValidPluginId(id) ? id : undefined);
      } else if (topic === "throne.reconnected") {
        logShell("info", "daemon-reconnect: throne reconnected");
        invalidatePluginPages(throne);
        void syncHostPreferences();
        void refreshPower();
      } else if (topic === RUNTIME_ACTIVITY_CHANGED_EVENT && owner === undefined) {
        power?.setActiveWork((payload as RuntimeActivityStatus | undefined)?.hasActiveWork === true);
      } else if (topic === "daemon.quitting") {
        power?.setActiveWork(false);
      } else if (topic === "throne.registry.changed") {
        invalidatePluginPages(throne);
      } else if (topic === HOST_PREFERENCES_CHANGED_EVENT && owner === undefined && isObject(payload)) {
        void preferences.applyExternal(payload, { replace: true, saved: true })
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
      if (params.suppressOpen === true) return { revealed: true };
      if (relativePath) electron.shell.showItemInFolder(path);
      else if (await electron.shell.openPath(path))
        throw notSupported("Could not open the workspace directory.", { code: DETAIL_CODES.REVEAL_UNAVAILABLE });
      return { revealed: true };
    });
    const openPath = async (params: Record<string, unknown>, workspace: boolean) => {
      const { dev, ino, suppressOpen } = params;
      let appPath: string | undefined;
      if (params.chooseApp === true) {
        const unavailable = () => notSupported("Application selection is unavailable.", { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE });
        if (process.platform !== "darwin") throw unavailable();
        const choice = await dialog.showOpenDialog({
          defaultPath: "/Applications", properties: ["openFile"], filters: [{ name: "Applications", extensions: ["app"] }],
        }).catch(() => { throw unavailable(); });
        if (choice.canceled) return { opened: false, canceled: true };
        appPath = choice.filePaths[0];
        if (!appPath?.toLowerCase().endsWith(".app")) throw unavailable();
      }
      const target = workspace ? await desktopWorkspaceTarget(params, false) : undefined;
      if (target && !target.info.isFile()) throw forbidden("Only regular workspace files are supported.");
      const path = target?.path ?? await desktopLocalFileTarget(params);
      const file = await openFile(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
        .catch(() => { throw forbidden("The local file changed before the desktop action."); });
      try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile() || String(info.dev) !== dev || String(info.ino) !== ino)
          throw forbidden("The local file changed before the desktop action.");
        const header = Buffer.alloc(16);
        let length = 0;
        while (length < header.length) {
          const { bytesRead } = await file.read(header, length, header.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (isUnsafeSystemOpenTarget(path, header.subarray(0, length)))
          throw forbidden("Opening an executable file or script is blocked.", { code: DETAIL_CODES.UNSAFE_OPEN_BLOCKED });
        if (suppressOpen !== true) {
          const error = appPath
            ? await execFileAsync("/usr/bin/open", ["-a", appPath, path]).then(() => "", () => "open failed")
            : await electron.shell.openPath(path).catch(() => "openPath failed");
          if (error) throw notSupported("Could not open the file.", { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE });
        }
        return { opened: true };
      } finally {
        await file.close();
      }
    };
    const offOpenWorkspaceFile = throne.onRequest?.("shell.openWorkspaceFile", params => openPath(params, true));
    const offOpenLocalFile = throne.onRequest?.("shell.openLocalFile", params => openPath(params, false));
    const offRevealLocalFile = throne.onRequest?.("shell.revealLocalFile", async params => {
      const path = await desktopLocalFileTarget(params);
      if (params.suppressOpen !== true) {
        try { electron.shell.showItemInFolder(path); }
        catch { throw notSupported("Could not reveal the local file.", { code: DETAIL_CODES.REVEAL_UNAVAILABLE }); }
      }
      return { revealed: true };
    });
    const offFeedback = options.defaultTool ? undefined : throne.onRequest?.("shell.feedback.submit", params => {
      if (!mainWindow?.submitSecretaryFeedback || mainWindow.window.isDestroyed())
        throw unavailable("主壳窗口当前未打开，无法提交反馈。");
      return mainWindow.submitSecretaryFeedback(params);
    });
    const offOpenExternal = options.defaultTool ? undefined : throne.onRequest?.("shell.openExternal", async params => {
      if (Object.keys(params ?? {}).some(key => key !== "url")) throw invalidArgument("Expected only a URL.");
      const url = parseExternalHttpUrl(params?.url);
      await electron.shell.openExternal(url);
      return { opened: true, url };
    });
    app.once("before-quit", () => {
      for (const node of nodeRuntimes) node.dispose();
      runtime?.dispose(); offPowerPreferences?.(); power?.dispose();
      unsubscribe?.(); offGet?.(); offSet?.(); offTrash?.(); offReveal?.(); offFeedback?.(); offOpenExternal?.();
      offOpenWorkspaceFile?.(); offOpenLocalFile?.(); offRevealLocalFile?.();
      nativeNotifications.dispose();
    });
    void refreshPower();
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
        { target: "host", method: "preferences.update", params: { ...patch, defaultLocale: preferences.get().locale } }, hostCaller);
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
    await view.dispatchNavigate(link.tab === "installed" ? { pageId: "market", ...link }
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

  const standaloneActivity = new Map<number, {
    pluginId: string;
    keepAlive: boolean;
    modalOpen: boolean;
    blockingModalOpen: boolean;
  }>();
  const standaloneActivityListeners = new Set<(pluginId?: string) => void>();
  const getStandalonePluginUiActivity = (targetPluginId: string): { idle: boolean; reasons: PluginHotUpdateBlockReason[] } => {
    const reasons = new Set<PluginHotUpdateBlockReason>();
    for (const entry of standaloneActivity.values()) {
      if (entry.pluginId !== targetPluginId) continue;
      if (entry.keepAlive) reasons.add("dirty-view");
      if (entry.modalOpen || entry.blockingModalOpen) reasons.add("modal-open");
    }
    return { idle: reasons.size === 0, reasons: [...reasons] };
  };
  const reportStandaloneUiActivity = (
    webContentsId: number,
    state: { pluginId: string; keepAlive: boolean; modalOpen: boolean; blockingModalOpen: boolean } | null,
  ) => {
    const prev = standaloneActivity.get(webContentsId);
    if (!state) {
      if (!prev) return;
      standaloneActivity.delete(webContentsId);
      for (const listener of standaloneActivityListeners) listener(prev.pluginId);
      return;
    }
    if (
      prev &&
      prev.pluginId === state.pluginId &&
      prev.keepAlive === state.keepAlive &&
      prev.modalOpen === state.modalOpen &&
      prev.blockingModalOpen === state.blockingModalOpen
    ) {
      return;
    }
    standaloneActivity.set(webContentsId, state);
    for (const listener of standaloneActivityListeners) listener(state.pluginId);
  };

  async function create(id: string): Promise<SkyShellInstance> {
    const throne = await throneReady;
    let entry = options.entry;
    let windowRuntime = id === "app" ? runtime : undefined;
    let nodeWindow: SkyShellInstance | undefined;
    const runtimeWindowId = isNodeWindow(id) ? id.slice("node:".length) : undefined;
    if (runtimeWindowId !== undefined) {
      if (!runtime) throw notSupported("Opening a runtime window requires the desktop host.");
      const target = await runtime.describeTarget(runtimeWindowId);
      entry = { ...entry, title: "Hikoo · " + target.hostAlias };
      windowRuntime = runtime.forWindow(runtimeWindowId, () => nodeWindow?.resetRuntime?.());
      nodeRuntimes.add(windowRuntime);
    } else if (id === "harness") {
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
    const disposeNode = () => {
      if (windowRuntime && nodeRuntimes.delete(windowRuntime)) windowRuntime.dispose();
    };
    try {
      const view = await launch({ ...options, entry, throne: windowRuntime?.throne ?? throne,
        runtime: windowRuntime, runtimeWindowId, electron, preferences, userDataDir: dataDir, hikooHome: realHome, avatarsDir,
        desktopRoutesSecretaryReplies: id === "app" || runtimeWindowId === "local",
        shouldReceiveSecretaryReply: () => {
          const source = windowRuntime?.target;
          if (source?.kind !== "remote") return true;
          if (mainWindow && !mainWindow.window.isDestroyed() && runtime?.target.hostId === source.hostId) return id === "app";
          const childId = "node:" + source.hostId;
          return id === (windows.has(childId) ? childId : "app");
        },
        openRuntimeWindow: async target => { await open("node:" + target); return true; },
        getShellLogPath: () => shellLogPath,
        staticRootDir: id === "app" || id === "harness" || isNodeWindow(id) ? options.staticRootDir : undefined,
        openTool: async (key) => { await open(toolId(key)); },
        closeTool: (key) => close(toolId(key)),
        emitMainEvent: (topic, payload) => emitWindowEvent("app", topic, payload),
        ...(id === "app" ? {
          getExtraPluginUiActivity: getStandalonePluginUiActivity,
          onExtraPluginUiActivityChange: (listener: (pluginId?: string) => void) => {
            standaloneActivityListeners.add(listener);
            return () => { standaloneActivityListeners.delete(listener); };
          },
        } : id !== "harness" && !isNodeWindow(id) ? {
          reportStandaloneUiActivity,
        } : {}),
        ...(!options.defaultTool && id !== "app" && {
          navigateHost: async (payload, evaluationOverlay) => (await open("app")).dispatchNavigate(payload, evaluationOverlay),
          focusHostTerminal: async (terminalId) => { (await open("app")).dispatchFocusTerminal(terminalId); },
        }),
        ...(currentBundle && { installAndRestart: async (installer, release) => {
          if (applyingUpdate || handingOff) throw busy("Hikoo 正在处理更新。");
          applyingUpdate = true;
          try {
            const installed = await installMacosDmgUpdate(installer, currentBundle, options.entry.appId, release.version,
              (bundle) => launchAfterUnlock(() => openMacosBundle(bundle, relaunchArgs)));
            if (installed) quitAfterHandoff();
            return installed;
          } finally {
            applyingUpdate = false;
          }
        } }),
        quitForInstaller: async () => {
          handingOff = true;
          app.releaseSingleInstanceLock();
          await finishVersionHandoff();
          quitAfterHandoff();
        },
      });
      if (runtimeWindowId !== undefined) {
        nodeWindow = view;
        if (view.window.isDestroyed()) disposeNode();
        else view.window.once("closed", disposeNode);
      }
      return view;
    } catch (error) {
      disposeNode();
      throw error;
    }
  }

  async function close(id: string): Promise<void> {
    const pending = windows.get(id);
    windows.delete(id);
    if (id === "app") mainWindow = undefined;
    const view = await pending?.catch(() => undefined);
    await view?.close();
  }

  async function open(id: string): Promise<SkyShellInstance> {
    if (id !== "app" && !isNodeWindow(id) && runtime?.target.kind === "remote")
      throw notSupported("Standalone windows require the local runtime.");
    if (id !== "app" && id !== "harness" && !isNodeWindow(id)) {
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
      const forget = () => {
        if (windows.get(id) !== pending) return;
        windows.delete(id);
        if (id === "app") mainWindow = undefined;
      };
      void pending.then(view => {
        if (view.window.isDestroyed()) forget();
        else {
          if (id === "app" && windows.get(id) === pending) {
            mainWindow = view;
            options.onMainWindow?.(view.window);
          }
          view.window.once("closed", forget);
        }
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
    const handle = async () => {
      if (handingOff || await tryNewerInstance(data)) return;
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
    };
    void handle().catch(report);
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
