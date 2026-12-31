import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import crossSpawn from "cross-spawn";
import { constants as fsConstants, statSync } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, win32 } from "node:path";
import { resolveElectronNodeExecPath } from "./macos-bundle.js";

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stdoutTruncated?: boolean;
  stderr: string;
  timedOut: boolean;
  terminationConfirmed?: boolean;
  error?: string;
}

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  independentLifecycle?: boolean;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  headAndTail?: boolean;
  stopTreeOnExit?: boolean;
  signal?: AbortSignal;
  onOutput?: (chunk: Buffer) => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;

export interface EnsureMacLoginShellPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  loginShell?: string;
  timeoutMs?: number;
  exec?: (shell: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>;
  isExecutable?: (filePath: string) => Promise<boolean>;
  force?: boolean;
}

const loginPaths = new WeakMap<NodeJS.ProcessEnv, { pending: boolean; path: Promise<string | undefined> }>();
const PATH_SENTINEL = "__HIKOO_LOGIN_PATH__";
const LOGIN_SHELLS = new Set([
  "/bin/zsh", "/bin/bash", "/opt/homebrew/bin/zsh", "/opt/homebrew/bin/bash", "/usr/local/bin/zsh", "/usr/local/bin/bash",
]);

function systemLoginShell(): string {
  try { return userInfo().shell ?? ""; } catch { return ""; }
}

