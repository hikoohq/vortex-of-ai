import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserPath } from "@hikoo-core/ai-scroll-spec";
import { resolveElectronNodeExecPath, runProcess, spawnOwned, type ProcessResult } from "@hikoo-core/ai-tide-core";

const browsers = [
  { id: "com.google.Chrome", profile: "chrome", name: "Google Chrome" },
  { id: "com.microsoft.edgemac", profile: "edge", name: "Microsoft Edge" },
  { id: "com.brave.Browser", profile: "brave", name: "Brave" },
  { id: "org.chromium.Chromium", profile: "chromium", name: "Chromium" },
  { id: "com.vivaldi.Vivaldi", profile: "vivaldi", name: "Vivaldi" },
  { id: "company.thebrowser.Browser", profile: "arc", name: "Arc" },
  { id: "org.mozilla.firefox", profile: "firefox", name: "Firefox" },
];
const browserDiscovery = `ObjC.import('AppKit'); ObjC.import('Foundation');
function run(args) {
  var ws = $.NSWorkspace.sharedWorkspace;
  var current = ws.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com'));
  var preferred = current ? ObjC.unwrap($.NSBundle.bundleWithURL(current).bundleIdentifier) : '';
  return JSON.stringify(JSON.parse(args[0]).map(function(id) {
    var app = ws.URLForApplicationWithBundleIdentifier(id);
    return app ? {id:id, path:ObjC.unwrap(app.path), preferred:id === preferred} : null;
  }).filter(function(app) {return app && app.path;}));
}`;
export interface BrowserPlan { args: string[]; browser?: string; profilePath?: string; isolated: boolean }
export interface BrowserOpenMonitor { signal: AbortSignal; onFailure(): void }
export interface OpenExternalBrowserOptions {
  monitor?: BrowserOpenMonitor;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run?: typeof runProcess;
}

export function isExternalOpenDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(?:1|true|yes)$/i.test(env.HIKOO_DISABLE_EXTERNAL_OPEN?.trim() ?? "");
}

