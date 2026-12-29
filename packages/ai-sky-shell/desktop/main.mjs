import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

if (process.argv.includes("--throne-service")) {
  await import(new URL("../node_modules/@hikoo-core/ai-throne-runtime/dist/service-entry.mjs", import.meta.url).href);
} else {
  const { resolveHikooHome } = await import("@hikoo-core/ai-scroll-spec");
  const { isVortexError } = await import("@hikoo-core/ai-law-contracts");
  const { servicePaths, ThroneClient } = await import("@hikoo-core/ai-throne-runtime");
  const { bundledPluginsDirectory, ensureMacLoginShellPath, writeJsonAtomic } = await import("@hikoo-core/ai-tide-core");
  await ensureMacLoginShellPath();
  const {
    DesktopAutostart,
    dismissRelocatePrompt,
    formatMacosRelocateError,
    inspectDaemonProtocol,
    inspectMacosAppLocation,
    isRelocatePromptDismissed,
    launchSkyDesktop,
    readDaemonLockIdentity,
    recoverIncompatibleDaemon,
    relocateMacosAppToFamilyDir,
    shutdownDaemonAndManagedService,
    VERSION_HANDOFF_FLAG,
    waitForDaemonRestartExit,
  } = await import("../dist/index.js");
  const { createTrayBook, TRAY_BOOK_FRAMES } = await import("../dist/tray-book.js");
  const index = process.argv.indexOf("--hikoo-home"), privateArg = process.argv.indexOf("--hikoo-private-home");
  if (privateArg >= 0 && process.argv[privateArg + 1]) process.env.HIKOO_PRIVATE_HOME = process.argv[privateArg + 1];
  const root = resolveHikooHome(index < 0 ? undefined : process.argv[index + 1]);
  const bundled = bundledPluginsDirectory(fileURLToPath(import.meta.url));
  if (bundled && !process.env.HIKOO_BUNDLED_PLUGINS_DIR) process.env.HIKOO_BUNDLED_PLUGINS_DIR = bundled;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = realpathSync(root);
  const electron = await import("electron");
  const { app, Menu, Tray, nativeImage, dialog, shell } = electron;
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  const smokeReadyFile = process.env.HIKOO_SMOKE_READY_FILE;
  const isolated = Boolean(smokeReadyFile && process.env.HIKOO_NO_LAUNCH_AGENT === "1");
  const background = process.argv.includes("--background");
  if (isolated) {
    if (process.env.HOME) app.setPath("home", process.env.HOME);
    process.once("SIGTERM", () => app.quit());
  }
  const product = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  const appVersion = typeof product.version === "string" && product.version.trim() ? product.version.trim() : undefined;
  if (appVersion) process.env.HIKOO_APP_VERSION = appVersion;
  function loadBundledReleasePublicKey() {
    if (app.isPackaged) {
      try {
        return readFileSync(join(process.resourcesPath, "official-key.pem"), "utf8").trim();
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim()) {
      return process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM.trim();
    }
    const candidates = [
      fileURLToPath(new URL("../node_modules/@hikoo-core/ai-throne-runtime/official-key.pem", import.meta.url)),
      fileURLToPath(new URL("../node_modules/@hikoo-core/ai-throne-runtime/official-key.pem", import.meta.url))
        .replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2"),
    ];
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate)) {
          const pem = readFileSync(candidate, "utf8").trim();
          if (pem.startsWith("-----BEGIN PUBLIC KEY-----")) return pem;
        }
      } catch {}
    }
    return undefined;
  }
  const releasePublicKeyPem = loadBundledReleasePublicKey();
  const standalonePlugin = typeof product.standalonePlugin === "string" && product.standalonePlugin.trim()
    ? product.standalonePlugin.trim()
    : undefined;
  const appName = product.productName || "Hikoo";
  const appBundleId = product.appBundleId || "com.hikoohq.desktop";
  const appTitle = product.title || appName;
  const report = (e) => dialog.showErrorBox(appName, e instanceof Error ? e.message : String(e));
  const startupCodes = new Set([
    "PROTOCOL_INCOMPATIBLE",
    "DAEMON_VERSION_NEWER",
    "HOST_TOKEN_MISSING",
    "DAEMON_DISCOVERY_INVALID",
    "DAEMON_START_FAILED",
    "DAEMON_STOPPED",
    "DAEMON_STOPPING",
  ]);
  const isErrorCode = (error, code) => isVortexError(error) && error.details?.code === code;
  const isProtocolIncompatible = (error) => isErrorCode(error, "PROTOCOL_INCOMPATIBLE");
  const isDaemonVersionNewer = (error) => isErrorCode(error, "DAEMON_VERSION_NEWER");
  const isRecoverableDaemonMismatch = (error) => isProtocolIncompatible(error) || isDaemonVersionNewer(error);
  async function resolveLogDirectory() {
    const paths = await servicePaths(home).catch(() => undefined);
    const dir = paths && join(paths.privateRoot, "logs");
    return dir && existsSync(dir) ? dir : undefined;
  }
  async function reportStartup(error) {
    const message = isVortexError(error) && startupCodes.has(error.details?.code)
      ? error.message : "Hikoo 未能启动。请彻底退出后重新打开 Hikoo。";
    const directory = await resolveLogDirectory();
    report(directory ? message + "\n\n启动日志目录\n" + directory : message);
  }
  let client, tray, trayBook;
  function destroyTray() {
    trayBook?.dispose();
    trayBook = undefined;
    tray?.destroy();
    tray = undefined;
  }
  let restarting = false;
  let quitting = false;
  let shuttingDownAll = false;
  const lockFile = join(home, "runtime", "daemon.lock");
  async function performFullShutdown() {
    if (shuttingDownAll) return;
    shuttingDownAll = true;
    quitting = true;
    const result = await shutdownDaemonAndManagedService({
      client,
      lockFile,
      ...(startup ? { stopManagedService: () => startup.stopManagedService() } : {}),
    });
    const failure = result.stopManagedError || (!startup ? result.shutdownError : undefined);
    if (failure) {
      shuttingDownAll = false;
      quitting = false;
      const { response } = await dialog.showMessageBox({
        type: "warning",
        title: appName,
        message: "未能完全停止后台服务",
        detail: `${failure}\n\n为避免后台服务继续驻留，请点击「重试停止」或手动处理后再退出。`,
        buttons: ["重试停止", "取消"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) void performFullShutdown();
      return;
    }
    destroyTray();
    app.quit();
  }
  async function stopDaemonForRestart() {
    const lock = await readDaemonLockIdentity(home);
    await client?.request("daemon.shutdown", {}, 5_000, { reconnect: false }).catch(() => {});
    client?.close();
    const { released, exited } = await waitForDaemonRestartExit(lockFile, {
      expectedPid: lock?.pid,
      expectedToken: lock?.token,
      managedAutostart: startup && app.isPackaged && await startup.enabled() ? startup : undefined,
    });
    if (!released) throw Error("The Hikoo daemon lock was not released in time.");
    if (!exited) console.warn("[sky:desktop] The Hikoo daemon exit timed out. Relaunching to recover the service.");
  }
  async function performRestart() {
    if (restarting) return;
    restarting = true;
    try {
      await stopDaemonForRestart();
    } catch (error) {
      console.error("[sky:desktop] Could not restart:", error);
      app.quit();
      return;
    }
    destroyTray();
    app.releaseSingleInstanceLock();
    app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== "--background" && arg !== VERSION_HANDOFF_FLAG) });
    app.exit(0);
  }
  const startup = standalonePlugin ? undefined : new DesktopAutostart(home, process.execPath);
  const loadDesktopIcon = (filename) => {
    if (typeof filename !== "string" || !filename || /[/\\]/.test(filename)) return undefined;
    const base = fileURLToPath(new URL(`./${filename}`, import.meta.url));
    for (const iconFile of [base, base.replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2")]) {
      if (!existsSync(iconFile)) continue;
      const image = nativeImage.createFromPath(iconFile);
      if (!image.isEmpty()) return image;
    }
    return undefined;
  };
  function createBookTray() {
    const { powerMonitor, systemPreferences } = electron;
    const load = (name) => {
      const image = loadDesktopIcon(name);
      image?.setTemplateImage(process.platform === "darwin");
      return image;
    };
    const frames = Object.fromEntries(TRAY_BOOK_FRAMES.map(key => [key, load(`tray-book-${key}.png`)]));
    if (Object.values(frames).includes(undefined)) {
      tray = new Tray(load("tray.png") ?? nativeImage.createEmpty());
      return;
    }
    tray = new Tray(frames.closed);
    let main;
    const book = createTrayBook({
      isFocused: () => !!main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() && main.isFocused(),
      prefersReducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
      setImage: frame => tray.setImage(frames[frame]),
    });
    const events = ["focus", "blur", "show", "hide", "minimize", "restore"];
    function detach() {
      if (!main) return;
      for (const event of events) main.off(event, book.sync);
      main.off("closed", detach);
      main = undefined;
      book.sync();
    }
    const power = {
      suspend: () => book.setPaused("suspend", true),
      resume: () => book.setPaused("suspend", false),
      "lock-screen": () => book.setPaused("lock-screen", true),
      "unlock-screen": () => book.setPaused("lock-screen", false),
    };
    for (const [event, listener] of Object.entries(power)) powerMonitor.on(event, listener);
    if (process.platform !== "linux" && powerMonitor.getSystemIdleState(1) === "locked") power["lock-screen"]();
    const motion = process.platform === "darwin" && systemPreferences.subscribeWorkspaceNotification(
      "NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification", book.sync,
    );
    return {
      observe(window) {
        detach();
        main = window;
        for (const event of events) main.on(event, book.sync);
        main.once("closed", detach);
        book.sync();
      },
      dispose() {
        book.dispose();
        detach();
        for (const [event, listener] of Object.entries(power)) powerMonitor.off(event, listener);
        if (motion !== false) systemPreferences.unsubscribeWorkspaceNotification(motion);
      },
    };
  }
  if (!standalonePlugin && process.platform === "darwin") {
    app.once("ready", () => {
      const openDockIcon = loadDesktopIcon("Hikoo-open.png");
      if (openDockIcon) app.dock?.setIcon(openDockIcon);
    });
  }
  const runtimeWindowIcon = process.platform === "darwin"
    ? undefined
    : standalonePlugin
      ? (typeof product.runtimeIcon === "string" && product.runtimeIcon.trim()
          ? loadDesktopIcon(product.runtimeIcon.trim())
          : undefined)
      : loadDesktopIcon(process.platform === "win32" ? "Hikoo-open.ico" : "Hikoo-open.png");

  const baseConnectionOptions = () => ({
    home,
    role: "shell",
    standalone: Boolean(standalonePlugin),
    ...(appVersion ? { expectedVersion: appVersion } : {}),
  });

  function probeExistingDaemon(connectionOptions) {
    return ThroneClient.connect({
      ...connectionOptions,
      existingOnly: true,
    });
  }

  async function maybeRelocateMacosApp() {
    if (background) return false;
    const inspection = await inspectMacosAppLocation({
      execPath: process.execPath,
      appName,
      isPackaged: app.isPackaged,
      isolated,
    });
    if (!inspection.shouldPrompt) return false;
    if (!inspection.fromReadOnlyVolume && await isRelocatePromptDismissed(home, appBundleId, inspection.sourceBundlePath)) {
      return false;
    }
    const buttons = inspection.fromReadOnlyVolume
      ? ["移至 /Applications/Hikoo/ 并重新打开", "直接运行"]
      : ["移至 /Applications/Hikoo/ 并重新打开", "暂不移动", "不再提示"];
    const { response } = await dialog.showMessageBox({
      type: "question",
      title: appName,
      message: `建议将 ${appName} 安装到 /Applications/Hikoo/`,
      detail: inspection.fromReadOnlyVolume
        ? `当前正从临时镜像或下载位置运行 ${appName}。一键移入 /Applications/Hikoo/${appName}.app 可统一收纳 Hikoo 家族应用，且绝不会覆盖同目录下其他已安装应用。`
        : `将 ${appName} 移入 /Applications/Hikoo/${appName}.app 可与 Hikoo 家族其他应用统一收纳管理，仅替换当前应用且不会影响同目录下其他应用。`,
      buttons,
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 2 && !inspection.fromReadOnlyVolume) {
      await dismissRelocatePrompt(home, appBundleId, inspection.sourceBundlePath).catch(() => {});
      return false;
    }
    if (response !== 0) return false;
    let relocated;
    try {
      relocated = await relocateMacosAppToFamilyDir({
        sourceBundlePath: inspection.sourceBundlePath,
        appName,
        expectedBundleId: appBundleId,
        execBasename: basename(process.execPath),
        onRelocated: async (targetExecPath) => {
          if (standalonePlugin) return;
          const targetStartup = new DesktopAutostart(home, targetExecPath);
          if (!(await targetStartup.enabled())) return;
          // Only refresh managed autostart when compatible daemon is running or daemon is confirmed stopped.
          try {
            const probe = await probeExistingDaemon(baseConnectionOptions());
            probe.close();
          } catch (probeError) {
            if (!isErrorCode(probeError, "DAEMON_STOPPED")) return;
          }
          await targetStartup.refreshService();
        },
      });
    } catch (error) {
      const formatted = formatMacosRelocateError(error, appName);
      await dialog.showMessageBox({
        type: "warning",
        title: appName,
        message: "无法自动移入 /Applications/Hikoo/",
        detail: formatted.message,
        buttons: ["继续运行"],
      });
      return false;
    }

    app.releaseSingleInstanceLock();
    const relaunchArgs = process.argv.slice(1).filter((arg) => arg !== "--background" && !arg.startsWith("-psn_"));
    try {
      await execFileAsync(
        "/usr/bin/open",
        ["-n", relocated.targetBundlePath, ...(relaunchArgs.length ? ["--args", ...relaunchArgs] : [])],
      );
    } catch (openError) {
      const relocked = app.requestSingleInstanceLock({ tool: null, background: false });
      const reason = openError instanceof Error ? openError.message : String(openError);
      await dialog.showMessageBox({
        type: "warning",
        title: appName,
        message: `已移入 /Applications/Hikoo/${appName}.app，但未能自动重新打开`,
        detail: `${reason}\n\n请直接从 ${relocated.targetBundlePath} 手动打开 ${appName}。`,
        buttons: [relocked ? "继续运行当前窗口" : "退出"],
      });
      if (!relocked) {
        quitting = true;
        app.exit(0);
        return true;
      }
      return false;
    }

    if (inspection.shouldTrashSourceAfterRelocate) {
      await shell.trashItem(inspection.sourceBundlePath).catch(() => {});
    }
    quitting = true;
    app.exit(0);
    return true;
  }

  let desktop, refreshMenu;
  const autostart = startup ? {
    async get() {
      const supported = app.isPackaged && await startup.allowed();
      return { supported, enabled: supported && await startup.enabled() };
    },
    listBackgroundServices: () => startup.listBackgroundServices(),
    removeBackgroundServices: (labels) => startup.removeBackgroundServices(labels),
    async set(enabled) {
      if (app.isPackaged) await startup.set(enabled);
      const state = await autostart.get();
      await refreshMenu?.();
      desktop?.emitMainEvent("shell.autostart.changed", state);
      return state;
    },
  } : undefined;
  app.on("window-all-closed", () => {
    if (standalonePlugin && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => {
    quitting = true;
    destroyTray();
    client?.close();
  });
  async function syncBundledPlugins(activeClient) {
    if (!bundled || quitting) return;
    await activeClient.request("plugins.preinstallBundled", { dir: bundled }).catch((error) => {
      if (!quitting) console.error("[sky:desktop] Could not preinstall bundled plugins:", error);
    });
  }
  async function connectThroneOnce(connectionOptions, forceRefreshManaged = false) {
    if (standalonePlugin) {
      return ThroneClient.connect({
        ...connectionOptions,
        autoSpawn: true,
        waitForService: false,
      });
    }
    let managed = app.isPackaged && (await startup.enabled());
    if (managed && !background) {
      if (!forceRefreshManaged) {
        // Read-only probe before ensure(): only compatible live daemon or DAEMON_STOPPED may enter ensure().
        try {
          const probe = await probeExistingDaemon(connectionOptions);
          probe.close();
        } catch (probeError) {
          if (!isErrorCode(probeError, "DAEMON_STOPPED")) throw probeError;
        }
      }
      try {
        if (forceRefreshManaged) await startup.refreshService();
        else await startup.ensure();
      } catch (error) {
        console.warn("[sky:desktop] Managed background startup is unavailable. Starting the daemon directly.", error);
        managed = false;
      }
    }
    return ThroneClient.connect({
      ...connectionOptions,
      autoSpawn: !managed,
      waitForService: managed,
    });
  }
  async function recoverAndReconnectThrone(connectionOptions, initialError) {
    if (isolated || background) throw initialError;
    const logDir = await resolveLogDirectory();
    let activeError = initialError;
    let stoppedManaged = false;
    let awaitPreviousVersion = process.argv.includes(VERSION_HANDOFF_FLAG);
    const managedHelper = startup ?? new DesktopAutostart(home, process.execPath);
    const stopManagedService = async () => {
      const stopped = await managedHelper.stopManagedService();
      if (stopped) stoppedManaged = true;
      return stopped;
    };

    while (true) {
      const proto = await inspectDaemonProtocol(home);
      if (proto.higherProtocol) {
        const blockedLines = [
          "检测到更高主协议版本的 Hikoo 后台服务正在运行，无法自动降级或重启切换。",
          "请使用新版 Hikoo 打开；如确认需要处理，请先彻底退出新版 Hikoo 与后台服务。",
          "",
          `当前数据目录：${home}`,
          ...(logDir ? ["", `启动日志目录：${logDir}`] : []),
        ];
        const buttons = logDir ? ["退出", "打开日志目录"] : ["退出"];
        const { response } = await dialog.showMessageBox({
          type: "error",
          title: appName,
          message: "正在运行的 Hikoo 后台服务版本过高（协议不兼容）",
          detail: blockedLines.join("\n"),
          buttons,
          defaultId: 0,
          cancelId: 0,
        });
        if (logDir && response === 1) {
          await shell.openPath(logDir).catch(() => {});
          continue;
        }
        quitting = true;
        app.exit(1);
        return undefined;
      }

      const newerDaemon = isDaemonVersionNewer(activeError);
      const expectedLock = await readDaemonLockIdentity(home);
      if (awaitPreviousVersion && !newerDaemon) {
        awaitPreviousVersion = false;
        const { released } = await waitForDaemonRestartExit(lockFile, {
          expectedPid: expectedLock?.pid, expectedToken: expectedLock?.token,
        });
        if (released) {
          try { return await connectThroneOnce(connectionOptions); }
          catch (error) {
            if (!isRecoverableDaemonMismatch(error)) throw error;
            activeError = error;
            continue;
          }
        }
      }
      const runningVersion = newerDaemon ? activeError.details?.daemonVersion : undefined;
      const currentVersion = newerDaemon ? (activeError.details?.expectedVersion ?? appVersion) : undefined;
      const primaryLabel = newerDaemon ? "停止当前后台服务并切换为此版本" : "一键重启后台服务并重试";
      const dialogMessage = newerDaemon
        ? "正在运行的 Hikoo 后台服务版本更高"
        : "检测到不兼容的 Hikoo 后台服务正在运行";
      const detailLines = newerDaemon
        ? [
            `当前后台服务版本（v${runningVersion}）高于此应用版本（v${currentVersion}）。`,
            "您可以改用新版 Hikoo 打开；或点击「停止当前后台服务并切换为此版本」，先停止并卸载旧后台服务，再切换为当前版本启动。",
            "",
            `当前数据目录：${home}`,
            ...(logDir ? ["", `启动日志目录：${logDir}`] : []),
          ]
        : [
            activeError instanceof Error ? activeError.message : String(activeError),
            "",
            `当前数据目录：${home}`,
            "点击「一键重启后台服务并重试」后，Hikoo 会先严格校验进程归属当前用户及同一数据目录，再安全重启并重连。",
            ...(logDir ? ["", `启动日志目录：${logDir}`] : []),
          ];
      const buttons = logDir ? [primaryLabel, "打开日志目录", "退出"] : [primaryLabel, "退出"];
      const { response } = await dialog.showMessageBox({
        type: "warning",
        title: appName,
        message: dialogMessage,
        detail: detailLines.join("\n"),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
      });
      if (logDir && response === 1) {
        await shell.openPath(logDir).catch(() => {});
        continue;
      }
      if (response !== 0) {
        quitting = true;
        app.exit(0);
        return undefined;
      }

      // Side-effect-free read-only reconnect check before stopping or signaling anything.
      try {
        return await probeExistingDaemon(connectionOptions);
      } catch (recheckError) {
        if (isErrorCode(recheckError, "DAEMON_STOPPED")) {
          return connectThroneOnce(connectionOptions, !standalonePlugin);
        }
        if (!isRecoverableDaemonMismatch(recheckError)) {
          throw recheckError;
        }
        const recheckProto = await inspectDaemonProtocol(home);
        const recheckNewer = isDaemonVersionNewer(recheckError);
        const recheckVersion = recheckNewer ? recheckError.details?.daemonVersion : undefined;
        if (recheckProto.higherProtocol || recheckNewer !== newerDaemon || recheckVersion !== runningVersion) {
          activeError = recheckError;
          continue;
        }
      }

      const recovery = await recoverIncompatibleDaemon({ home, expectedLock, stopManagedService });
      if (recovery.status === "instance-changed") {
        try {
          return await probeExistingDaemon(connectionOptions);
        } catch (probeError) {
          if (isErrorCode(probeError, "DAEMON_STOPPED")) {
            return connectThroneOnce(connectionOptions, !standalonePlugin);
          }
          if (isRecoverableDaemonMismatch(probeError)) {
            activeError = probeError;
            continue;
          }
          throw probeError;
        }
      }
      if (recovery.status !== "recovered" && recovery.status !== "cleaned-stale") {
        const errorLines = [
          recovery.message,
          ...(stoppedManaged ? ["", "注：原系统开机自启后台服务已暂停，可打开主应用 Hikoo 恢复自启。"] : []),
          ...(recovery.refusedPids?.length
            ? ["", ...recovery.refusedPids.map((item) => `PID ${item.pid}：${item.reason}`)]
            : []),
          ...(logDir ? ["", `启动日志目录：${logDir}`] : []),
        ];
        dialog.showErrorBox(appName, errorLines.join("\n"));
        quitting = true;
        app.exit(1);
        return undefined;
      }
      break;
    }

    try {
      const reconnected = await connectThroneOnce(connectionOptions, !standalonePlugin);
      if (standalonePlugin && stoppedManaged) {
        const resumed = await managedHelper.resumeManagedService().catch(() => false);
        if (!resumed) {
          console.warn("[sky:desktop] Managed background service was paused during standalone recovery; open Hikoo to re-enable autostart.");
          await dialog.showMessageBox({
            type: "info",
            title: appName,
            message: "后台服务已恢复，原开机自启暂未自动接续",
            detail: "独立应用恢复期间已暂停系统开机自启后台服务；如需恢复开机自启，请打开主应用 Hikoo。",
            buttons: ["知道了"],
          }).catch(() => {});
        }
      }
      return reconnected;
    } catch (retryError) {
      if (isRecoverableDaemonMismatch(retryError)) {
        const retryLines = [
          "已完成一次后台服务恢复尝试，但重连后仍检测到不兼容或更高版本的后台服务。",
          "请彻底退出旧版/新版 Hikoo 后台服务（如有托盘图标请选择「退出 Hikoo 与后台服务」）后再重新打开。",
          ...(logDir ? ["", `启动日志目录：${logDir}`] : []),
        ];
        dialog.showErrorBox(appName, retryLines.join("\n"));
        quitting = true;
        app.exit(1);
        return undefined;
      }
      throw retryError;
    }
  }
  void launchSkyDesktop({
    electron,
    home,
    appVersion,
    ...(releasePublicKeyPem ? { releasePublicKeyPem } : {}),
    verifyNativeUpdateSignature: app.isPackaged,
    requireWindowsAuthenticode: Boolean(product.windowsSigned),
    finishVersionHandoff: async () => {
      if (restarting || shuttingDownAll || !client || client.isClosed) return;
      restarting = true;
      await stopDaemonForRestart();
    },
    ...(standalonePlugin ? { standalonePlugin } : {}),
    ...(isolated && { registerProtocol: false, userDataDir: app.commandLine.getSwitchValue("user-data-dir") }),
    ...(autostart ? { autostart } : {}),
    ...(runtimeWindowIcon ? { windowIcon: runtimeWindowIcon } : {}),
    ...(standalonePlugin ? { defaultTool: standalonePlugin, userDataSubdir: join("desktop-apps", standalonePlugin) } : {}),
    entry: {
      mode: "main",
      appId: appBundleId,
      title: appTitle,
      entryUrl: fileURLToPath(new URL("./ui/", import.meta.url)),
    },
    throne: async () => {
      if (await maybeRelocateMacosApp()) {
        return new Promise(() => {});
      }
      const connectionOptions = baseConnectionOptions();
      try {
        client = await connectThroneOnce(connectionOptions, false);
      } catch (error) {
        if (!isRecoverableDaemonMismatch(error)) throw error;
        const recovered = await recoverAndReconnectThrone(connectionOptions, error);
        if (!recovered) return new Promise(() => {});
        client = recovered;
      }
      if (standalonePlugin) await syncBundledPlugins(client);
      else void syncBundledPlugins(client);
      if (standalonePlugin) {
        client.onEvent((topic, _payload, owner) => {
          if (owner !== undefined) return;
          if (topic === "daemon.quitting" && client.isClosed) app.quit();
        });
        return client;
      }
      client.onEvent((topic, _payload, owner) => {
        if (owner !== undefined) return;
        if (topic === "daemon.restarting") {
          void performRestart();
          return;
        }
        if (topic === "daemon.quitting" && !restarting && !shuttingDownAll) app.quit();
      });
      return client;
    },
    ...(standalonePlugin ? {} : {
      onMainWindow: window => trayBook?.observe(window),
      async onReady(instance) {
        desktop = instance;
        trayBook = createBookTray();
        tray.setToolTip("如AI所书 · Hikoo");
        refreshMenu = async () => {
          const state = await autostart.get();
          if (!tray) return;
          tray.setContextMenu(
            Menu.buildFromTemplate([
              { label: "打开 如AI所书 · Hikoo", click: () => void desktop.openMain().catch(report) },
              {
                label: "开机自启",
                type: "checkbox",
                checked: state.enabled,
                enabled: state.supported,
                click: (item) => void autostart.set(item.checked).catch(report),
              },
              { type: "separator" },
              {
                label: "退出 Hikoo 与后台服务",
                click: () => void performFullShutdown().catch(report),
              },
            ]),
          );
        };
        await refreshMenu();
        tray?.on("double-click", () => void desktop.openMain().catch(report));
      },
    }),
  }).then(async (desktop) => {
    if (isolated && desktop) await writeJsonAtomic(smokeReadyFile, { pid: process.pid }, { mode: 0o600 });
  }).catch(async (e) => {
    destroyTray();
    if (quitting) {
      app.exit(0);
      return;
    }
    if (isolated || background) {
      console.error(`[ERROR] [shell] ${isolated ? "Isolated" : "Background"} desktop startup failed:`, e);
    } else {
      console.error("[ERROR] [shell] Desktop startup failed:", e);
      await reportStartup(e);
    }
    app.exit(1);
  });
}
