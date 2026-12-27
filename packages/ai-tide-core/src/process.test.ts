import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildIsolatedEnv, ensureMacLoginShellPath, findPathExecutables, planWindowsProcess, prepareSpawn, resolveWindowsCmdShim, resolveWindowsLaunch, runProcess, stopOwned, stopOwnedPid } from "./process.js";

test("Windows launch resolves PATHEXT and prefers a native sibling to a CLI script", () => {
  const directory = "C:\\Users\\测试 用户\\O'Neil's (Repo)";
  const script = directory + "\\fixture.cmd", native = directory + "\\fixture.exe";
  const files = new Set([script, native]);
  const options = {
    cwd: "C:\\Workspace",
    env: { Path: '"' + directory + '"', PathExt: ".CMD;.EXE", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    isFile: (file: string) => files.has(file),
  };
  for (const command of ["fixture", script, script.replaceAll("\\", "/")])
    deepStrictEqual(planWindowsProcess(command, ["中文"], options), { command: native, args: ["中文"], verbatim: false });

  files.delete(native);
  const launch = planWindowsProcess("fixture", ["two words", 'say "hello"', "a&b|100%", "C:\\a b\\"], options);
  strictEqual(launch.command, options.env.ComSpec);
  strictEqual(launch.verbatim, true);
  deepStrictEqual(launch.args, ["/d", "/e:on", "/v:off", "/s", "/c",
    '""' + script + '" "two words" "say ""hello""" "a&b|100%%cd:~,%" "C:\\a b\\\\""']);
});

test("Windows launch selects the executable npm shim in three installation layouts", () => {
  const base = "C:\\Users\\测试 用户\\npm\\codex";
  const cwd = "C:\\Workspace";
  const env = { Path: "C:\\Users\\测试 用户\\npm", PathExt: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const args = ["--version"];
  const layouts = [[base, base + ".cmd", base + ".ps1"], [base, base + ".cmd", base + ".exe"], [base + ".cmd"]];
  const batch = { command: env.ComSpec, args: ["/d", "/e:on", "/v:off", "/s", "/c", '""' + base + '.cmd" "--version""'], verbatim: true };
  const launches = layouts.map(files => planWindowsProcess("codex", args, { cwd, env, isFile: path => files.includes(path) }));
  deepStrictEqual(launches, [batch, { command: base + ".exe", args, verbatim: false }, batch]);
});

test("Windows launch and PATH discovery apply PATHEXT to dotted command names", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hikoo-windows-path-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "fixture.v2.cmd");
  await writeFile(script, "", { mode: 0o700 });
  await writeFile(join(directory, "fixture.v2"), "#!/bin/sh\n");

  const base = "C:\\Tools\\fixture.v2";
  const launch = planWindowsProcess("fixture.v2", [], {
    cwd: "C:\\Workspace", env: { Path: "C:\\Tools", PathExt: ".CMD" },
    isFile: path => path === base || path === base + ".cmd",
  });
  strictEqual(launch.verbatim, true);
  strictEqual(launch.command, "cmd.exe");
  strictEqual(launch.args.at(-1), '""' + base + '.cmd""');

  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const env = { Path: join(directory, "stale"), PATH: directory, PathExt: ".EXE", PATHEXT: ".CMD" };
    deepStrictEqual(await findPathExecutables(["fixture.v2"], { env }), [await realpath(script)]);
  } finally { Object.defineProperty(process, "platform", { value: platform }); }
});

