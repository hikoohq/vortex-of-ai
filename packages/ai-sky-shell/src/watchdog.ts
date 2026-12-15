import type * as Electron from "electron";
import { snapshotRecentIpc } from "./ipc.js";

const AUTO_RELOAD_INTERVAL_MS = 60_000;
const CONSOLE_LINES_PER_MINUTE = 30;
const MAIN_LOOP_SAMPLE_MS = 1_000;
const MAIN_LOOP_LAG_MS = 250;

/** Writes one line to the shell log (stderr is routed into `<privateRoot>/logs/shell.log`). */
export function logShell(level: "info" | "warn" | "error", message: string): void {
  console.warn(`${new Date().toISOString()} [${level.toUpperCase()}] [shell] ${message.replace(/[\r\n\u2028\u2029]+/g, " ")}`);
}

/** Copies a page's console warnings and errors into the shell log, at most 30 lines a minute. */
export function forwardConsole(contents: Electron.WebContents, label: string, levels: readonly string[]): void {
  let windowStart = 0;
  let written = 0;
  contents.on("console-message", (details) => {
    if (!levels.includes(details.level)) return;
    const now = Date.now();
    if (now - windowStart > 60_000) {
      windowStart = now;
      written = 0;
    }
    if (++written > CONSOLE_LINES_PER_MINUTE) return;
    logShell(details.level === "error" ? "error" : "warn", `${label} console: ${details.message.slice(0, 2_000)}`);
  });
}

/**
 * Recovers the host page instead of leaving a frozen or blank window: a crashed renderer reloads
 * (asking first if it already crashed within a minute), and a hung one gets a native "wait or
 * reload" prompt that closes itself if the page recovers.
 */
export function watchHostWindow(
  dialog: Electron.Dialog,
  window: Electron.BrowserWindow,
  options: { label: string; beforeReload?: () => void },
): void {
  const contents = window.webContents;
  let lastAutoReload = 0;
  let reloadRequested = false;
  let prompt: AbortController | undefined;
  const reload = () => {
    if (window.isDestroyed()) return;
    options.beforeReload?.();
    contents.reload();
  };
  contents.on("render-process-gone", (_event, details) => {
    logShell("error", `${options.label} renderer gone: ${details.reason} (exit ${details.exitCode})`);
    prompt?.abort();
    if (details.reason === "clean-exit" || window.isDestroyed()) return;
    const now = Date.now();
    if (reloadRequested || now - lastAutoReload > AUTO_RELOAD_INTERVAL_MS) {
      reloadRequested = false;
      lastAutoReload = now;
      reload();
      return;
    }
    void dialog.showMessageBox(window, {
      type: "error", message: "界面进程连续退出", detail: "可以重新载入界面再试；插件页面和后台任务不受影响。",
      buttons: ["重新载入", "关闭窗口"], defaultId: 0, cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) {
        lastAutoReload = Date.now();
        reload();
      } else if (!window.isDestroyed()) window.close();
    }, () => undefined);
  });
  window.on("unresponsive", () => {
    logShell("warn", `${options.label} window unresponsive`);
    if (prompt || window.isDestroyed()) return;
    const current = (prompt = new AbortController());
    void dialog.showMessageBox(window, {
      type: "warning", message: "界面暂时没有响应", detail: "可以继续等待，或者重新载入界面；插件页面和后台任务不受影响。",
      buttons: ["继续等待", "重新载入"], defaultId: 0, cancelId: 0, signal: current.signal,
    }).then(({ response }) => {
      if (response !== 1 || current.signal.aborted || window.isDestroyed()) return;
      logShell("warn", `${options.label} reload requested while unresponsive`);
      reloadRequested = true;
      contents.forcefullyCrashRenderer();
    }, () => undefined).finally(() => {
      if (prompt === current) prompt = undefined;
    });
  });
  window.on("responsive", () => {
    if (!prompt) return;
    logShell("info", `${options.label} window responsive again`);
    prompt.abort();
  });
  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) logShell("warn", `${options.label} failed to load ${url}: ${code} ${description}`);
  });
  forwardConsole(contents, options.label, ["warning", "error"]);
}

/** Logs GPU/utility process exits and main-thread stalls that would freeze every window. */
export function watchAppProcesses(app: Electron.App): () => void {
  app.on("child-process-gone", (_event, details) => {
    logShell(details.reason === "clean-exit" ? "info" : "error",
      `${details.type} process gone: ${details.reason} (exit ${details.exitCode})${details.name ? ` ${details.name}` : ""}`);
  });
  let expected = Date.now() + MAIN_LOOP_SAMPLE_MS;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    expected = now + MAIN_LOOP_SAMPLE_MS;
    if (lag > MAIN_LOOP_LAG_MS) {
      logShell("warn", `main thread blocked for ${lag} ms (recent IPC ${JSON.stringify(snapshotRecentIpc())})`);
    }
  }, MAIN_LOOP_SAMPLE_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
