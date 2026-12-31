#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, watch } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const script = fileURLToPath(import.meta.url);
const packages = fileURLToPath(new URL("../../packages/", import.meta.url));
const shellRequire = createRequire(join(packages, "ai-sky-shell/package.json"));
const layout = { HOME: "h", HIKOO_HOME: "s", HIKOO_PRIVATE_HOME: "p", TMPDIR: "t" };
const directories = [...Object.values(layout), "u"];
const desktopGraceMs = 2500;
const groupGraceMs = 4000;
const browserGraceMs = 2000;
const stateFile = root => join(root, ".hikoo-ui-smoke.json");
const readyFile = root => join(root, "desktop-ready.json");
const logFile = root => join(root, "launch.log");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const missing = error => { if (error.code !== "ENOENT") throw error; };
const within = (path, parent) => path === parent || path.startsWith(parent + "/");
const liveApp = path => ["/Applications", join(homedir(), "Applications"), join(userInfo().homedir, "Applications")]
  .some(parent => within(path, parent)) || /^\/Volumes\/[^/]+\/Applications(?:\/|$)/.test(path);

const titleOf = product => product.title || product.productName || "Hikoo";

async function application(app) {
  if (!app) {
    const desktop = join(packages, "ai-sky-shell/desktop");
    const product = await readJson(join(desktop, "package.json"));
    return { executable: shellRequire("electron"), args: [desktop],
      daemon: join(packages, "ai-throne-runtime/dist/daemon-entry.mjs"), appTitle: titleOf(product), appVersion: product.version };
  }
  if (liveApp(resolve(app))) throw Error("Use a staging copy of the application.");
  const bundle = await realpath(app);
  if (liveApp(bundle)) throw Error("Use a staging copy of the application.");
  if (!bundle.endsWith(".app")) throw Error("--app must point to a Hikoo .app bundle.");
  const contents = join(bundle, "Contents");
  const plist = key => execFileSync("plutil", ["-extract", key, "raw", "-o", "-", join(contents, "Info.plist")], { encoding: "utf8" }).trim();
  const name = plist("CFBundleExecutable");
  if (!name || basename(name) !== name) throw Error("Invalid bundle executable.");
  const executable = await realpath(join(contents, "MacOS", name));
  if (!within(executable, contents)) throw Error("Bundle executable resolves outside the application.");
  const resources = join(contents, "Resources");
  const archive = join(resources, "app.asar"), archived = Boolean(await stat(archive).catch(missing));
  const appRoot = join(resources, archived ? "app.asar.unpacked" : "app");
  const metadata = "desktop/package.json";
  let product;
  if (archived) {
    const packagerRequire = createRequire(shellRequire.resolve("@electron/packager"));
    const { extractFile } = await import(pathToFileURL(packagerRequire.resolve("@electron/asar")).href);
    product = JSON.parse(extractFile(archive, metadata));
  } else {
    product = await readJson(join(appRoot, metadata));
  }
  return { executable, args: [], daemon: join(appRoot, "node_modules/@hikoo-core/ai-throne-runtime/dist/daemon-entry.mjs"),
    appTitle: titleOf(product) };
}

function protectedRoot(root) {
  const protectedHomes = [homedir(), userInfo().homedir].flatMap(home =>
    [join(home, ".hikoo"), join(home, ".gemini"), join(home, "Library/LaunchAgents")]);
  return liveApp(root) || protectedHomes.some(parent => within(root, parent));
}

const fitsSocket = root => Buffer.byteLength(join(root, "s/runtime/daemon.sock")) <= 96;
const unavailableTemp = error => {
  if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
};

async function privateDirectory(root) {
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error("Expected a private isolation directory (0700).");
}

const checkLayout = root => Promise.all(directories.map(subdir => privateDirectory(join(root, subdir))));

async function rootDirectory(dir, create) {
  if (!dir) {
    const parents = [process.env.TMPDIR, "/tmp", tmpdir()].filter(Boolean).map(parent => resolve(parent));
    for (const parent of new Set(parents)) {
      if (protectedRoot(parent) || !fitsSocket(join(parent, "sk-XXXXXX"))) continue;
      const physical = await realpath(parent).catch(unavailableTemp);
      if (!physical || protectedRoot(physical)) continue;
      const root = await mkdtemp(join(parent, "sk-")).catch(unavailableTemp);
      if (root) return { root, createdRoot: true };
    }
    throw Error("无法创建隔离目录，请通过 --dir 指定一个可写的短路径。");
  }
  const path = resolve(dir);
  if (protectedRoot(path)) throw Error("Choose a fresh isolation directory.");
  const physical = join(await realpath(dirname(path)), basename(path));
  if (protectedRoot(physical)) throw Error("Choose a fresh isolation directory.");
  const root = fitsSocket(physical) ? physical : path;
  if (!fitsSocket(root)) throw Error("隔离路径太长，请通过 --dir 指定一个较短的路径。");
  const createdRoot = create && await mkdir(root, { mode: 0o700 }).then(() => true, error => {
    if (error.code !== "EEXIST") throw error;
    return false;
  });
  await privateDirectory(root);
  return { root, createdRoot };
}