test("Windows scripts reject line breaks and isolated env gives case-insensitive precedence to session variables", () => {
  for (const argument of ["first\rsecond", "first\nsecond"]) {
    throws(() => planWindowsProcess("fixture.bat", [argument], { isFile: () => false }), /single-line/);
  }
  const env = { Path: "C:\\Bin", SystemRoot: "C:\\Windows", UserProfile: "C:\\Users\\Alice",
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", Temp: "C:\\Temp", Tmp: "C:\\Temp",
    PSModulePath: "C:\\Modules", "ProgramFiles(x86)": "C:\\Program Files (x86)", NODE_OPTIONS: "--inspect",
    HIKOO_WIN_JOB_HELPER: "C:\\Hikoo\\hikoo-pty-helper.exe" };
  deepStrictEqual(buildIsolatedEnv(env, { TEMP: "C:\\Session", tmp: "C:\\Session", path: "C:\\Session\\Bin" }, "win32"), {
    PATH: "C:\\Session\\Bin", SYSTEMROOT: env.SystemRoot, USERPROFILE: env.UserProfile, LOCALAPPDATA: env.LOCALAPPDATA,
    TEMP: "C:\\Session", TMP: "C:\\Session", PSMODULEPATH: env.PSModulePath, "PROGRAMFILES(X86)": env["ProgramFiles(x86)"],
    HIKOO_WIN_JOB_HELPER: env.HIKOO_WIN_JOB_HELPER,
  });
});

test("Windows stop confirms a process that exited before taskkill and keeps failure for a live process", async t => {
  const pid = 42_424;
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const execFile = t.mock.method(childProcess, "execFile", (file: string, args: string[], _options: unknown, callback: (error: Error) => void) => {
    strictEqual(file, "taskkill.exe");
    deepStrictEqual(args, ["/PID", String(pid), "/T", "/F"]);
    callback(Object.assign(new Error("taskkill failed"), { code: 128 }));
  });
  let alive = true;
  const kill = t.mock.method(process, "kill", (target: number, signal: number) => {
    strictEqual(target, pid);
    strictEqual(signal, 0);
    if (!alive) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    return true;
  });
  const platform = process.platform;
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    strictEqual(await stopOwnedPid(pid), false);
    alive = false;
    strictEqual(await stopOwnedPid(pid), true);
    strictEqual(execFile.mock.callCount(), 2);
    strictEqual(kill.mock.callCount(), 2);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    kill.mock.restore();
    execFile.mock.restore();
    syncBuiltinESMExports();
  }
});

