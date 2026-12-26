import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  failedPrecondition, supportsEmbeddedTerminal, unavailable, type ExternalTerminalAppId, type TerminalAppsResult, type TerminalOpenOptions,
} from "@hikoo-core/ai-law-contracts";
import { findPathExecutables, isExecutableFile, isProcessAlive, resolveElectronNodeExecPath, resolveMacMainAppExecPath,
  resolveWindowsCmdShim, runProcess, spawnOwned, stopOwnedPid } from "@hikoo-core/ai-tide-core";
import { writeLauncher } from "./launchers.js";

const terminals = [
  { id: "terminal", name: "Terminal", bundle: "com.apple.Terminal", launch: "document" },
  { id: "iterm2", name: "iTerm2", bundle: "com.googlecode.iterm2", launch: "applescript" },
  { id: "warp", name: "Warp", bundle: "dev.warp.Warp-Stable" },
  { id: "ghostty", name: "Ghostty", bundle: "com.mitchellh.ghostty", launch: "command" },
  { id: "alacritty", name: "Alacritty", bundle: "org.alacritty", launch: "command" },
] as const;
const linuxTerminals = [
  { id: "terminal", name: "System Terminal", command: "x-terminal-emulator", execFlag: "-e" },
  { id: "terminal", name: "GNOME Terminal", command: "gnome-terminal", execFlag: "--", directoryFlag: "--working-directory" },
  { id: "terminal", name: "Konsole", command: "konsole", execFlag: "-e", directoryFlag: "--workdir" },
  { id: "terminal", name: "Xfce Terminal", command: "xfce4-terminal", execFlag: "-x", directoryFlag: "--working-directory" },
  { id: "ghostty", name: "Ghostty", command: "ghostty", execFlag: "-e", directoryFlag: "--working-directory" },
  { id: "alacritty", name: "Alacritty", command: "alacritty", execFlag: "-e", directoryFlag: "--working-directory" },
] as const;
type LinuxTerminal = {
  id: "terminal" | "ghostty" | "alacritty"; name: string; launch: "linux"; executable: string;
  preferred: boolean; execFlag: string; directoryFlag?: string;
};
type WindowsTerminal = (
  { id: "windows-terminal"; launch: "wt"; powerShell?: string } |
  { id: "powershell"; launch: "powershell" }
) & { name: string; executable: string; preferred: boolean };
type InstalledTerminal = ((typeof terminals)[number] & { preferred: boolean }) | WindowsTerminal | LinuxTerminal;
type LaunchableTerminal = Extract<InstalledTerminal, { launch: string }>;
const isWindowsTerminal = (app: InstalledTerminal): app is WindowsTerminal =>
  app.id === "windows-terminal" || app.id === "powershell";

const terminalDiscovery = `ObjC.import('AppKit'); ObjC.import('Foundation');
function run(args) {
  var ws = $.NSWorkspace.sharedWorkspace;
  var handler = ws.URLForApplicationToOpenURL($.NSURL.fileURLWithPath('/hikoo-terminal-pref.command'));
  var preferred = handler && ObjC.unwrap(handler.path) ? ObjC.unwrap($.NSBundle.bundleWithURL(handler).bundleIdentifier) : '';
  return JSON.stringify({ preferred: preferred, installed: JSON.parse(args[0]).filter(function(bundle) {
    var app = ws.URLForApplicationWithBundleIdentifier(bundle);
    return app && ObjC.unwrap(app.path);
  }) });
}`;

export async function discoverTerminalApps(run = runProcess, platform = process.platform, findExecutable = findPathExecutables): Promise<InstalledTerminal[]> {
  if (platform === "linux") {
    const installed = await Promise.all(linuxTerminals.map(async terminal => {
      const [executable] = await findExecutable([terminal.command]);
      return executable ? { ...terminal, executable, launch: "linux" as const } : undefined;
    }));
    const apps = new Map<LinuxTerminal["id"], LinuxTerminal>();
    for (const terminal of installed) {
      if (terminal && !apps.has(terminal.id)) apps.set(terminal.id, { ...terminal, preferred: apps.size === 0 });
    }
    return [...apps.values()];
  }
  if (platform === "win32") {
    const { LOCALAPPDATA, SystemRoot, WINDIR } = process.env;
    const system = SystemRoot ?? WINDIR;
    const [wt, powerShell] = await Promise.all([
      findExecutable(["wt.exe"], { extraDirs: LOCALAPPDATA ? [win32.join(LOCALAPPDATA, "Microsoft", "WindowsApps")] : [] })
        .then(found => found[0]),
      findExecutable(["pwsh.exe"]).then(async ([pwsh]) => pwsh ?? (await findExecutable(["powershell.exe"], {
        extraDirs: system ? [win32.join(system, "System32", "WindowsPowerShell", "v1.0")] : [],
      }))[0]),
    ]);
    const apps: WindowsTerminal[] = [];
    if (wt) apps.push({ id: "windows-terminal", name: "Windows Terminal", launch: "wt", executable: wt, preferred: true, powerShell });
    if (powerShell) apps.push({ id: "powershell", name: "PowerShell", launch: "powershell", executable: powerShell, preferred: false });
    return apps;
  }
  if (platform !== "darwin") return [];
  const result = await run("osascript", ["-l", "JavaScript", "-e", terminalDiscovery, JSON.stringify(terminals.map(app => app.bundle))],
    { timeoutMs: 5_000 });
  if (result.code !== 0) throw unavailable("Could not discover installed terminal apps.");
  const { preferred, installed } = JSON.parse(result.stdout) as { preferred: string; installed: string[] };
  return terminals.filter(app => installed.includes(app.bundle)).map(app => ({ ...app, preferred: preferred === app.bundle }));
}