const execLoginShell: NonNullable<EnsureMacLoginShellPathOptions["exec"]> = (shell, args, { env, timeoutMs }) =>
  new Promise((resolveOutput, reject) => {
    const child = execFile(shell, args, {
      env, timeout: timeoutMs, maxBuffer: 256 * 1024, killSignal: "SIGKILL", shell: false,
    }, (error, stdout) => error ? reject(error) : resolveOutput(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });

export async function ensureMacLoginShellPath({
  platform = process.platform, env = process.env, homeDir, loginShell, timeoutMs = 8_000,
  exec = execLoginShell, isExecutable = isExecutableFile, force = false,
}: EnsureMacLoginShellPathOptions = {}): Promise<string | undefined> {
  if (platform !== "darwin") return env.PATH;
  const cached = loginPaths.get(env);
  if (cached && (cached.pending || !force)) return cached.path;

  let parsed = false;
  const path = (async () => {
    let loginPath = "";
    try {
      const preferred = env.SHELL?.trim() || (loginShell ?? systemLoginShell());
      const candidates = new Set([preferred, "/bin/zsh", "/bin/bash"]);
      for (const shell of candidates) {
        if (!LOGIN_SHELLS.has(shell) || !(await isExecutable(shell))) continue;
        const shellEnv: NodeJS.ProcessEnv = { ...env, SHELL: shell, TERM: "dumb", DISABLE_AUTO_UPDATE: "true" };
        delete shellEnv.ELECTRON_RUN_AS_NODE;
        const output = await exec(shell, ["-ilc", `printf '${PATH_SENTINEL}%s${PATH_SENTINEL}' "$PATH"`],
          { env: shellEnv, timeoutMs });
        const start = output.indexOf(PATH_SENTINEL);
        if (start !== -1) {
          const content = start + PATH_SENTINEL.length, end = output.indexOf(PATH_SENTINEL, content);
          if (end !== -1) {
            loginPath = output.slice(content, end);
            parsed = true;
          }
        }
        break;
      }
    } catch {
      // Shell startup is best effort. Common tool directories still work without it.
    }
    const home = homeDir ?? env.HOME ?? homedir();
    const fallback = [".local/bin", ".volta/bin", ".fnm/current/bin", ".local/share/mise/shims", ".bun/bin", ".npm-global/bin", "Library/pnpm"];
    const nvmRoot = join(home, ".nvm", "versions", "node");
    const versions = await readdir(nvmRoot).catch(() => []);
    const nvmBins = versions.filter(version => /^v\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map(version => join(nvmRoot, version, "bin"));
    const entries = [...(env.PATH ?? "").split(":"), ...loginPath.split(":"),
      "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", ...fallback.map(dir => join(home, dir)), ...nvmBins];
    env.PATH = [...new Set(entries.filter(entry => entry && !/[\0\r\n]/.test(entry)))].join(":");
    return env.PATH;
  })().catch(() => env.PATH).finally(() => {
    const current = loginPaths.get(env);
    if (current?.path !== path) return;
    if (parsed) current.pending = false;
    else loginPaths.delete(env);
  });
  loginPaths.set(env, { pending: true, path });
  return path;
}

const windowsBatch = /\.(?:cmd|bat)$/i;
const windowsJobHelperEnv = "HIKOO_WIN_JOB_HELPER";

export function configureWindowsJobHelper(helperPath?: string): void {
  if (helperPath) process.env[windowsJobHelperEnv] = helperPath;
  else delete process.env[windowsJobHelperEnv];
}

export function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  const key = Object.keys(env).find(key => key.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

function windowsPathEntries(env: NodeJS.ProcessEnv): string[] {
  const path = env.PATH ?? env.Path ?? windowsEnvValue(env, "PATH") ?? "";
  return path.split(";").map(dir => dir.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  return (env.PATHEXT ?? windowsEnvValue(env, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
    .split(";").map(ext => ext.trim().toLowerCase()).filter(Boolean);
}

function windowsExecutableSuffixes(command: string, extensions: string[], explicitPath = false): string[] {
  const extension = win32.extname(command).toLowerCase();
  if (extensions.includes(extension) || (explicitPath && extension)) return [""];
  return explicitPath ? [...extensions, ""] : extensions;
}

function windowsFile(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

interface WindowsExecutableOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  extraDirs?: string[];
  isFile?: (path: string) => boolean;
}

export function findWindowsExecutable(command: string, {
  cwd = process.cwd(), env = process.env, extraDirs = [], isFile = windowsFile,
}: WindowsExecutableOptions = {}): string | undefined {
  const explicitPath = /[\\/]|^[a-z]:/i.test(command);
  const dirs = explicitPath ? [""] : [...windowsPathEntries(env), ...extraDirs];
  const extensions = windowsExecutableSuffixes(command, windowsPathExtensions(env), explicitPath);
  for (const dir of dirs) {
    const base = win32.resolve(cwd, dir, command);
    for (const ext of extensions) {
      const file = base + ext;
      if (!isFile(file)) continue;
      if (windowsBatch.test(file)) {
        const sibling = file.slice(0, -4) + ".exe";
        if (isFile(sibling)) return sibling;
      }
      return file;
    }
  }
}

const npmShimHead = ["echo off", "goto start", ":find_dp0", "set dp0=%~dp0", "exit /b", ":start", "setlocal", "call :find_dp0"];
const npmNodeDeclarations = ['if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ") else (", 'set "_prog=node"', ")"];
const shimPathext = "set pathext=%pathext:;.js;=;%";
const npmShimForward = /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & (?:set pathext=%pathext:;\.js;=;% & )?/i;
const shimInvocation = /^("[^"]+"|node(?:\.exe)?)\s+(?:(.*?)\s+)?"([^"]+)"\s+%\*$/i;
const shimDirectory = /^(?:%dp0%|%~dp0)[\\/]?/i;
const shellMetacharacters = /[%!^&|<>]/;
const absoluteShimPath = (path: string) => isAbsolute(path) || win32.isAbsolute(path);
const nodePathAssignment = /^set (?:"NODE_PATH=([^"]*)"|NODE_PATH=([^"]*))$/i;

function shimNodePath(line: string | undefined) {
  const match = nodePathAssignment.exec(line ?? "");
  return match?.[1] ?? match?.[2];
}

function parseShimInvocation(line: string | undefined) {
  const match = shimInvocation.exec(line ?? "");
  if (!match) return;
  const [, program, options = "", script] = match;
  const declaredNode = program!.replace(/^"|"$/g, "");
  const namedNode = declaredNode.toLowerCase();
  const knownProgram = namedNode === "%_prog%" || /^%~dp0[\\/]node\.exe$/i.test(declaredNode) || /^node(?:\.exe)?$/i.test(declaredNode);
  if (!knownProgram && (!absoluteShimPath(declaredNode) || !/^node(?:\.exe)?$/i.test(win32.basename(declaredNode)) ||
    shellMetacharacters.test(declaredNode))) return;
  const relative = shimDirectory.test(script!);
  const target = relative ? script!.replace(shimDirectory, "") : script!;
  if (!target || !relative && !absoluteShimPath(target) || shellMetacharacters.test(target)) return;
  const extension = win32.extname(target);
  if (extension && !/^\.[cm]?js$/i.test(extension)) return;
  const tokens = options.match(/(?:[^\s"]+|"[^"]*")+|\s+/g) ?? [];
  if (tokens.join("") !== options || shellMetacharacters.test(options)) return;
  const flags = tokens.filter(token => !/^\s/.test(token)).map(token => token.replaceAll('"', ""));
  if (flags.length && !flags[0]?.startsWith("-") || flags.some(arg => /^(?:-[ep]|--(?:eval|print))(?:$|=)/.test(arg))) return;
  return { program: declaredNode, namedNode, flags, script: script!, target, relative };
}

function parseNodeShim(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim().replace(/^@/, "")).filter(Boolean);
  const lower = lines.map(line => line.toLowerCase());
  const npm = npmShimHead.every((line, index) => lower[index] === line);
  const offset = npm ? npmShimHead.length : lower[0] === "setlocal" ? 1 : 0;
  let body = lines.slice(offset);
  const prependPath = /^set "PATH=(.+)[:;]%PATH%"$/i.exec(body[0] ?? "")?.[1];
  if (prependPath !== undefined) body = body.slice(1);
  let nodePath = shimNodePath(body[0]);
  if (nodePath !== undefined) body = body.slice(1);
  else if (body[0]?.toLowerCase() === "if not defined node_path (") {
    const [, empty, alternate, populated, close] = body;
    nodePath = shimNodePath(empty);
    if (nodePath === undefined || alternate?.toLowerCase() !== ") else (" || close !== ")" ||
      shimNodePath(populated) !== nodePath + ";%NODE_PATH%") return;
    nodePath += ";%NODE_PATH%";
    body = body.slice(5);
  }

  let invocation: ReturnType<typeof parseShimInvocation>;
  if (npm) {
    const declarations = body.slice(0, -1).map(line => line.toLowerCase()).filter(line => line !== shimPathext);
    const forward = body.at(-1) ?? "";
    if (declarations.length !== npmNodeDeclarations.length ||
      !declarations.every((line, index) => line === npmNodeDeclarations[index]) || !npmShimForward.test(forward)) return;
    invocation = parseShimInvocation(forward.replace(npmShimForward, ""));
    if (invocation?.namedNode !== "%_prog%") return;
  } else if (body.length === 1) {
    invocation = parseShimInvocation(body[0]);
    if (invocation?.namedNode === "%_prog%") return;
  } else {
    const [exists, local, alternate, ...fallback] = body;
    if (exists?.toLowerCase() !== 'if exist "%~dp0\\node.exe" (' || alternate?.toLowerCase() !== ") else (") return;
    if (fallback[0]?.toLowerCase() === "setlocal") fallback.shift();
    if (fallback[0]?.toLowerCase() === shimPathext) fallback.shift();
    const first = parseShimInvocation(local);
    invocation = parseShimInvocation(fallback[0]);
    if (fallback.length !== 2 || fallback[1] !== ")" || first?.namedNode !== "%~dp0\\node.exe" ||
      !invocation || !/^node(?:\.exe)?$/.test(invocation.namedNode) ||
      first.script !== invocation.script || JSON.stringify(first.flags) !== JSON.stringify(invocation.flags)) return;
  }
  if (invocation) return { ...invocation, nodePath, prependPath };
}

const resolveShimRelative = (path: string, directory: string) => resolve(directory, path.replaceAll("\\", "/"));
const resolveShimPath = (path: string, directory: string) =>
  shimDirectory.test(path) ? resolveShimRelative(path.replace(shimDirectory, ""), directory) : path;

/** Resolves a generated Node command shim without executing any batch lines. */
export async function resolveWindowsCmdShim(filePath: string, { env, platform = process.platform }: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform;
} = {}): Promise<{ command: string; argsPrefix: string[]; env?: NodeJS.ProcessEnv } | undefined> {
  if (platform !== "win32" || !/\.cmd$/i.test(filePath)) return;
  const info = await stat(filePath).catch(() => undefined);
  if (!info?.isFile() || info.size > 64 * 1024) return;
  const content = await readFile(filePath).catch(() => undefined);
  if (!content || content.length > 64 * 1024 || content.includes(0)) return;
  const shim = parseNodeShim(content.toString("utf8"));
  if (!shim) return;
  const directory = dirname(resolve(filePath));
  const entry = shim.relative ? resolveShimRelative(shim.target, directory) : shim.target;
  if (!(await stat(entry).catch(() => undefined))?.isFile()) return;
  const baseEnv = env ?? process.env;
  const currentPath = baseEnv.PATH ?? baseEnv.Path;
  let overrides: NodeJS.ProcessEnv | undefined;
  const prepend = shim.prependPath?.split(";").filter(Boolean).map(path => resolveShimPath(path, directory));
  if (prepend?.some(path => shellMetacharacters.test(path))) return;
  const pathEntries = prepend && [...prepend, currentPath].filter(Boolean);
  if (pathEntries) overrides = { PATH: pathEntries.join(";") };
  if (shim.nodePath !== undefined) {
    const paths = shim.nodePath.split(";").map(path => /^%NODE_PATH%$/i.test(path)
      ? baseEnv.NODE_PATH ?? "" : resolveShimPath(path, directory));
    if (paths.some(path => shellMetacharacters.test(path))) return;
    overrides = { ...overrides, NODE_PATH: paths.filter(Boolean).join(";") };
  }
  const explicitNode = absoluteShimPath(shim.program) || shimDirectory.test(shim.program)
    ? resolveShimPath(shim.program, directory) : undefined;
  const localNode = explicitNode ?? join(directory, "node.exe");
  const lookupEnv = pathEntries ? { ...baseEnv, PATH: pathEntries.join(delimiter) } : baseEnv;
  const node = await isExecutableFile(localNode) ? localNode : explicitNode ? undefined
    : (await findPathExecutables(["node.exe", "node"], { env: lookupEnv })).find(path => !/\.(?:cmd|bat)$/i.test(path));
  if (explicitNode && !node) return;
  const command = node ?? resolveElectronNodeExecPath();
  if (!node && process.versions.electron) overrides = { ...overrides, ELECTRON_RUN_AS_NODE: "1" };
  return { command, argsPrefix: [...shim.flags, entry], ...(overrides && { env: { ...baseEnv, ...overrides } }) };
}

function quoteWindowsBatchArg(arg: string): string {
  let quoted = '"', backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes++;
      continue;
    }
    quoted += char === '"' ? "\\".repeat(backslashes * 2) + '""' : "\\".repeat(backslashes) + char;
    backslashes = 0;
  }
  return quoted + "\\".repeat(backslashes * 2) + '"';
}

export function planWindowsProcess(command: string, args: string[], options: WindowsExecutableOptions = {}) {
  return windowsLaunch(findWindowsExecutable(command, options) ?? command, args, options.env ?? process.env);
}

function windowsLaunch(file: string, args: string[], env: NodeJS.ProcessEnv) {
  if (!windowsBatch.test(file)) return { command: file, args, verbatim: false };
  if (file.includes('"') || [file, ...args].some(arg => /[\0\r\n]/.test(arg)))
    throw new Error("Windows command scripts require single-line arguments.");
  // Batch shims may parse %* again. Keep arguments quoted and neutralize percent expansion.
  const line = [`"${file}"`, ...args.map(quoteWindowsBatchArg)].join(" ").replaceAll("%", "%%cd:~,%");
  return {
    command: windowsEnvValue(env, "COMSPEC") || "cmd.exe",
    args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

/** Resolves batch launchers in the host before a child or external terminal starts. */
export async function resolveWindowsLaunch(command: string, args: string[], {
  cwd, env, platform = process.platform,
}: Pick<SpawnOptions, "cwd" | "env"> & { platform?: NodeJS.Platform } = {}) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) return { command, args, env };
  const file = isAbsolute(command) ? command : /[\\/]/.test(command)
    ? resolve(cwd instanceof URL ? fileURLToPath(cwd) : cwd ?? ".", command)
    : (await findPathExecutables([command], { env }))[0];
  if (!file) return { command, args, env };
  const native = join(dirname(file), basename(file, extname(file)) + ".exe");
  if (await isExecutableFile(native)) return { command: native, args, env };
  const shim = await resolveWindowsCmdShim(file, { env, platform });
  return shim ? { command: shim.command, args: [...shim.argsPrefix, ...args], env: shim.env ?? env }
    : { command: file, args, env };
}

/** Prepare a resolved CLI entry for callers that manage their own child process. */
export async function prepareSpawn(command: string, args: string[], {
  cwd, env, platform = process.platform,
}: { cwd: string; env: NodeJS.ProcessEnv; platform?: NodeJS.Platform }) {
  if (platform !== "win32" || !windowsBatch.test(command)) {
    return { command, args, env, windowsVerbatimArguments: false };
  }
  const resolved = await resolveWindowsLaunch(command, args, { cwd, env, platform });
  const launchEnv = resolved.env ?? env;
  const launch = windowsLaunch(resolved.command, resolved.args, launchEnv);
  return { command: launch.command, args: launch.args, env: launchEnv, windowsVerbatimArguments: launch.verbatim };
}

/** Owns a POSIX process group or a Windows job when the native helper is available. */
export async function spawnOwned(
  command: string, args: string[], { independentLifecycle = false, ...options }: SpawnOptions & { independentLifecycle?: boolean } = {},
): Promise<ChildProcess> {
  const windows = process.platform === "win32";
  const spawnOptions: SpawnOptions = { ...options, shell: false, windowsHide: true, detached: !windows || options.detached === true };
  if (windows) {
    const cwd = typeof options.cwd === "string" ? options.cwd : options.cwd && fileURLToPath(options.cwd);
    command = findWindowsExecutable(command, { cwd, env: options.env, extraDirs: [cwd ?? process.cwd()] }) ?? command;
    if (windowsBatch.test(command)) {
      const resolved = await resolveWindowsLaunch(command, args, spawnOptions);
      ({ command, args } = resolved);
      spawnOptions.env = resolved.env;
      if (windowsBatch.test(command) && [command, ...args].some((arg) => /[\r\n]/.test(arg))) {
        throw new Error("Windows command scripts require single-line arguments.");
      }
    }
    const helper = process.env[windowsJobHelperEnv];
    if (!independentLifecycle && options.detached !== true && helper && win32.isAbsolute(helper) && windowsFile(helper)) {
      const launch = windowsLaunch(command, args, spawnOptions.env ?? process.env);
      const child = spawn(helper, ["--job", String(process.pid), ...(launch.verbatim ? ["--verbatim"] : []),
        "--", launch.command, ...launch.args], { ...spawnOptions, argv0: undefined, windowsVerbatimArguments: false });
      await once(child, "spawn");
      return child;
    }
  }
  const child = crossSpawn(command, args, spawnOptions);
  await once(child, "spawn");
  return child;
}

/** Returns true only when the owned process tree was confirmed stopped. */
export async function stopOwned(child: ChildProcess, { graceMs = 500 }: { graceMs?: number } = {}): Promise<boolean> {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  const pid = child.pid;
  if (!pid) return false;
  if (process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) return true;
  return stopOwnedPid(pid, { graceMs });
}

/** Stops a process tree after the caller has established ownership. */
export async function stopOwnedPid(pid: number, { pgid = pid, graceMs = 500 }: { pgid?: number; graceMs?: number } = {}): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (process.platform === "win32") {
    return new Promise((done) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 2_000 }, (error) => done(!error || !isProcessAlive(pid)));
    });
  }
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    try { process.kill(-pgid, signal); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      // Darwin may still report EPERM while a signalled group is disappearing.
      // Keep probing within the existing deadline and confirm only on ESRCH.
      if (signal === 0 && code === "EPERM") return true;
      throw error;
    }
  };
  try {
    if (!signalGroup("SIGTERM")) return true;
    const waitForExit = async (timeoutMs: number) => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        await delay(Math.min(50, deadline - performance.now()));
        if (!signalGroup(0)) return true;
      }
      return !signalGroup(0);
    };
    if (await waitForExit(graceMs)) return true;
    if (!signalGroup("SIGKILL")) return true;
    return await waitForExit(1_000);
  } catch { return false; }
}