test("macOS PATH keeps existing precedence, reads the login PATH, and coalesces callers", { skip: process.platform === "win32" }, async t => {
  const tools = await mkdtemp(join(tmpdir(), "hikoo-path-"));
  t.after(() => rm(tools, { recursive: true, force: true }));
  const command = join(tools, "fixture-tool");
  await writeFile(command, "", { mode: 0o700 });
  const env = { HOME: "/fixture-home", PATH: "/first::/broken\nentry:/second:/first",
    SHELL: " /usr/local/bin/bash ", ELECTRON_RUN_AS_NODE: "1", TERM: "xterm" };
  const exec = t.mock.fn(async (shell: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => {
    strictEqual(shell, "/usr/local/bin/bash");
    deepStrictEqual(args, ["-ilc", "printf '__HIKOO_LOGIN_PATH__%s__HIKOO_LOGIN_PATH__' \"$PATH\""]);
    deepStrictEqual(options, { env: { HOME: env.HOME, PATH: env.PATH, SHELL: shell, TERM: "dumb", DISABLE_AUTO_UPDATE: "true" }, timeoutMs: 8000 });
    return "rc welcome\n__HIKOO_LOGIN_PATH__" + tools + ":/second:/login:/bad\0path__HIKOO_LOGIN_PATH__\nrc finished";
  });
  const options = { platform: "darwin", env, exec, isExecutable: async () => true } as const;
  const names = await Promise.all([ensureMacLoginShellPath(options), ensureMacLoginShellPath(options)]);
  deepStrictEqual(names, [env.PATH, env.PATH]);
  deepStrictEqual(env.PATH.split(":").slice(0, 6), ["/first", "/second", tools, "/login", "/opt/homebrew/bin", "/opt/homebrew/sbin"]);
  deepStrictEqual(await findPathExecutables(["fixture-tool"], { env }), [await realpath(command)]);
  strictEqual(env.TERM, "xterm");
  strictEqual(env.ELECTRON_RUN_AS_NODE, "1");
  strictEqual(await ensureMacLoginShellPath(options), env.PATH);
  strictEqual(exec.mock.callCount(), 1);
});

test("login shell failure or malformed output uses common directories and rejects an unapproved shell", async () => {
  const home = "/fixture-home";
  for (const shell of ["zsh", "/tmp/other-shell", "/opt/homebrew/bin/fish", "/bin/zsh; ignored"]) {
    const env = { SHELL: shell, PATH: "/existing" };
    const checked: string[] = [];
    const path = await ensureMacLoginShellPath({
      platform: "darwin", env, homeDir: home,
      isExecutable: async candidate => { checked.push(candidate); return candidate === "/bin/bash"; },
      exec: async candidate => {
        strictEqual(candidate, "/bin/bash");
        if (shell === "zsh") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        return "noise __HIKOO_LOGIN_PATH__/partial";
      },
    });
    deepStrictEqual(checked, ["/bin/zsh", "/bin/bash"]);
    strictEqual(path, ["/existing", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
      ...[".local/bin", ".volta/bin", ".fnm/current/bin", ".local/share/mise/shims", ".bun/bin", ".npm-global/bin", "Library/pnpm"]
        .map(dir => join(home, dir))].join(":"));
  }
});

test("macOS PATH uses the account login shell when SHELL is missing", async t => {
  const exec = t.mock.fn(async (_shell: string, _args: string[]) => "__HIKOO_LOGIN_PATH__/bash-tools__HIKOO_LOGIN_PATH__");
  const path = await ensureMacLoginShellPath({
    platform: "darwin", env: { PATH: "/existing" }, homeDir: "/fixture-home",
    loginShell: "/bin/bash", isExecutable: async () => true, exec,
  });
  strictEqual(exec.mock.callCount(), 1);
  const [shell, args] = exec.mock.calls[0].arguments;
  strictEqual(shell, "/bin/bash");
  strictEqual(args[0], "-ilc");
  deepStrictEqual(path?.split(":").slice(0, 2), ["/existing", "/bash-tools"]);
});

test("PATH enrichment is skipped on other platforms and can refresh the macOS cache", async t => {
  const env = { PATH: "/initial", HOME: "/fixture-home" };
  const exec = t.mock.fn(async () => "__HIKOO_LOGIN_PATH__/login__HIKOO_LOGIN_PATH__");
  const options = { env, exec, isExecutable: async () => true };
  for (const platform of ["linux", "win32"] as const)
    strictEqual(await ensureMacLoginShellPath({ ...options, platform }), "/initial");
  strictEqual(exec.mock.callCount(), 0);
  for (const force of [false, true])
    ok((await ensureMacLoginShellPath({ ...options, platform: "darwin", force }))?.includes("/login"));
  strictEqual(exec.mock.callCount(), 2);
});

test("macOS PATH retries a failed login shell and discovers versioned nvm executables", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "hikoo-nvm-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bins = ["v9.2.0", "v22.9.1", "v22.10.0"].map(version => join(home, ".nvm", "versions", "node", version, "bin"));
  await Promise.all(bins.map(bin => mkdir(bin, { recursive: true })));
  const executable = join(bins[2], "fixture-cli");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { PATH: "/initial", HOME: home, SHELL: "/bin/bash" };
  let calls = 0;
  const options = { platform: "darwin" as const, env, isExecutable: async () => true,
    exec: async () => {
      if (++calls === 1) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
      return "__HIKOO_LOGIN_PATH__/received-" + calls + "__HIKOO_LOGIN_PATH__";
    },
  };
  const fallback = (await ensureMacLoginShellPath(options))?.split(":");
  deepStrictEqual(fallback?.filter(path => bins.includes(path)), [...bins].reverse());
  deepStrictEqual(await findPathExecutables(["fixture-cli"], { env }), [await realpath(executable)]);
  ok((await ensureMacLoginShellPath(options))?.split(":").includes("/received-2"));
  await ensureMacLoginShellPath(options);
  strictEqual(calls, 2);
  ok((await ensureMacLoginShellPath({ ...options, force: true }))?.split(":").includes("/received-3"));
});