const canLaunch = (app: InstalledTerminal): app is LaunchableTerminal => "launch" in app;

export function terminalAppsResult(
  apps: InstalledTerminal[], platform = process.platform,
  capabilities?: Pick<TerminalAppsResult, "embeddedSupported" | "embeddedUnavailableReason" | "workspaceSandbox">,
): TerminalAppsResult {
  return {
    apps: apps.map(app => ({ id: app.id, name: app.name, launchable: canLaunch(app) })),
    defaultApp: apps.find(app => canLaunch(app) && app.preferred)?.id ?? apps.find(canLaunch)?.id ?? null,
    embeddedSupported: supportsEmbeddedTerminal(platform),
    ...capabilities,
  };
}

export function resolveTerminalApp(apps: InstalledTerminal[], selected: ExternalTerminalAppId | "auto"): LaunchableTerminal {
  const id = selected === "auto" ? terminalAppsResult(apps).defaultApp : selected;
  const app = apps.find(candidate => candidate.id === id);
  if (!app) throw unavailable("The selected external terminal is not installed.");
  if (!canLaunch(app)) throw failedPrecondition("The selected terminal does not support an isolated launch.");
  return app;
}

export async function discoverDefaultWindowsTerminal(): Promise<WindowsTerminal> {
  const app = (await discoverTerminalApps()).find(isWindowsTerminal);
  if (!app) throw failedPrecondition("No supported Windows terminal is available.");
  return app;
}

export async function launchLinuxTerminal(app: LinuxTerminal, cwd: string, runner?: string) {
  const args = app.directoryFlag ? [app.directoryFlag + "=" + cwd] : [];
  if (runner) args.push(app.execFlag, runner);
  const child = await spawnOwned(app.executable, args, { cwd, stdio: "ignore" });
  child.unref();
}

// PowerShell recognizes typographic single quotes as delimiters too.
const psQuote = (value: string) => "'" + value.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&") + "'";
const encodePowerShell = (script: string) => Buffer.from(script, "utf16le").toString("base64");
// Windows Terminal splits its argv into subcommands at unescaped semicolons.
const wtArg = (value: string) => value.replaceAll(";", "\\;");

export function buildWindowsExternalLaunch(app: WindowsTerminal, cwd: string, runner?: string, nodeExecPath = resolveElectronNodeExecPath()) {
  const runnerArgs = runner === undefined ? [] : [
    "-NoProfile", "-EncodedCommand",
    encodePowerShell("$env:ELECTRON_RUN_AS_NODE='1'\n& " + psQuote(nodeExecPath) + " " + psQuote(runner) + "\nexit $LASTEXITCODE"),
  ];
  if (app.launch === "wt") {
    const args = ["-w", "new", "-d", wtArg(cwd)];
    if (runner !== undefined) args.push("--", wtArg(app.powerShell ?? "powershell.exe"), ...runnerArgs);
    return { command: app.executable, args };
  }
  const start = "$ErrorActionPreference = 'Stop'\n"
    + "Start-Process -FilePath " + psQuote(app.executable) + " -WorkingDirectory " + psQuote(cwd)
    + " -ArgumentList @(" + (runner === undefined ? ["-NoExit"] : runnerArgs).map(psQuote).join(", ") + ")";
  return { command: app.executable, args: ["-NoProfile", "-EncodedCommand", encodePowerShell(start)] };
}

const launchOptions = { timeoutMs: 8_000 };

