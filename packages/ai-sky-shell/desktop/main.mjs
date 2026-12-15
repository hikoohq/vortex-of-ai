import { existsSync, mkdirSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--throne-service")) {
  await import(new URL("../node_modules/@hikoo-core/ai-throne-runtime/dist/service-entry.mjs", import.meta.url).href);
} else {
  const { resolveHikooHome } = await import("@hikoo-core/ai-scroll-spec");
  const { isVortexError } = await import("@hikoo-core/ai-law-contracts");
  const { servicePaths, ThroneClient } = await import("@hikoo-core/ai-throne-runtime");
  const { bundledPluginsDirectory, ensureMacLoginShellPath, writeJsonAtomic } = await import("@hikoo-core/ai-tide-core");
  await ensureMacLoginShellPath();
  const { DesktopAutostart, launchSkyDesktop } = await import("../dist/index.js");
  const index = process.argv.indexOf("--hikoo-home"), privateArg = process.argv.indexOf("--hikoo-private-home");
  if (privateArg >= 0 && process.argv[privateArg + 1]) process.env.HIKOO_PRIVATE_HOME = process.argv[privateArg + 1];
  const root = resolveHikooHome(index < 0 ? undefined : process.argv[index + 1]);
  const bundled = bundledPluginsDirectory(fileURLToPath(import.meta.url));
  if (bundled && !process.env.HIKOO_BUNDLED_PLUGINS_DIR) process.env.HIKOO_BUNDLED_PLUGINS_DIR = bundled;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = realpathSync(root);
  const electron = await import("electron");
  const { app, Menu, Tray, nativeImage, dialog } = electron;
  const smokeReadyFile = process.env.HIKOO_SMOKE_READY_FILE;
  const isolated = Boolean(smokeReadyFile && process.env.HIKOO_NO_LAUNCH_AGENT === "1");
  if (isolated) {
    if (process.env.HOME) app.setPath("home", process.env.HOME);
    process.once("SIGTERM", () => app.quit());
  }
  const product = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  if (typeof product.version === "string" && product.version.trim()) {
    process.env.HIKOO_APP_VERSION = product.version.trim();
  }
  function loadBundledReleasePublicKey() {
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
  const appTitle = product.title || (standalonePlugin
    ? appName
    : `如AI所书 · Hikoo ${product.version}${product.build ? ` (${product.build})` : ""}`);
  const report = (e) => dialog.showErrorBox(appName, e instanceof Error ? e.message : String(e));
  const startupCodes = new Set(["PROTOCOL_INCOMPATIBLE", "DAEMON_DISCOVERY_INVALID", "DAEMON_START_FAILED", "DAEMON_STOPPED"]);
  async function reportStartup(error) {
    const message = isVortexError(error) && startupCodes.has(error.details?.code)
      ? error.message : "Hikoo 未能启动。请彻底退出后重新打开 Hikoo。";
    const paths = await servicePaths(home).catch(() => undefined);
    const directory = paths && join(paths.privateRoot, "logs");
    report(directory && existsSync(directory) ? message + "\n\n启动日志目录\n" + directory : message);
  }
  let client, tray;
  let restarting = false;
  let quitting = false;
  const discoveryFile = join(home, "runtime", "daemon.json");
  const lockFile = join(home, "runtime", "daemon.lock");
  async function waitDaemonStopped(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!existsSync(discoveryFile) && !existsSync(lockFile)) return;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
  async function performRestart() {
    if (restarting) return;
    restarting = true;
    try {
      await client?.request("daemon.shutdown").catch(() => {});
      await waitDaemonStopped(5000);
    } finally {
      tray?.destroy();
      client?.close();
      app.releaseSingleInstanceLock();
      app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== "--background") });
      app.exit(0);
    }
  }
  const startup = standalonePlugin ? undefined : new DesktopAutostart(home, process.execPath);
  const loadDesktopIcon = (filename) => {
    const base = fileURLToPath(new URL(`./${filename}`, import.meta.url));
    for (const iconFile of [base, base.replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2")]) {
      if (!existsSync(iconFile)) continue;
      const image = nativeImage.createFromPath(iconFile);
      if (!image.isEmpty()) return image;
    }
    return undefined;
  };
  if (process.platform === "darwin") {
    app.once("ready", () => {
      const openDockIcon = loadDesktopIcon("Hikoo-open.png");
      if (openDockIcon) app.dock?.setIcon(openDockIcon);
    });
  }
  const runtimeWindowIcon = process.platform === "darwin"
    ? undefined
    : loadDesktopIcon(process.platform === "win32" ? "Hikoo-open.ico" : "Hikoo-open.png");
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
    tray?.destroy();
    client?.close();
  });
  async function syncBundledPlugins(activeClient) {
    if (!bundled || quitting) return;
    await activeClient.request("plugins.preinstallBundled", { dir: bundled }).catch((error) => {
      if (!quitting) console.error("[sky:desktop] Could not preinstall bundled plugins:", error);
    });
  }
  void launchSkyDesktop({
    electron,
    home,
    appVersion: product.version,
    ...(releasePublicKeyPem ? { releasePublicKeyPem } : {}),
    verifyNativeUpdateSignature: app.isPackaged,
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
      const connectionOptions = { home, role: "shell", standalone: Boolean(standalonePlugin) };
      if (standalonePlugin) {
        client = await ThroneClient.connect({
          ...connectionOptions,
          autoSpawn: true,
          waitForService: false,
        });
        await syncBundledPlugins(client);
        client.onEvent((topic, _payload, owner) => {
          if (owner !== undefined) return;
          if (topic === "daemon.quitting" && client.isClosed) app.quit();
        });
        return client;
      }
      const managed = app.isPackaged && (await startup.enabled());
      if (managed && !process.argv.includes("--background")) await startup.ensure();
      client = await ThroneClient.connect({
        ...connectionOptions,
        autoSpawn: !managed,
        waitForService: managed,
      });
      await syncBundledPlugins(client);
      client.onEvent((topic, _payload, owner) => {
        if (owner !== undefined) return;
        if (topic === "daemon.restarting") {
          void performRestart();
          return;
        }
        if (topic === "daemon.quitting" && !restarting) app.quit();
      });
      return client;
    },
    ...(standalonePlugin ? {} : {
      async onReady(instance) {
        desktop = instance;
        const path = fileURLToPath(new URL("./tray.png", import.meta.url));
        const icon = nativeImage.createFromPath(path);
        icon.setTemplateImage(process.platform === "darwin");
        tray = new Tray(icon);
        tray.setToolTip("如AI所书 · Hikoo");
        refreshMenu = async () => {
          const state = await autostart.get();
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
                click: () => void client.request("daemon.shutdown").catch(report),
              },
            ]),
          );
        };
        await refreshMenu();
        tray.on("double-click", () => void desktop.openMain().catch(report));
      },
    }),
  }).then(async (desktop) => {
    if (isolated && desktop) await writeJsonAtomic(smokeReadyFile, { pid: process.pid }, { mode: 0o600 });
  }).catch(async (e) => {
    if (quitting) {
      app.exit(0);
      return;
    }
    if (isolated) console.error("[ERROR] [shell] Isolated desktop startup failed:", e);
    else {
      console.error("[ERROR] [shell] Desktop startup failed:", e);
      await reportStartup(e);
    }
    app.exit(1);
  });
}