export async function runProcess(
  command: string, args: string[] = [], options: RunProcessOptions = {},
): Promise<ProcessResult> {
  const base = { code: null, signal: null, stdout: "", stderr: "", timedOut: false };
  let child: ChildProcess;
  try {
    options.signal?.throwIfAborted();
    child = await spawnOwned(command, args, {
      cwd: options.cwd, env: options.env, independentLifecycle: options.independentLifecycle, stdio: "pipe",
    });
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
  return new Promise((resolveResult) => {
    const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutTruncated = false;
    const collect = (chunks: Buffer[]) => {
      let size = 0;
      let omitted = 0;
      let tail = Buffer.alloc(0);
      const headLimit = options.headAndTail ? Math.min(16 * 1024, Math.floor(max / 4)) : max;
      const tailLimit = options.headAndTail ? max - headLimit : 0;
      const push = (chunk: Buffer) => {
        if (tailLimit) {
          const head = chunk.subarray(0, Math.max(0, headLimit - size));
          const rest = chunk.subarray(head.length);
          size += head.length;
          if (head.length) chunks.push(head);
          if (rest.length) {
            const combined = Buffer.concat([tail, rest]);
            omitted += Math.max(0, combined.length - tailLimit);
            tail = combined.subarray(Math.max(0, combined.length - tailLimit));
          }
          return;
        }
        if (chunks === stdout && chunk.length > max - size) stdoutTruncated = true;
        if (size >= max) return;
        const slice = chunk.subarray(0, max - size);
        options.onOutput?.(slice);
        chunks.push(slice);
        size += slice.length;
      };
      const output = () => Buffer.concat([...chunks, ...(omitted ? [Buffer.from("\n[... " + omitted + " bytes omitted ...]\n")] : []), tail]).toString();
      return { push, output, truncated: () => omitted > 0 };
    };
    const capturedOut = collect(stdout);
    const capturedErr = collect(stderr);
    let stopping = false;
    const finish = (partial: Partial<ProcessResult>) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      resolveResult({ ...base, code: child.exitCode, signal: child.signalCode,
        stdout: capturedOut.output(), ...(stdoutTruncated || capturedOut.truncated() ? { stdoutTruncated } : {}),
        stderr: capturedErr.output(), ...partial });
    };
    const stop = async (timedOut: boolean) => {
      if (stopping) return;
      stopping = true;
      finish({ timedOut, terminationConfirmed: await stopOwned(child),
        ...(!timedOut ? { error: "Process aborted." } : {}) });
    };
    const abort = () => { void stop(false); };
    const timer = setTimeout(() => { void stop(true); }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout?.on("data", capturedOut.push);
    child.stderr?.on("data", capturedErr.push);
    child.once("error", (error) => { if (!stopping) finish({ error: error.message }); });
    child.once("close", () => {
      if (stopping) return;
      if (!options.stopTreeOnExit) { finish({}); return; }
      stopping = true;
      void stopOwned(child).then(terminationConfirmed => finish({ terminationConfirmed }));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.stdin);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return true;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findPathExecutables(
  names: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    extraDirs?: string[];
  } = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const windows = process.platform === "win32";
  const pathEntries = windows ? windowsPathEntries(env) : (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const dirs = [...pathEntries, ...(options.extraDirs ?? [])];
  const extensions = windows ? windowsPathExtensions(env) : [""];

  const found: string[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of windows ? windowsExecutableSuffixes(name, extensions) : extensions) {
        const candidate = join(dir, name + ext);
        if (!(await isExecutableFile(candidate))) continue;
        const resolved = await realpath(candidate).catch(() => resolve(candidate));
        const key = windows ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(resolved);
      }
    }
  }

  return found;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return signalTargetExists(pid);
}

export function isProcessGroupAlive(pgid: number): boolean {
  return process.platform !== "win32" && Number.isInteger(pgid) && pgid > 1 && signalTargetExists(-pgid);
}

function signalTargetExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Politely asks a macOS app to quit via AppleScript and waits until it exits (never force-kills). */
export async function quitMacApp(
  identifier: string,
  options: { byBundleId?: boolean; timeoutMs?: number; pollIntervalMs?: number; run?: typeof runProcess } = {},
): Promise<boolean> {
  const run = options.run ?? runProcess;
  const timeoutMs = options.timeoutMs ?? 6_000;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  const app = `application ${options.byBundleId === false ? "" : "id "}${JSON.stringify(identifier)}`;
  const runningState = async (budget: number): Promise<boolean | undefined> => {
    const res = await run("/usr/bin/osascript", ["-e", `${app} is running`], {
      timeoutMs: Math.min(3_000, Math.max(500, budget)),
    });
    if (res.code !== 0 || res.timedOut || res.error) return undefined;
    return res.stdout.trim() === "true";
  };
  const running = await runningState(timeoutMs);
  if (running !== true) return running === false;
  const deadline = Date.now() + timeoutMs;
  const quit = await run("/usr/bin/osascript", ["-e", `if ${app} is running then tell ${app} to quit`], {
    timeoutMs: Math.max(500, deadline - Date.now()),
  });
  if (quit.code !== 0 || quit.timedOut || quit.error) return false;
  while (Date.now() < deadline) {
    if ((await runningState(deadline - Date.now())) === false) return true;
    await delay(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }
  return (await runningState(500)) === false;
}

export function buildIsolatedEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {},
  platform = process.platform,
): Record<string, string> {
  const allowPattern =
    /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|SHELL|LANG|LC_[A-Z_]+|TZ|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(?:HTTPS?|ALL|NO)_PROXY)$/i;
  const env: Record<string, string> = {};
  const windows = platform === "win32";
  const windowsEnv = /^(USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|USERNAME|SYSTEMDRIVE|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|COMMONPROGRAMFILES(?:\(X86\))?|TEMP|TMP|PSMODULEPATH|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|HIKOO_WIN_JOB_HELPER)$/i;
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string" && (allowPattern.test(key) || (windows && windowsEnv.test(key)))) {
      env[windows ? key.toUpperCase() : key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    const name = windows ? key.toUpperCase() : key;
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}