const validMarker = marker => typeof marker === "string" && /^smoke-[a-f0-9]{24}$/.test(marker);

async function ownedRun(root) {
  const file = await lstat(stateFile(root)).catch(missing);
  if (!file?.isFile() || file.uid !== process.getuid() || (file.mode & 0o077))
    throw Error("该目录没有隔离启动记录，已保留目录内容。");
  const run = await readJson(stateFile(root));
  if (run.kind !== "hikoo.ui-smoke" || typeof run.root !== "string" || !validMarker(run.marker) ||
      await realpath(run.root).catch(missing) !== await realpath(root)) throw Error("该目录不属于本次隔离启动。");
  return run;
}

function groupPids(pid, marker) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return [];
  try {
    const args = ["-g", String(pid), ...(marker ? ["-f", marker] : [])];
    return execFileSync("pgrep", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\s+/).map(Number);
  } catch (error) { if (error.status === 1) return []; throw error; }
}

const ownsGroup = ({ ownerPid, marker }) => groupPids(ownerPid, marker).includes(ownerPid);

function normalizeRootPrefixes(roots) {
  const prefixes = new Set();
  for (const candidate of roots) {
    if (typeof candidate !== "string" || !candidate) continue;
    const trimmed = candidate.replace(/\/+$/, "");
    if (!trimmed || trimmed === "/") continue;
    prefixes.add(trimmed + "/");
  }
  return [...prefixes];
}

function hasIsolatedUserDataDir(command, prefixes) {
  const flag = "--user-data-dir=";
  for (let index = command.indexOf(flag); index !== -1; index = command.indexOf(flag, index + flag.length)) {
    if (index > 0 && !/\s/.test(command[index - 1])) continue;
    const valueStart = index + flag.length;
    if (prefixes.some(prefix => command.startsWith(prefix, valueStart))) return true;
  }
  return false;
}

export function matchesIsolatedBrowserCommand(command, roots) {
  if (typeof command !== "string" || !command) return false;
  const prefixes = normalizeRootPrefixes(roots);
  return prefixes.length > 0 && hasIsolatedUserDataDir(command, prefixes);
}

export function findIsolatedBrowserPids(psOutput, roots, excludePids = new Set()) {
  const prefixes = normalizeRootPrefixes(roots);
  if (!prefixes.length) return [];
  const pids = [];
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || match[2].includes("Z")) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || excludePids.has(pid)) continue;
    if (hasIsolatedUserDataDir(match[3], prefixes)) pids.push(pid);
  }
  return pids;
}

async function isolatedBrowserPrefixes(root, runRoot) {
  const candidates = [root, runRoot];
  for (const candidate of new Set(candidates.filter(Boolean))) {
    const physical = await realpath(candidate).catch(missing);
    if (physical) candidates.push(physical);
  }
  return normalizeRootPrefixes(candidates);
}

function listUserProcesses() {
  return execFileSync("ps", ["-ww", "-o", "pid=,stat=,args=", "-u", String(process.getuid())], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

async function cleanupIsolatedBrowsers(root, runRoot, graceMs = browserGraceMs) {
  if (process.platform === "win32") return;
  const prefixes = await isolatedBrowserPrefixes(root, runRoot);
  if (!prefixes.length) return;
  const exclude = new Set([process.pid]);
  const scan = () => findIsolatedBrowserPids(listUserProcesses(), prefixes, exclude);
  const initial = scan();
  if (!initial.length) return;
  const send = (pids, signal) => {
    for (const pid of pids) {
      try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  };
  send(initial, "SIGTERM");
  if (!await withinTime(() => scan().length === 0, graceMs)) {
    const remaining = scan();
    if (remaining.length) {
      send(remaining, "SIGKILL");
      await withinTime(() => scan().length === 0, 1000);
    }
  }
}

async function waitForJson(file, matches, signal) {
  let watcher, onAbort;
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      const check = () => readJson(file).catch(missing).then(value => {
        if (value && matches(value)) resolve(value);
      }).catch(reject);
      watcher = watch(dirname(file), check);
      watcher.once("error", reject);
      signal.addEventListener("abort", onAbort, { once: true });
      void check();
    });
  } finally {
    watcher?.close();
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function withinTime(check, timeout) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(60);
  } while (Date.now() < deadline);
}