test("stopOwned waits for disappearance after an EPERM from a group probe", { skip: process.platform === "win32" }, async t => {
  const pid = 123_456;
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const kill = process.kill;
  t.mock.method(process, "kill", (group: number, signal?: NodeJS.Signals | number) => {
    if (group !== -pid) return kill(group, signal);
    signals.push(signal);
    if (signal === "SIGTERM") return true;
    throw Object.assign(new Error("Process group probe"), { code: signals.length === 2 ? "EPERM" : "ESRCH" });
  });
  strictEqual(await stopOwned({ pid } as ChildProcess), true);
  deepStrictEqual(signals, ["SIGTERM", 0, 0]);
});

test("W2-32 npm qwen.cmd forwards Windows multiline argv directly to Node", async t => {
  const root = await mkdtemp(join(tmpdir(), "Users Test User 张三 npm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "node_modules", "@qwen-code", "qwen-code", "cli.cjs");
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const shim = join(root, "qwen.cmd");
  await writeFile(shim, ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')', "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\@qwen-code\\qwen-code\\cli.cjs" %*', ""].join("\r\n"));
  const actualPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", actualPlatform));
  const prompt = '第一行\r\n第二行 "quoted" %PATH% & | ^\nLast';
  const options = { cwd: root, env: { ...process.env, PATH: dirname(process.execPath) } };
  const result = await runProcess(shim, ["--append-system-prompt", prompt], options);
  t.diagnostic(JSON.stringify({ code: result.code, argv: result.stdout, error: result.error }));
  strictEqual(result.code, 0, result.error ?? result.stderr);
  deepStrictEqual(JSON.parse(result.stdout), ["--append-system-prompt", prompt]);
  const custom = join(root, "custom.bat");
  await writeFile(custom, "@ECHO fixture\r\n");
  strictEqual((await runProcess(custom, [prompt], options)).error, "Windows command scripts require single-line arguments.");
});

test("W2-32 parses pnpm and Yarn shims, and checks their structure and entry file", async t => {
  const root = await mkdtemp(join(tmpdir(), "users 工具-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "node_modules", "tool.js"), file = join(root, "tool.cmd"), nodeModules = dirname(entry);
  await mkdir(nodeModules);
  await writeFile(entry, "");
  const run = 'node --preserve-symlinks "%~dp0\\node_modules\\tool.js" %*';
  const junction = '"%~dp0\\node.exe" --preserve-symlinks "%~dp0\\node_modules\\tool.js" %*';
  const lines = ['@IF EXIST "%~dp0\\node.exe" (', junction, ') ELSE (', '@SET PATHEXT=%PATHEXT:;.JS;=;%', run, ')'];
  const pnpm = ['@SETLOCAL', '@IF NOT DEFINED NODE_PATH (', '@SET "NODE_PATH=%~dp0\\node_modules"', ') ELSE (',
    '@SET "NODE_PATH=%~dp0\\node_modules;%NODE_PATH%"', ')', ...lines].join("\r\n");
  const resolveShim = () => resolveWindowsCmdShim(file, { platform: "win32", env: { PATH: dirname(process.execPath), NODE_PATH: "existing" } });
  for (const text of [pnpm, lines.join("\r\n"), "@" + run]) {
    await writeFile(file, text);
    deepStrictEqual((await resolveShim())?.argsPrefix, ["--preserve-symlinks", entry]);
  }
  await writeFile(file, pnpm);
  strictEqual((await resolveShim())?.env?.NODE_PATH, nodeModules + ";existing");
  for (const invalid of [pnpm + "\r\n@echo additional command", pnpm.replaceAll("tool.js", "missing.js")]) {
    await writeFile(file, invalid);
    strictEqual(await resolveShim(), undefined);
  }
});

test("W2-32 B1 runs the npm cmd-shim 4.1, 5.0 and 6.0 template with multiline arguments", async t => {
  const root = await mkdtemp(join(tmpdir(), "Users Test User 技能配置 npm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "node_modules", "tool", "bin", "cli.js"), file = join(root, "tool.cmd");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  // npm/cmd-shim v4.1.0, v5.0.0 and v6.0.3 emit this same Node dispatch.
  await writeFile(file, ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\tool\\bin\\cli.js" %*', ""].join("\r\n"));
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", original));
  const prompt = '第一行\r\n第二行 "quoted" %PATH% & | ^\nLast';
  const result = await runProcess(file, [prompt], { cwd: root, env: { ...process.env, PATH: dirname(process.execPath) } });
  t.diagnostic(JSON.stringify({ code: result.code, stdout: result.stdout, error: result.error }));
  strictEqual(result.code, 0, result.error ?? result.stderr);
  deepStrictEqual(JSON.parse(result.stdout), [prompt]);
});

test("W2-32 B1 resolves pnpm 10.31 PATH, absolute Node and extensionless entry", async t => {
  const root = await mkdtemp(join(tmpdir(), "Users Test User 技能配置 pnpm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "tool.cmd"), entry = join(root, "node_modules", "tool", "bin", "cli");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "");
  const prepend = "C:\\Tools\\Node Bin;D:\\工具\\bin", nodePath = "C:\\Users\\Test User\\技能配置\\node_modules";
  const env = { PATH: dirname(process.execPath), NODE_PATH: "existing" };
  // Output of pnpm 10.31 generateCmdShim with prependToPath and nodePath.
  const header = ["@SETLOCAL", '@SET "PATH=' + prepend + ':%PATH%"', "@IF NOT DEFINED NODE_PATH (",
    '  @SET "NODE_PATH=' + nodePath + '"', ") ELSE (", '  @SET "NODE_PATH=' + nodePath + ';%NODE_PATH%"', ")"];
  const args = '--no-warnings "%~dp0\\node_modules\\tool\\bin\\cli" %*';
  const conditional = [...header, '@IF EXIST "%~dp0\\node.exe" (', '  "%~dp0\\node.exe" ' + args, ") ELSE (",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%", "  node " + args, ")", ""].join("\r\n");
  const explicit = [...header, '@"' + process.execPath + '" ' + args, ""].join("\r\n");
  const results = [];
  for (const contents of [conditional, explicit]) {
    await writeFile(file, contents);
    results.push(await resolveWindowsCmdShim(file, { platform: "win32", env }));
  }
  t.diagnostic(JSON.stringify(results.map(result => result && { command: result.command, args: result.argsPrefix,
    PATH: result.env?.PATH, NODE_PATH: result.env?.NODE_PATH })));
  for (const result of results) {
    deepStrictEqual(result?.argsPrefix, ["--no-warnings", entry]);
    strictEqual(result?.env?.PATH, prepend + ";" + env.PATH);
    strictEqual(result?.env?.NODE_PATH, nodePath + ";existing");
  }
  strictEqual(results[1]?.command, process.execPath);
  for (const invalid of [explicit + "@node " + args, explicit + "\r\n@echo fixture", conditional.replace('  node ', '  other-runtime ')]) {
    await writeFile(file, invalid);
    strictEqual(await resolveWindowsCmdShim(file, { platform: "win32", env }), undefined);
  }
});

test("W2-32 B2 a PATH shim prefers the native sibling before interpreting batch text", async t => {
  const root = await mkdtemp(join(tmpdir(), "Users Test User 设置-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shim = join(root, "fixture.cmd"), native = join(root, "fixture.exe"), args = ["第一行\n第二行"];
  await writeFile(shim, "@echo fixture\r\n", { mode: 0o700 });
  await writeFile(native, "", { mode: 0o700 });
  const env = { PATH: root };
  deepStrictEqual(await resolveWindowsLaunch("fixture.cmd", args, { platform: "win32", env }),
    { command: await realpath(native), args, env });
});

test("prepareSpawn quotes plain Windows batch arguments and rejects multiline text", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "batch 工具-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "custom.bat"), env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const options = { cwd, env, platform: "win32" as const };
  await writeFile(file, "@echo custom\r\n");
  deepStrictEqual(await prepareSpawn(file, ['say "hi"', "a&b|100%"], options), {
    command: env.ComSpec, env, windowsVerbatimArguments: true,
    args: ["/d", "/e:on", "/v:off", "/s", "/c", '""' + file + '" "say ""hi""" "a&b|100%%cd:~,%""'],
  });
  await rejects(prepareSpawn(file, ["first\r\nsecond"], options), /single-line arguments/);
});