export async function openExternalBrowser(
  url: string,
  { args = [], env = process.env, platform = process.platform, run, monitor }: OpenExternalBrowserOptions = {},
): Promise<ProcessResult> {
  const success: ProcessResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };
  if (isExternalOpenDisabled(env)) return success;
  if (platform === "linux") {
    if (run) return run("xdg-open", [url]);
    try {
      const child = await spawnOwned("xdg-open", [url], { env, stdio: "ignore" });
      child.unref();
      if (monitor && !monitor.signal.aborted) {
        const detach = () => {
          child.off("error", fail);
          child.off("exit", exit);
          monitor.signal.removeEventListener("abort", detach);
        };
        const fail = () => { detach(); monitor.onFailure(); };
        const exit = (code: number | null) => code === 0 ? detach() : fail();
        child.once("error", fail);
        child.once("exit", exit);
        monitor.signal.addEventListener("abort", detach, { once: true });
      }
      return success;
    } catch (error) {
      return { ...success, code: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const execute = run ?? runProcess;
  const lifecycle = platform === "win32" ? { independentLifecycle: true } : undefined;
  if (args.length > 0) {
    const command = platform === "darwin" ? "/usr/bin/open" : "open";
    return lifecycle ? execute(command, [...args, url], lifecycle) : execute(command, [...args, url]);
  }
  const command = platform === "darwin" ? "/usr/bin/open" : platform === "win32" ? "rundll32" : "xdg-open";
  const commandArgs = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  return lifecycle ? execute(command, commandArgs, lifecycle) : execute(command, commandArgs);
}
export async function writeLauncher(privateRoot: string, body: string, platform = process.platform) {
  const dir = join(privateRoot, "launchers");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform === "win32") {
    const file = join(dir, randomUUID() + ".cjs");
    await writeFile(file, body, { mode: 0o600, flag: "wx" });
    return file;
  }
  const file = join(dir, randomUUID() + ".command");
  const executable = resolveElectronNodeExecPath(process.execPath, { platform });
  if (platform === "linux") {
    const command = [executable, "--input-type=commonjs", "--eval", body, file].map(shellQuote).join(" ");
    await writeFile(file, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${command} "$@"\n`, { mode: 0o700, flag: "wx" });
    return file;
  }
  const script = `#!/usr/bin/osascript -l JavaScript
ObjC.import('Foundation'); ObjC.import('stdlib');
function run(argv) {
  var task = $.NSTask.alloc.init;
  task.executableURL = $.NSURL.fileURLWithPath(${JSON.stringify(executable)});
  task.arguments = ['--input-type=commonjs', '--eval', ${JSON.stringify(body)}, ${JSON.stringify(file)}].concat(argv);
  var environment = $.NSProcessInfo.processInfo.environment.mutableCopy;
  environment.setObjectForKey('1', 'ELECTRON_RUN_AS_NODE');
  task.environment = environment;
  task.standardInput = $.NSFileHandle.fileHandleWithStandardInput;
  task.standardOutput = $.NSFileHandle.fileHandleWithStandardOutput;
  task.standardError = $.NSFileHandle.fileHandleWithStandardError;
  task.launch;
  task.waitUntilExit;
  $.exit(task.terminationStatus);
}
`;
  await writeFile(file, script, { mode: 0o700, flag: "wx" });
  await chmod(file, 0o700);
  return file;
}

export async function planBrowser(home: string, profileId: string, platform = process.platform): Promise<BrowserPlan> {
  if (platform !== "darwin") return { args: [], isolated: false };
  const discovery = await runProcess("osascript", ["-l", "JavaScript", "-e", browserDiscovery, JSON.stringify(browsers.map((b) => b.id))]);
  if (discovery.code !== 0) return { args: [], isolated: false };
  const installed = JSON.parse(discovery.stdout) as { id: string; path: string; preferred: boolean }[];
  const selected = installed.find((b) => b.preferred) ?? installed[0];
  if (!selected) return { args: [], isolated: false };
  const definition = browsers.find((b) => b.id === selected.id)!;
  const profilePath = browserPath(home, profileId, definition.profile);
  await mkdir(profilePath, { recursive: true, mode: 0o700 });
  return { isolated: true, browser: definition.name, profilePath,
    args: ["-n", "-a", selected.path, "--args", ...(definition.profile === "firefox" ? ["-no-remote", "-profile", profilePath] : ["--user-data-dir=" + profilePath])] };
}

export async function writeBrowserLauncher(privateRoot: string, plan: BrowserPlan, env: NodeJS.ProcessEnv = process.env, platform = process.platform) {
  if (platform === "win32") return;
  if (isExternalOpenDisabled(env)) {
    const dir = join(privateRoot, "launchers");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, randomUUID() + ".command");
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700, flag: "wx" });
    await chmod(file, 0o700);
    return file;
  }
  const linux = platform === "linux";
  const openCommand = linux ? "xdg-open" : "/usr/bin/open";
  return writeLauncher(privateRoot, `const {spawn} = require('node:child_process');
const url = process.argv[2] || 'about:blank';
if (!/^(https?:|about:blank$)/.test(url)) throw Error('Unsupported browser URL');
const child = spawn('${openCommand}', [...${JSON.stringify(plan.args)}, url], ${linux ? "{stdio:'ignore', detached:true}" : "{stdio:'inherit'}"});
child.on('error', e => {console.error(e.message); process.exitCode=1;});
${linux ? "child.once('spawn', () => child.unref());" : "child.on('exit', code => {process.exitCode=code || 0;});"}\n`, platform);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface WriteBrowserOpenShimDirOptions {
  platform?: NodeJS.Platform;
  realOpenPath?: string;
}

export async function writeBrowserOpenShimDir(
  privateRoot: string,
  browserLauncherPath: string | undefined,
  { platform = process.platform, realOpenPath = "/usr/bin/open" }: WriteBrowserOpenShimDirOptions = {},
): Promise<string | undefined> {
  if (platform !== "darwin" || !browserLauncherPath) return;
  const root = join(privateRoot, "launchers");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "open-shim-"));
  await chmod(dir, 0o700);
  const file = join(dir, "open");
  const script = `#!/bin/sh
if [ "$#" -eq 1 ]; then
  case "$1" in
    http://*|https://*)
      exec ${shellQuote(browserLauncherPath)} "$1"
      ;;
  esac
fi
exec ${shellQuote(realOpenPath)} "$@"
`;
  await writeFile(file, script, { mode: 0o700, flag: "wx" });
  await chmod(file, 0o700);
  return dir;
}