export async function launchWindowsTerminal(app: WindowsTerminal, cwd: string, runner?: string, run?: typeof runProcess) {
  const { command, args } = buildWindowsExternalLaunch(app, cwd, runner);
  if (app.launch === "powershell" || run) {
    return (await (run ?? runProcess)(command, args, { ...launchOptions, independentLifecycle: true })).code === 0;
  }
  try {
    // The wt alias can start the GUI process itself, which lives as long as the terminal.
    const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
    await once(child, "spawn");
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const exists = (file: string) => lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const launcherPollMs = 125;

function registeredPid(pid: unknown): number | undefined {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid ? pid : undefined;
}

async function stopRegisteredPid(pid: number | undefined) {
  if (pid === undefined || !isProcessAlive(pid)) return;
  if (process.platform === "win32") {
    await stopOwnedPid(pid);
    return;
  }
  const signal = (value: NodeJS.Signals) => {
    try { process.kill(pid, value); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  signal("SIGTERM");
  for (let i = 0; i < 4 && isProcessAlive(pid); i++) await delay(50);
  if (isProcessAlive(pid)) {
    signal("SIGKILL");
    for (let i = 0; i < 4 && isProcessAlive(pid); i++) await delay(50);
  }
}

// Prefer a native sibling and quote batch arguments as in cross-spawn v7.
const windowsSpawn = String.raw`function spawnLaunch(cmd, args, options) {
  if (/\.(?:cmd|bat)$/i.test(cmd)) {
    const exe = cmd.replace(/\.(?:cmd|bat)$/i, ".exe");
    if (fs.existsSync(exe)) cmd = exe;
  }
  if (cmd === process.execPath && process.versions.electron) options.env.ELECTRON_RUN_AS_NODE = "1";
  if (!/\.(?:cmd|bat)$/i.test(cmd)) return spawn(cmd, args, options);
  if ([cmd, ...args].some(arg => /[\r\n]/.test(arg))) throw new Error("Windows command scripts require single-line arguments.");
  const escMeta = value => value.replace(/([()\][%!^"\x60<>&|;, *?])/g, "^$1");
  const escArg = value => {
    const quoted = '"' + value.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, "$1$1") + '"';
    // npm shims forward %* through a second cmd.exe parse.
    return escMeta(escMeta(quoted));
  };
  const line = [escMeta(cmd), ...args.map(escArg)].join(" ");
  const comspec = options.env.COMSPEC || process.env.COMSPEC || "cmd.exe";
  return spawn(comspec, ["/d", "/s", "/c", '"' + line + '"'], { ...options, windowsVerbatimArguments: true });
}`;

export async function openExternalTui(privateRoot: string, app: LaunchableTerminal, launch: TerminalOpenOptions,
  beforeLaunch?: () => Promise<void>, run?: typeof runProcess) {
  const windows = isWindowsTerminal(app);
  const root = join(privateRoot, "launchers");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, "tui-"));
  const payload = join(directory, "launch.json"), ready = join(directory, "ready"), doneFile = join(directory, "done");
  const cancel = join(directory, "cancel");
  let launcher: string | undefined, cleaned: Promise<void> | undefined;
  const cleanup = () => cleaned ??= (async () => {
    if (launcher) await rm(launcher, { force: true });
    await rm(directory, { recursive: true, force: true });
  })();
  try {
    const runAsNode = launch.env?.ELECTRON_RUN_AS_NODE === "1" &&
      (launch.command === process.execPath || launch.command === resolveMacMainAppExecPath());
    const command = runAsNode ? resolveElectronNodeExecPath() : launch.command;
    let file: string | undefined;
    if (windows && command && /\.cmd$/i.test(command)) {
      if (isAbsolute(command)) file = command;
      else if (/[\\/]/.test(command)) file = resolve(launch.cwd ?? ".", command);
      else [file] = await findPathExecutables([command], { env: launch.env });
    }
    const shim = file && !await isExecutableFile(file.replace(/\.cmd$/i, ".exe"))
      ? await resolveWindowsCmdShim(file, { env: launch.env, platform: "win32" }) : undefined;
    await writeFile(payload, JSON.stringify({ command: shim?.command ?? command, args: shim ? [...shim.argsPrefix, ...(launch.args ?? [])] : launch.args,
      cwd: launch.cwd, env: shim?.env ?? launch.env }),
      { flag: "wx", mode: 0o600 });
    // The command file carries only a path to the private, one-use launch data.
    launcher = await writeLauncher(privateRoot, `const fs = require("node:fs");
const { spawn } = require("node:child_process");
const payload = ${JSON.stringify(payload)}, claimed = payload + ".claimed";
const ready = ${JSON.stringify(ready)}, done = ${JSON.stringify(doneFile)}, cancel = ${JSON.stringify(cancel)};
try { fs.renameSync(payload, claimed); } catch { process.exit(1); }
let input;
try { input = JSON.parse(fs.readFileSync(claimed, "utf8")); } finally { fs.unlinkSync(claimed); }
const env = { TERM: process.env.TERM || "xterm-256color", ...input.env };
${windows ? windowsSpawn : ""}
function finish(code) {
  const temp = done + ".tmp";
  try { fs.writeFileSync(temp, String(code), { flag: "wx", mode: 0o600 }); fs.renameSync(temp, done); } catch {}
  process.exitCode = code;
}
let child;
try {
  child = ${windows ? "spawnLaunch" : "spawn"}(input.command, input.args, { cwd: input.cwd, env, stdio: "inherit", shell: false });
} catch {
  finish(1);
  process.exit(1);
}
function signalChild(signal) { try { child.kill(signal); } catch {} }
let stopping = false;
let cycles = 0;
const timer = setInterval(() => {
  if (!stopping && (fs.existsSync(cancel) || !fs.existsSync(require("node:path").dirname(ready)))) {
    stopping = true;
    signalChild("SIGTERM");
    setTimeout(() => signalChild("SIGKILL"), 500).unref();
  }
  if (++cycles % 4 === 0) {
    const now = new Date();
    try { fs.utimesSync(ready, now, now); } catch {}
  }
}, ${launcherPollMs});
child.once("spawn", () => {
  const temp = ready + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, childPid: child.pid }), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, ready);
  } catch {}
});
child.once("error", () => {});
child.once("close", code => { clearInterval(timer); finish(code ?? 1); });
for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, () => signalChild(signal));`, windows ? "win32" : process.platform);
    await beforeLaunch?.();
    const open = run ?? runProcess;
    let opened: boolean;
    if (windows) {
      opened = await launchWindowsTerminal(app, launch.cwd ?? homedir(), launcher, run);
    } else if (app.launch === "linux") {
      await launchLinuxTerminal(app, launch.cwd ?? homedir(), launcher);
      opened = true;
    } else {
      const result = app.launch === "applescript"
        ? await open("osascript", ["-e", `on run argv
  set launcherCommand to quoted form of item 1 of argv
  tell application id "${app.bundle}" to create window with default profile command launcherCommand
end run`, "--", launcher], launchOptions)
        : await open("open", app.launch === "command" ? ["-n", "-b", app.bundle, "--args", "-e", launcher]
          : ["-b", app.bundle, launcher], launchOptions);
      opened = result.code === 0;
    }
    if (!opened) throw unavailable("Could not open the selected terminal app.");
    const deadline = Date.now() + 8_000;
    while (!(await exists(ready))) {
      if (await exists(doneFile) || Date.now() >= deadline) throw unavailable("The external terminal did not start the AI CLI.");
      await delay(launcherPollMs);
    }
    const readyText = await readFile(ready, "utf8");
    let registration: { pid?: unknown; childPid?: unknown } | undefined;
    try { registration = JSON.parse(readyText); } catch { /* Older launchers leave an empty ready file. */ }
    const launcherPid = registeredPid(registration?.pid);
    const childPid = registeredPid(registration?.childPid);
    let childStop: Promise<void> | undefined;
    const stopChild = () => childStop ??= stopRegisteredPid(childPid).catch(() => undefined);
    const readDone = () => readFile(doneFile, "utf8").then(Number, absent);
    const done = (async () => {
      let previousMtime: number | undefined, quietPolls = 0;
      try {
        while (!cleaned) {
          const code = await readDone();
          if (code !== undefined) return code;
          const mtime = (await lstat(ready).catch(absent))?.mtimeMs;
          quietPolls = mtime === previousMtime ? quietPolls + 1 : 0;
          previousMtime = mtime;
          if (launcherPid !== undefined && !isProcessAlive(launcherPid) ||
            quietPolls >= 24 && (childPid === undefined || !isProcessAlive(childPid))) {
            const finalCode = await readDone();
            if (finalCode !== undefined) return finalCode;
            await stopChild();
            return 1;
          }
          await delay(launcherPollMs);
        }
        return 1;
      } finally {
        await cleanup();
      }
    })();
    let stopPending: Promise<void> | undefined;
    const stop = () => stopPending ??= (async () => {
      if (!cleaned) await writeFile(cancel, "", { mode: 0o600 }).catch(absent);
      const ended = await Promise.race([done.then(() => true), delay(1_500, false, { ref: false })]);
      if (!ended) await Promise.all([stopChild(), stopRegisteredPid(launcherPid).catch(() => undefined)]);
      await cleanup();
      await done;
    })();
    return { done, stop };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