const smokeUpdateKeys = ["HIKOO_ENABLE_SMOKE_UPDATES", "HIKOO_MARKET_ORIGIN", "HIKOO_RELEASE_PUBLIC_KEY_PEM",
  "HIKOO_PLUGIN_HOT_UPDATE_POLL_MS", "HIKOO_THIN_SHELL_PORT", "HIKOO_ENABLE_THIN_SHELL"];

export function isolatedSmokeUpdateEnv(source) {
  if (source.HIKOO_ENABLE_SMOKE_UPDATES !== "1") return {};
  return Object.fromEntries(smokeUpdateKeys.filter(key => source[key]).map(key => [key, source[key]]));
}

async function supervise(root, marker) {
  const run = await ownedRun(root);
  if (run.marker !== marker || run.ownerPid) throw Error("Isolation supervisor did not acquire its run.");
  const inherited = Object.entries(process.env).filter(([key]) => !/^(HIKOO_|VORTEX_|ELECTRON_RUN_AS_NODE$)/.test(key));
  const env = { ...Object.fromEntries(inherited), ...Object.fromEntries(Object.entries(layout).map(([key, value]) => [key, join(root, value)])),
    ...isolatedSmokeUpdateEnv(process.env),
    HIKOO_NO_LAUNCH_AGENT: "1", HIKOO_DISABLE_AUTOSTART: "1", HIKOO_DISABLE_EXTERNAL_OPEN: "1",
    HIKOO_SMOKE_READY_FILE: readyFile(root), ELECTRON_ENABLE_LOGGING: "1" };
  env.TMP = env.TEMP = env.MAC_CHROMIUM_TMPDIR = env.TMPDIR;
  if (run.bundled) env.HIKOO_BUNDLED_PLUGINS_DIR = run.bundled;
  if (run.args.length) {
    for (const key of ["HIKOO_ADAPTER_PACKAGES", "HIKOO_MARKET_REPO"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  const lifetime = new AbortController();
  const halt = () => lifetime.abort();
  const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(run.timeout)]);
  process.on("SIGTERM", halt);
  process.on("SIGINT", halt);
  run.ownerPid = process.pid;
  async function save() {
    await writeFile(stateFile(root) + ".next", JSON.stringify(run), { mode: 0o600 });
    await rename(stateFile(root) + ".next", stateFile(root));
  }
  const log = openSync(logFile(root), "a", 0o600);
  const launch = async (args, childEnv) => {
    const child = spawn(run.executable, args, { env: childEnv, stdio: ["ignore", log, log] });
    child.once("exit", halt);
    await once(child, "spawn");
    return child;
  };
  let electron;
  try {
    await save();
    await mkdir(join(env.HIKOO_HOME, "runtime"), { mode: 0o700 });
    lifetime.signal.throwIfAborted();
    run.daemonPid = (await launch([run.daemon], { ...env, ...(run.appVersion && { HIKOO_APP_VERSION: run.appVersion }), ELECTRON_RUN_AS_NODE: "1" })).pid;
    await waitForJson(join(env.HIKOO_HOME, "runtime/daemon.json"), row => row.pid === run.daemonPid, deadline);
    const desktopArgs = [...run.args, "--enable-logging=stderr", "--disable-breakpad", "--use-mock-keychain", `--user-data-dir=${join(root, "u")}`];
    if (run.remoteDebuggingPort !== undefined) desktopArgs.push("--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${run.remoteDebuggingPort}`);
    electron = await launch(desktopArgs, env);
    run.electronPid = electron.pid;
    await waitForJson(readyFile(root), row => row.pid === run.electronPid, deadline);
    lifetime.signal.throwIfAborted();
    run.ready = true;
    await save();
    if (!lifetime.signal.aborted) await once(lifetime.signal, "abort");
  } catch (error) {
    if (!lifetime.signal.aborted) throw error;
  } finally {
    closeSync(log);
    if (electron && electron.exitCode === null && electron.signalCode === null) {
      electron.kill("SIGTERM");
      await withinTime(() => electron.exitCode !== null || electron.signalCode !== null, desktopGraceMs);
    }
    process.kill(-process.pid, "SIGTERM");
    if (!await withinTime(() => groupPids(process.pid).every(pid => pid === process.pid), groupGraceMs)) process.kill(-process.pid, "SIGKILL");
  }
}

async function snapshot(root, action) {
  const run = await ownedRun(root);
  const pids = ownsGroup(run) ? groupPids(run.ownerPid) : [];
  const electronPid = pids.includes(run.electronPid) ? run.electronPid : null;
  const daemonPid = pids.includes(run.daemonPid) ? run.daemonPid : null;
  const log = await readFile(logFile(root), "utf8").catch(missing) ?? "";
  const errorCount = log.split("\n").filter(line =>
    /Uncaught|Unhandled rejection|\[ERROR\] \[shell\]/i.test(line) && !/gone: clean-exit/i.test(line)).length;
  return { ok: true, action, running: Boolean(run.ready && electronPid && daemonPid), electronPid, daemonPid,
    rootDir: root, hikooHome: join(root, "s"), logFile: logFile(root), appTitle: run.appTitle, errorCount };
}

async function stop(root, pendingOwnerPid) {
  const run = await ownedRun(root);
  let primaryError;
  try {
    if (!run.ownerPid && pendingOwnerPid === undefined) throw Error("隔离实例仍在启动，暂时无法取消。");
    await checkLayout(root);
    if (ownsGroup(run)) {
      try { process.kill(run.ownerPid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    if (!await withinTime(() => !groupPids(run.ownerPid ?? pendingOwnerPid).length, desktopGraceMs + groupGraceMs + 1000)) {
      throw Error("An isolated process group is still present; keeping the run directory.");
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await cleanupIsolatedBrowsers(root, run.root);
    } catch (error) {
      if (!primaryError) throw error;
    }
  }
  return snapshot(root, "stop");
}

export async function startIsolated(app, { dir, bundled, remoteDebuggingPort, timeout = 20_000 } = {}) {
  if (process.platform === "win32") throw Error("Isolated launch requires Unix process groups.");
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw Error("--timeout-ms must be a positive integer.");
  if (remoteDebuggingPort !== undefined && (!Number.isInteger(remoteDebuggingPort) || remoteDebuggingPort < 1 || remoteDebuggingPort > 65_535))
    throw Error("--remote-debugging-port must be between 1 and 65535.");
  if (bundled) bundled = await realpath(bundled);
  if (bundled && !(await stat(bundled)).isDirectory()) throw Error("--bundled-plugins must be a directory.");
  await stat(app.daemon);
  const { root, createdRoot } = await rootDirectory(dir, true);
  if ((await readdir(root)).length) throw Error("Use an empty isolation directory.");
  const marker = "smoke-" + randomBytes(12).toString("hex");
  const run = { ...app, kind: "hikoo.ui-smoke", root, createdRoot, marker, bundled, remoteDebuggingPort, timeout };
  try {
    await writeFile(stateFile(root), JSON.stringify(run), { flag: "wx", mode: 0o600 });
    for (const subdir of directories) await mkdir(join(root, subdir), { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw Error("隔离目录已被使用。");
    if (createdRoot) await rm(root, { recursive: true, force: true });
    throw error;
  }
  const log = openSync(logFile(root), "a", 0o600);
  const owner = spawn(process.execPath, [script, "_serve", root, marker], { detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  const lifetime = new AbortController();
  owner.once("exit", () => lifetime.abort(Error("Hikoo 桌面就绪前，隔离启动进程已退出。")));
  try {
    await once(owner, "spawn");
    owner.unref();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
    await waitForJson(stateFile(root), row => row.ready === true && row.ownerPid === owner.pid, signal);
    const status = await snapshot(root, "start");
    if (status.running) return status;
    throw Error("Hikoo 桌面启动后退出。");
  } catch (error) {
    owner.kill("SIGTERM");
    if (owner.pid) await stop(root, owner.pid);
    throw Object.assign(error.name === "TimeoutError" ? Error("等待 Hikoo 桌面就绪超时。") : error,
      { status: await snapshot(root, "start") });
  }
}

async function main(action, args) {
  if (action === "_serve") return supervise(...args);
  const options = { dir: { type: "string" }, ...(action === "start" && { app: { type: "string" },
    "bundled-plugins": { type: "string" }, "remote-debugging-port": { type: "string" }, "timeout-ms": { type: "string" } }),
    ...(action === "stop" && { cleanup: { type: "boolean" } }) };
  const { values } = parseArgs({ args, options });
  if (action === "start") return startIsolated(await application(values.app),
    { dir: values.dir, bundled: values["bundled-plugins"], timeout: Number(values["timeout-ms"] ?? 20_000),
      remoteDebuggingPort: values["remote-debugging-port"] === undefined ? undefined : Number(values["remote-debugging-port"]) });
  if (!values.dir || (action !== "status" && action !== "stop")) throw Error("Use start, status --dir, or stop --dir [--cleanup].");
  const { root } = await rootDirectory(values.dir, false);
  const run = await ownedRun(root);
  if (action === "status") {
    await checkLayout(root);
    return snapshot(root, action);
  }
  const status = await stop(root);
  if (values.cleanup) {
    if (!run.createdRoot) throw Object.assign(Error("该目录由调用者创建，已停止实例并保留目录。"), { status });
    await rm(root, { recursive: true });
  }
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const [action, ...args] = process.argv.slice(2);
  try {
    const result = await main(action, args);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    if (action === "_serve") console.error(error);
    else console.log(JSON.stringify({ running: false, electronPid: null, daemonPid: null, rootDir: null, hikooHome: null,
      logFile: null, appTitle: null, errorCount: 0, ...error.status, action: action ?? null, ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
