import * as assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DETAIL_CODES, timeoutError, type HarnessInstallationCapabilityOverride, type HarnessLocationOptions, type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult, type HarnessRecoverOptions, type TerminalExitEvent, type TerminalOpenOptions } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, harnessPath, probeWorkspaceSandbox, readGroup, workspacePaths, worktreePath, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import { isProcessAlive, quitMacApp, runProcess } from "@hikoo-core/ai-tide-core";
import { openExternalAt, writeLauncher } from "../locations.js";
import { NetworkService } from "../network-service.js";
import { PtyManager } from "../pty-manager.js";
import { TerminalService } from "../terminal-service.js";
import { WorkspaceLocations } from "../workspace-locations.js";
import { isLegacyMiniMaxNativeLocation } from "../session-helpers.js";
import { openAuthTerminal } from "../terminal-auth.js";
import { buildWindowsExternalLaunch, discoverTerminalApps, openExternalTui, terminalAppsResult } from "../terminal-apps.js";
import { sandbox, setTestEnv, temporaryDirectory } from "./daemon-fixture.js";
import { host, library, owner, setupSessions } from "./session-fixture.js";

const writtenUi = { callerKind: "ui", callerId: "hikoo.as-ai-has-written", windowKind: "embedded" } as const;

test("workbench shell uses the validated directory and base engine name", { skip: process.platform === "win32" }, async t => {
  const f = await setupSessions(t, undefined, undefined, "fake-cli");
  const open = t.mock.method(PtyManager.prototype, "open", async (_options: TerminalOpenOptions) => ({ terminalId: "shell-1" }));
  const link = join(f.root, "workspace-link"), missing = join(f.workspace, "missing");
  await symlink(f.workspace, link, "dir");
  assert.deepEqual(await f.core("locations.openTerminal", { cwd: link, validateOnly: true }, host), { cwd: f.workspace });
  assert.equal(open.mock.callCount(), 0);
  for (const params of [{ cwd: missing, validateOnly: true }, { cwd: missing, harness: "local" }]) {
    await assert.rejects(f.core("locations.openTerminal", params, host),
      { code: "FAILED_PRECONDITION", details: { code: "TERMINAL_CWD_NOT_FOUND", path: missing } });
  }
  await writeResource(f.home, "harness", "local", { name: "Local CLI", targetId: f.adapter.targetId, entryPath: f.entryPath });
  await f.confirm();
  const result = await f.core("locations.openTerminal", { harness: "local", cwd: link, mode: "embedded", surface: "workbench" }, host);
  assert.deepEqual(result, { opened: true, mode: "embedded", terminalId: "shell-1", warnings: [] });
  const options = open.mock.calls[0].arguments[0];
  assert.ok(options);
  const { cwd, kind, title, meta, focus } = options;
  assert.deepEqual({ cwd, kind, title, meta, focus }, {
    cwd: f.workspace, kind: "shell", title: "Local CLI", meta: { workbench: true, identityName: "Local CLI" }, focus: false,
  });
});

test("workbench launches accept pane IDs without allowing UI access to dock launches or migration", { skip: process.platform === "win32" }, async t => {
  const f = await setupSessions(t, undefined, undefined, "fake-cli");
  const open = t.mock.method(PtyManager.prototype, "open", async () => ({ terminalId: "pane-terminal" }));
  const rpc = (method: string, input: Record<string, unknown>) => f.core(method, input, writtenUi);
  const pane = { cliGroupId: "group-1", cliPaneId: "pane-1" };
  const options = { surface: "workbench", cwd: f.workspace, ...pane };
  for (const extra of [{ command: "shell" }, { args: [] }, { env: {} }, { focus: true }, { cliPaneId: "invalid/id" }]) {
    await assert.rejects(rpc("terminal.open", { ...options, ...extra }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(rpc("terminal.open", { cwd: f.workspace }), { code: "INVALID_ARGUMENT" });
  assert.equal(open.mock.callCount(), 0);
  await rpc("terminal.open", options);
  const shell = open.mock.calls[0].arguments[0];
  assert.equal(shell?.kind, "shell");
  assert.equal(shell?.focus, false);
  assert.deepEqual(shell?.meta, { workbench: true, ...pane });

  await writeResource(f.home, "harness", "local", { name: "Local CLI", targetId: f.adapter.targetId, entryPath: f.entryPath });
  await f.confirm();
  await rpc("sessions.openTui", { ...options, harness: "local" });
  const tui = open.mock.calls[1].arguments[0];
  assert.equal(tui?.kind, "tui");
  assert.equal(tui?.meta?.cliGroupId, pane.cliGroupId);
  assert.equal(tui?.meta?.cliPaneId, pane.cliPaneId);
  assert.equal(tui?.meta?.workbench, true);

  t.mock.method(PtyManager.prototype, "info", (terminalId: string) =>
    terminalId === "inline" ? { cwd: f.workspace, meta: { inline: true } } : undefined);
  await assert.rejects(rpc("terminal.openExternal", { terminalId: "inline" }), { code: "FORBIDDEN" });
  await assert.rejects(rpc("terminal.openExternal", { terminalId: "missing" }), { code: "NOT_FOUND" });
});

test("isolated shells apply the workspace launcher and release resources on exit and launch failure", { skip: process.platform === "win32" }, async t => {
  const f = await setupSessions(t, undefined, undefined, "fake-cli");
  const unregistered = join(f.root, "other");
  await mkdir(unregistered);
  const release = t.mock.fn(async () => {});
  const proxy = t.mock.method(NetworkService.prototype, "openHarnessProxy", async () => ({
    url: "http://127.0.0.1:1", localPortMode: "all-local", egressMode: "proxy-routed", release,
  }));
  let notifyExit: ((event: TerminalExitEvent) => void) | undefined, fail = false;
  const open = t.mock.method(PtyManager.prototype, "open", async (_options: TerminalOpenOptions, onExit: typeof notifyExit) => {
    notifyExit = onExit;
    if (fail) throw new Error("Fixture launch failed");
    return { terminalId: "isolated" };
  });
  const launch = (cwd: string) => f.core("terminal.open", { cwd, surface: "workbench", workspaceIsolation: true }, writtenUi);
  const unavailable = { code: "FAILED_PRECONDITION", details: { code: "WORKSPACE_SANDBOX_UNAVAILABLE" } };
  if (!(await probeWorkspaceSandbox()).supported) {
    await assert.rejects(launch(f.workspace), unavailable);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 1);
    return;
  }
  await launch(f.workspace);
  const first = open.mock.calls[0].arguments[0]!;
  assert.equal(first.meta?.workspaceIsolation, true);
  assert.equal(first.args?.at(-1), "-l");
  assert.ok(first.command && first.args?.[0] && first.command !== first.args[0] && first.env?.TMPDIR);
  assert.ok(!Object.keys(first.env).some(key => key.startsWith("HIKOO_SANDBOX_")));
  await lstat(first.command);
  await lstat(first.env.TMPDIR);
  assert.equal(typeof proxy.mock.calls[0].arguments[0]?.readPolicy, "function");
  notifyExit?.({ terminalId: "isolated", exitCode: 0, signal: null, exitedAt: new Date().toISOString(), workbench: true });
  await f.core("terminal.kill", { terminalId: "isolated" }, host);
  await assert.rejects(lstat(first.env.TMPDIR), { code: "ENOENT" });
  await assert.rejects(lstat(first.command), { code: "ENOENT" });

  fail = true;
  await assert.rejects(launch(unregistered), /Fixture launch failed/);
  assert.equal(proxy.mock.calls[1].arguments[0]?.readPolicy, undefined);
  const failed = open.mock.calls[1].arguments[0];
  assert.ok(failed?.command && failed.env?.TMPDIR);
  await assert.rejects(lstat(failed.env.TMPDIR), { code: "ENOENT" });
  await assert.rejects(lstat(failed.command), { code: "ENOENT" });
  assert.equal(release.mock.callCount(), 2);
});

test("workspace locations enforce the registered root and never retry a timed-out Trash request", async t => {
  const f = await setupSessions(t), item = join(f.workspace, "note.txt");
  await writeFile(item, "notes");
  await symlink(f.home, join(f.workspace, "elsewhere"), "dir");
  await assert.rejects(f.core("locations.trashItem", { workspaceId: "project", relativePath: "note.txt" }, owner), { code: "FORBIDDEN" });
  await assert.rejects(f.core("locations.trashItem", { workspaceId: "project", relativePath: "../home" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.core("locations.revealInFileManager", { workspaceId: "project", relativePath: "elsewhere" }), { code: "FORBIDDEN" });
  const refuse = new WorkspaceLocations(f.home, { run: async () => ({
    code: 1, signal: null, stdout: "", stderr: "not available", timedOut: false,
  }) });
  await assert.rejects(refuse.trash({ workspaceId: "project", relativePath: "note.txt" }, host),
    { code: "NOT_SUPPORTED", details: { code: "TRASH_UNAVAILABLE" } });
  assert.equal(await readFile(item, "utf8"), "notes");

  const call = t.mock.fn(async (method: string, params?: Record<string, unknown>): Promise<never> => {
    assert.equal(method, "shell.trashItem");
    assert.equal(params?.path, item);
    await rename(item, join(f.root, "trashed"));
    throw timeoutError("Reply arrived too late.");
  });
  const actions = new WorkspaceLocations(f.home, { shellPeers: () => [{ call }] });
  assert.deepEqual(await actions.trash({ workspaceId: "project", relativePath: "note.txt" },
    { callerKind: "plugin", callerId: "hikoo.library-of-ai" }), { trashed: true });
  assert.equal(call.mock.callCount(), 1);
  assert.equal(await readFile(join(f.root, "trashed"), "utf8"), "notes");
});

test("workspace Trash retains registered roots with unreadable manifests and reveal skips their repositories", async t => {
  const f = await setupSessions(t), sibling = join(f.root, "sibling"), nested = join(f.workspace, "nested"), repo = join(f.workspace, "repo");
  await Promise.all([sibling, nested, repo].map(path => mkdir(path)));
  await createWorkspace(f.home, { id: "sibling", name: "Sibling", rootPath: sibling, repos: [{ id: "repo", path: repo }] });
  await createWorkspace(f.home, { id: "nested", name: "Nested", rootPath: nested, repos: [] });
  await writeFile(workspacePaths(nested).workspace, "invalid JSON");
  const call = t.mock.fn(async <T>(method: string): Promise<T> =>
    (method === "shell.revealInFileManager" ? { revealed: true } : { trashed: true }) as T);
  const actions = new WorkspaceLocations(f.home, { shellPeers: () => [{ call }] });
  const params = (relativePath: string) => ({ workspaceId: "project", relativePath });
  await assert.rejects(actions.trash(params("nested"), host), { code: "FORBIDDEN", details: { workspaceId: "nested" } });
  await assert.rejects(actions.trash(params("repo"), host), { code: "FORBIDDEN", details: { workspaceId: "sibling" } });
  assert.deepEqual(await actions.reveal(params("repo")), { revealed: true });
  await writeFile(workspacePaths(sibling).workspace, "invalid JSON");
  const note = join(f.workspace, "notes.txt");
  await writeFile(note, "notes");
  assert.deepEqual(await actions.trash(params("notes.txt"), host), { trashed: true });
  assert.equal(call.mock.callCount(), 2);
});

test("macOS launchers run as CommonJS inside ESM projects and directories containing spaces", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await temporaryDirectory(t, "hikoo-launcher-");
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  const file = await writeLauncher(join(root, "private directory"), `if (!process.argv[2]) process.exit(7);
const {resolve} = require('node:path');
console.log(JSON.stringify({runtime:process.env.ELECTRON_RUN_AS_NODE, filename:resolve(process.argv[1]), argument:process.argv[2]}));
`);
  const argument = 'https://example.com/a?x="quoted"&y=$unchanged';
  const result = await runProcess(file, [argument], { timeoutMs: 4_000 });
  assert.deepEqual([result.code, JSON.parse(result.stdout)], [0, { runtime: "1", filename: file, argument }], result.stderr);
  assert.equal((await runProcess(file, [], { timeoutMs: 4_000 })).code, 7);
});

test("Windows discovers launchable terminal apps in order and reports the embedded capability", async t => {
  const local = "C:\\Users\\Fixture\\AppData\\Local", system = "C:\\Windows";
  setTestEnv(t, "LOCALAPPDATA", local);
  setTestEnv(t, "SystemRoot", system);
  const paths = {
    "wt.exe": local + "\\Microsoft\\WindowsApps\\wt.exe",
    "pwsh.exe": "C:\\PowerShell\\pwsh.exe",
    "powershell.exe": system + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  };
  const cases = [
    { available: ["wt.exe"], ids: ["windows-terminal"] },
    { available: ["pwsh.exe", "powershell.exe"], ids: ["powershell"] },
    { available: ["powershell.exe"], ids: ["powershell"] },
    { available: ["wt.exe", "pwsh.exe"], ids: ["windows-terminal", "powershell"] },
    { available: [], ids: [] },
  ];
  for (const { available, ids } of cases) {
    const apps = await discoverTerminalApps(async () => assert.fail("Windows should not run a macOS probe"), "win32",
      async ([name], options) => {
        if (!available.includes(name)) return [];
        const file = paths[name as keyof typeof paths];
        if (name !== "pwsh.exe" && !options?.extraDirs?.some(dir => file === dir + "\\" + name)) return [];
        return [file];
      });
    const result = terminalAppsResult(apps, "win32");
    assert.deepEqual(result.apps.map(app => [app.id, app.launchable]), ids.map(id => [id, true]));
    assert.equal(result.defaultApp, ids[0] ?? null);
    assert.equal(result.embeddedSupported, true);
    const degraded = terminalAppsResult(apps, "win32", {
      embeddedSupported: false, embeddedUnavailableReason: "ConPTY unavailable",
    });
    assert.equal(degraded.embeddedSupported, false);
    assert.equal(degraded.embeddedUnavailableReason, "ConPTY unavailable");
    assert.deepEqual(degraded.apps, result.apps);
    assert.equal(degraded.defaultApp, result.defaultApp);
    const powerShell = apps.find(app => app.id === "powershell");
    if (powerShell) assert.equal(powerShell.executable, available.includes("pwsh.exe") ? paths["pwsh.exe"] : paths["powershell.exe"]);
  }
  assert.equal(terminalAppsResult([], "darwin").embeddedSupported, true);
  assert.equal(terminalAppsResult([], "linux").embeddedSupported, true);
});

test("terminal app RPC shares discovery, expires it after 30 seconds and retries failures", async t => {
  const root = await temporaryDirectory(t, "terminal-apps-");
  let fail = false;
  const discover = t.mock.fn(async () => {
    if (fail) throw new Error("Probe failed");
    return [];
  });
  const pty = new PtyManager(undefined, "linux");
  const service = new TerminalService({ pty, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Unexpected plan"), touchStandaloneRecord: async () => assert.fail(), requireCurrentTuiPermission: async () => assert.fail("Unexpected check") },
  root, () => assert.fail("Unexpected adapter lookup"), () => true, discover);
  t.after(() => service.dispose());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const rpc = service.methods()["locations.terminalApps"], list = () => rpc({}, host);

  const [first, concurrent] = await Promise.all([list(), list()]);
  assert.deepEqual(first, terminalAppsResult([], pty.platform));
  assert.deepEqual(concurrent, first);
  assert.equal(discover.mock.callCount(), 1);
  t.mock.timers.tick(29_999);
  assert.deepEqual(await list(), first);
  assert.equal(discover.mock.callCount(), 1);

  t.mock.timers.tick(1);
  fail = true;
  await assert.rejects(list(), /Probe failed/);
  fail = false;
  assert.deepEqual(await list(), first);
  assert.equal(discover.mock.callCount(), 3);
});

test("Windows external launch escapes terminal delimiters and preserves literal PowerShell paths", () => {
  const wt = { id: "windows-terminal", launch: "wt", name: "Windows Terminal", executable: "wt.exe", preferred: true } as const;
  const ps = { id: "powershell", launch: "powershell", name: "PowerShell", executable: "C:\\O'Neil’s Shell\\pwsh.exe", preferred: false } as const;
  const cwd = "C:\\O'Neil’s & $(data); project", runner = "C:\\launch files\\run's & | $(literal).cjs";
  const node = "C:\\Hikoo’s App\\Hikoo.exe";
  const decode = (value: string) => {
    assert.match(value, /^[A-Za-z0-9+/=]+$/);
    return Buffer.from(value, "base64").toString("utf16le");
  };
  const dir = buildWindowsExternalLaunch(wt, cwd);
  assert.deepEqual(dir, { command: "wt.exe", args: ["-w", "new", "-d", "C:\\O'Neil’s & $(data)\\; project"] });
  const wtRun = buildWindowsExternalLaunch(wt, cwd, runner, node);
  assert.deepEqual(wtRun.args.slice(0, -1), [...dir.args, "--", "powershell.exe", "-NoProfile", "-EncodedCommand"]);
  const encoded = wtRun.args.at(-1)!;
  assert.deepEqual(decode(encoded).split("\n"), [
    "$env:ELECTRON_RUN_AS_NODE='1'",
    "& 'C:\\Hikoo’’s App\\Hikoo.exe' 'C:\\launch files\\run''s & | $(literal).cjs'",
    "exit $LASTEXITCODE",
  ]);
  assert.equal(buildWindowsExternalLaunch({ ...wt, powerShell: ps.executable }, cwd, runner, node).args[5], ps.executable);

  const psDir = buildWindowsExternalLaunch(ps, cwd);
  assert.equal(psDir.command, ps.executable);
  assert.deepEqual(psDir.args.slice(0, -1), ["-NoProfile", "-EncodedCommand"]);
  const start = "$ErrorActionPreference = 'Stop'\nStart-Process -FilePath 'C:\\O''Neil’’s Shell\\pwsh.exe'"
    + " -WorkingDirectory 'C:\\O''Neil’’s & $(data); project' -ArgumentList ";
  assert.equal(decode(psDir.args.at(-1)!), start + "@('-NoExit')");
  assert.equal(decode(buildWindowsExternalLaunch(ps, cwd, runner, node).args.at(-1)!),
    start + "@('-NoProfile', '-EncodedCommand', '" + encoded + "')");
});

test("Windows runner passes private JSON as argv and env, and consumes it once", async t => {
  const root = await temporaryDirectory(t, "hikoo-win-"), launchers = join(root, "private directory", "launchers");
  const output = join(root, "result.json");
  const literal = "spaces ' & | $(value) %";
  const args = ["-e", "require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.argv[2], process.env.FIXTURE, process.cwd()])); process.exit(7)", output, literal];
  const app = { id: "windows-terminal", launch: "wt", name: "Windows Terminal", executable: "wt.exe", preferred: true } as const;
  const launched = await openExternalTui(dirname(launchers), app,
    { cwd: root, command: process.execPath, args, env: { FIXTURE: literal } }, undefined, async (_command, argv) => {
      assert.ok(argv);
      const script = Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
      const entries = await readdir(launchers, { withFileTypes: true });
      const runner = join(launchers, entries.find(entry => entry.isFile())!.name);
      const payload = join(launchers, entries.find(entry => entry.isDirectory())!.name, "launch.json");
      assert.match(runner, /\.cjs$/);
      assert.ok(script.includes(runner));
      if (process.platform !== "win32") {
        for (const file of [runner, payload]) assert.equal((await lstat(file)).mode & 0o777, 0o600);
      }
      const result = await runProcess(process.execPath, [runner]);
      assert.equal(result.code, 7, result.stderr);
      await assert.rejects(lstat(payload), { code: "ENOENT" });
      assert.equal((await runProcess(process.execPath, [runner])).code, 1);
      return { ...result, code: 0 };
    });
  assert.equal(await launched.done, 7);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), [literal, literal, await realpath(root)]);
  assert.deepEqual(await readdir(launchers), []);
});

test("Windows batch runner escapes forwarded arguments through both cmd parses", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "hikoo-batch-"), capture = join(root, "received"), comspec = join(root, "capture-cmd");
  await writeFile(comspec, '#!/bin/sh\nprintf "%s\\n" "$@" > "$HIKOO_TEST_CAPTURE"\n', { mode: 0o700 });
  const app = { id: "windows-terminal", launch: "wt", name: "Windows Terminal", executable: "wt.exe", preferred: true } as const;
  const args = ["two words", 'say "hello"', "a&b|100%", "C:\\a b\\"];
  const launcherDir = join(root, "launchers");
  const launched = await openExternalTui(root, app, {
    cwd: root, command: "fixture.cmd", args, env: { COMSPEC: comspec, HIKOO_TEST_CAPTURE: capture },
  }, undefined, async () => {
    const runner = (await readdir(launcherDir)).find(name => name.endsWith(".cjs"));
    assert.ok(runner);
    const result = await runProcess(process.execPath, [join(launcherDir, runner)]);
    assert.equal(result.code, 0, result.stderr);
    return result;
  });
  assert.equal(await launched.done, 0);
  const commandLine = String.raw`"fixture.cmd ^^^"two^^^ words^^^" ^^^"say^^^ \^^^"hello\^^^"^^^" ^^^"a^^^&b^^^|100^^^%^^^" ^^^"C:\a^^^ b\\^^^""`;
  assert.deepEqual((await readFile(capture, "utf8")).trimEnd().split("\n"), ["/d", "/s", "/c", commandLine]);
});

test("terminal.openExternal defaults to the home directory and rejects conflicting inputs", { skip: process.platform !== "darwin" }, async t => {
  const f = await sandbox(t), fixtureHome = join(f.root, "home directory"), capture = join(f.root, "opened");
  await mkdir(fixtureHome);
  await writeFile(join(f.root, "open"), '#!/bin/sh\nprintf "%s" "$3" > "$HIKOO_TEST_CAPTURE"\n', { mode: 0o700 });
  setTestEnv(t, "HOME", fixtureHome);
  setTestEnv(t, "PATH", f.root + delimiter + process.env.PATH);
  setTestEnv(t, "HIKOO_TEST_CAPTURE", capture);
  await f.start();
  const shell = await f.connect("shell");
  const open = (params: Record<string, unknown>) => shell.call("vortex.core", "terminal.openExternal", params);
  await assert.rejects(open({ cwd: fixtureHome, terminalId: "fixture" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(lstat(capture), { code: "ENOENT" });
  assert.deepEqual(await open({}), { opened: true, mode: "external" });
  assert.equal(await readFile(capture, "utf8"), await realpath(fixtureHome));
});

test("Linux terminal discovery launches the shared external runner in its working directory", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "linux-terminal-");
  const directory = join(root, "directory with spaces"), terminal = join(root, "gnome-terminal");
  const output = join(root, "child-cwd");
  await mkdir(directory);
  const cwd = await realpath(directory);
  await writeFile(terminal, '#!/bin/sh\n[ "$1" = "--working-directory=$PWD" ] && [ "$2" = "--" ] || exit 1\nexec "$3"\n', { mode: 0o700 });
  const apps = await discoverTerminalApps(runProcess, "linux", async ([name]) => name === "gnome-terminal" ? [terminal] : []);
  const [app] = apps;
  assert.ok(app && "launch" in app && app.launch === "linux");
  assert.equal(terminalAppsResult(apps, "linux").defaultApp, "terminal");
  const launch = await openExternalTui(root, app, { cwd, command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync(process.argv[1], process.cwd());', output] });
  await launch.done;
  assert.equal(await readFile(output, "utf8"), cwd);
});

test("Linux location RPC uses an installed terminal for the requested directory and shell runner", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const { root, workspace, confirm, core } = await setupSessions(t);
  await confirm();
  const tools = join(root, "fixture tools"), invoked = join(root, "terminal-cwd"), launched = join(root, "shell-cwd");
  const shell = join(tools, "fixture shell");
  await mkdir(tools);
  await writeFile(join(tools, "gnome-terminal"), `#!/bin/sh
printf '%s' "$PWD" > "$HIKOO_TEST_TERMINAL_CWD"
[ "$#" -lt 3 ] || exec "$3"
`, { mode: 0o700 });
  await writeFile(shell, '#!/bin/sh\nprintf "%s" "$PWD" > "$HIKOO_TEST_SHELL_CWD"\n', { mode: 0o700 });
  setTestEnv(t, "HIKOO_TEST_TERMINAL_CWD", invoked);
  setTestEnv(t, "HIKOO_TEST_SHELL_CWD", launched);
  setTestEnv(t, "SHELL", shell);
  setTestEnv(t, "PATH", tools);
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
  try {
    assert.deepEqual(await openExternalAt(workspace), { opened: true, mode: "external" });
    assert.deepEqual(await core("locations.openTerminal", { harness: "local", cwd: workspace, mode: "external" }),
      { opened: true, mode: "external", warnings: [] });
    const paths = await Promise.all([invoked, launched].map(async file => {
      for (;;) {
        const observed = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (observed) return observed;
        await delay(25, undefined, { signal: t.signal });
      }
    }));
    assert.deepEqual(paths, [workspace, workspace]);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

test("MiniMax legacy native session locates only the vendor data directory in the user home", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "hikoo-minimax-location-"), home = join(root, "home");
  setTestEnv(t, "HOME", home);
  const old = join(home, ".minimax-code"), data = join(home, ".minimax");
  await mkdir(data, { recursive: true });
  assert.equal(await isLegacyMiniMaxNativeLocation("minimax-code-cli", old, data), true);
  assert.equal(await isLegacyMiniMaxNativeLocation("other-cli", old, data), false);
  assert.equal(await isLegacyMiniMaxNativeLocation("minimax-code-cli", join(home, "other"), data), false);
  assert.equal(await isLegacyMiniMaxNativeLocation("minimax-code-cli", old, join(home, "unrelated")), false);
  await rm(data, { recursive: true });
  await symlink(root, data);
  await assert.rejects(isLegacyMiniMaxNativeLocation("minimax-code-cli", old, data),
    { details: { code: "LOCATION_REMOVED" } });
});

test("host recovery checks caller, confirmation, and the actual session profile", async (t) => {
  const { adapter, home, workspace, confirm, core } = await setupSessions(t, undefined, ["ZCode.app", "Contents/Resources/glm/zcode.cjs"]);
  const member = { workspaceId: "project", memberId: "lead" }, reload = { ...member, action: "reload-mcp" };
  const recover = (p: Record<string, unknown>, caller = owner) => core("locations.recover", p, caller);
  const reopen = { action: "reopen-desktop", confirmed: true };
  const failed = (details: object) => ({ code: "FAILED_PRECONDITION", details });
  for (const callerKind of ["plugin", "member", "ui"] as const)
    await assert.rejects(recover(reload, { callerKind, callerId: callerKind === "plugin" ? "outside" : owner.callerId }), { code: "FORBIDDEN" });
  for (const params of [{ action: "interrupt" }, { confirmed: "true" }])
    await assert.rejects(recover({ ...reload, ...params }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(recover(reload), { code: "NOT_SUPPORTED" });
  const forward = t.mock.fn(async ({ action }: HarnessRecoverOptions) => ({ action, recovered: true }));
  Object.assign(adapter, { recover: forward, capabilities: { ...adapter.capabilities, openDesktop: true,
    openDesktopDirectory: false, recoveryActions: ["reload-mcp", "reopen-desktop"] } });
  await assert.rejects(recover({ ...member, ...reopen, confirmed: false }), failed({ code: "RECOVERY_CONFIRM_REQUIRED", action: reopen.action }));
  await assert.rejects(recover(reload), { code: "FAILED_PRECONDITION" });
  await confirm();
  await writeResource(home, "gateway", "proxy", { upstreamUrl: "https://example.invalid/v1", protocol: "openai-chat", authMode: "none" });
  for (const [identity, patch, details] of [
    ["routed", { gateway: "proxy" }, { code: "GATEWAY_DESKTOP_UNSUPPORTED", gatewayId: "proxy" }],
    ["isolated", { accountId: "work" }, { code: "IDENTITY_DESKTOP_UNSUPPORTED" }],
  ] as const) {
    await writeResource(home, "identity", identity, { harness: "local", ...patch });
    await assert.rejects(recover({ identity, ...reopen }), failed(details));
  }
  const group = (await readGroup(workspace))!, locate = t.mock.method(adapter, "resolveLocation");
  await writeGroup(workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity: "routed" }] });
  assert.deepEqual(await recover(reload), { recovered: true, action: "reload-mcp" });
  const call = forward.mock.calls[0].arguments[0], configDir = join(harnessPath(workspace, "lead", adapter.targetId), "gateway");
  assert.deepEqual([call.cwd, call.environment?.configDir, locate.mock.calls[0].arguments[0].isolatedConfig],
    [await realpath(workspace), configDir, true]);
  assert.deepEqual(await recover({ harness: "local", ...reopen }), { recovered: true, action: reopen.action });
  await writeGroup(workspace, group);
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  assert.deepEqual(await recover({ ...member, ...reopen }), { recovered: true, action: reopen.action });
  assert.equal(forward.mock.calls.at(-1)?.arguments[0].environment?.configDir, harnessPath(workspace, "lead", adapter.targetId));
});

test("terminal launch directs gateway identities to Gateway credentials", async t => {
  const { home, core } = await setupSessions(t);
  await writeResource(home, "gateway", "proxy", { upstreamUrl: "https://example.invalid/v1", protocol: "openai-chat", authMode: "none" });
  await writeResource(home, "identity", "routed", { harness: "local", gateway: "proxy" });
  await assert.rejects(core("locations.openTerminal", { identity: "routed" }), {
    code: "FAILED_PRECONDITION", message: /Configure gateway credentials in Gateway\.$/,
    details: { code: DETAIL_CODES.GATEWAY_LOGIN_NOT_APPLICABLE, gatewayId: "proxy" },
  });
});

test("registered worktree launch uses the signed CLI and keeps private login outside the workspace", async (t) => {
  const { root, home, privateRoot, workspace, entryPath, adapter, core, confirm } = await setupSessions(t, undefined, ["Fixture.app", "Contents/Resources/fixture-cli"]);
  const paths = workspacePaths(workspace);
  await rm(paths.group);
  const worktree = { memberId: "dev", repoId: "app" }, repo = join(root, "repo");
  const tree = worktreePath(workspace, worktree.memberId, worktree.repoId), outside = join(root, "outside");
  const git = async (...args: string[]) => {
    const result = await runProcess("git", args, { cwd: root });
    assert.equal(result.code, 0, result.stderr);
  };
  await git("init", "-q", repo);
  await git("-C", repo, "-c", "user.name=Tests", "-c", "user.email=tests@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  await mkdir(dirname(tree), { recursive: true });
  for (const cwd of [tree, outside]) await git("-C", repo, "worktree", "add", "-q", "--detach", cwd);
  await symlink(outside, worktreePath(workspace, "dev", "escape"));
  await mkdir(join(worktreePath(workspace, "dev", "clone"), ".git"), { recursive: true });
  await confirm();
  await core("harnessAccounts.create", { id: "work", targetId: adapter.targetId, label: "Work" });
  await writeResource(home, "identity", "isolated", { harness: "local", accountId: "work" });

  const shell = join(root, "shell"), locateCli = `{ pwd -P; command -v ${basename(entryPath)}; } > .opened-cwd`;
  for (const [file, command] of [["open", 'exec "$3"'], ["osascript", "exit 1"], ["shell", locateCli]])
    await writeFile(join(root, file), "#!/bin/sh\n" + command + "\n", { mode: 0o700 });
  setTestEnv(t, "SHELL", shell);
  setTestEnv(t, "PATH", root + delimiter + process.env.PATH);
  const desktop = t.mock.fn(async (_options: HarnessOpenDesktopOptions) => ({ opened: true }));
  Object.assign(adapter, { openDesktop: desktop, capabilities: { ...adapter.capabilities, openDesktop: true } });
  const resolveLocation = adapter.resolveLocation.bind(adapter);
  const locate = t.mock.method(adapter, "resolveLocation", async (options: HarnessLocationOptions) => {
    const location = await resolveLocation(options);
    if (!options.identityProfileDir) return location;
    return { ...location, environment: { ...location.environment, tempDir: join(options.harnessDir!, "tmp") } };
  });

  const target = { workspaceId: "project", worktree }, native = { ...target, harness: "local" };
  const terminal = (params: Record<string, unknown>) => core<{ opened: boolean }>("locations.openTerminal", params, owner);
  const actual = await realpath(tree), cwdFile = join(tree, ".opened-cwd");
  assert.deepEqual(await core("locations.openDesktop", native, owner), { opened: true });
  assert.equal(desktop.mock.calls[0].arguments[0].cwd, actual);
  assert.equal(desktop.mock.calls[0].arguments[0].openDirectory, true);
  Object.assign(adapter, { capabilities: { ...adapter.capabilities, openDesktopDirectory: false } });
  await assert.rejects(core("locations.openDesktop", native, owner), { code: "NOT_SUPPORTED", details: { code: "DESKTOP_DIRECTORY_UNSUPPORTED" } });
  assert.equal(desktop.mock.callCount(), 1);
  assert.deepEqual(await core("locations.openDesktop", { harness: "local" }, owner), { opened: true });
  for (const params of [native, { ...target, identity: "isolated" }]) {
    assert.equal((await terminal(params)).opened, true);
    assert.equal(await readFile(cwdFile, "utf8"), `${actual}\n${process.platform === "darwin" ? await realpath(entryPath) : entryPath}\n`);
    await rm(cwdFile);
  }
  assert.equal(locate.mock.calls[0].arguments[0].identityProfileDir, undefined);
  const profile = locate.mock.calls[1].arguments[0].identityProfileDir;
  const harnessDir = join(home, "runtime", "account-profiles", adapter.targetId, "isolated");
  assert.deepEqual(locate.mock.calls.map(call => call.arguments[0].harnessDir), [undefined, harnessDir]);
  assert.equal(profile, join(privateRoot, "harness-accounts", adapter.targetId, "work"));
  assert.ok((await lstat(join(harnessDir, "tmp"))).isDirectory());
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  assert.deepEqual(await core("locations.openDesktop", { harness: "local" }, owner), { opened: true });
  assert.deepEqual([desktop.mock.calls.at(-1)?.arguments[0].nativeExtensions, desktop.mock.calls.at(-1)?.arguments[0].environment?.configDir],
    [false, join(home, "runtime", "clean-profiles", adapter.targetId, "local")]);
  await assert.rejects(lstat(paths.harness), { code: "ENOENT" });
  await assert.rejects(core("locations.openDesktop", { ...target, identity: "isolated" }, owner),
    { code: "FAILED_PRECONDITION", details: { code: "IDENTITY_DESKTOP_UNSUPPORTED" } });
  for (const params of [target, { ...native, memberId: "dev" }, { ...native, cwd: tree }, { ...native, identity: "isolated" },
    { ...native, worktree: { ...worktree, memberId: "../dev" } }, { ...native, worktree: { ...worktree, repoId: "../app" } },
    { ...native, worktree: { ...worktree, cwd: tree } }, { ...native, worktree: [] }])
    await assert.rejects(terminal(params), { code: "INVALID_ARGUMENT" });
  for (const [repoId, code] of [["escape", "LOCATION_REMOVED"], ["clone", "WORKTREE_NOT_LINKED"]])
    await assert.rejects(terminal({ ...native, worktree: { ...worktree, repoId } }), { code: "FAILED_PRECONDITION", details: { code } });
});

test("desktop launch applies validated directories and reports a main-window launch honestly", async t => {
  const { adapter, confirm, core, root, workspace, entryPath } = await setupSessions(t);
  let response: HarnessOpenDesktopResult = { opened: true };
  const desktop = t.mock.fn(async (_options: HarnessOpenDesktopOptions) => response);
  Object.assign(adapter, { openDesktop: desktop });
  Object.assign(adapter.capabilities, { openDesktop: true });
  await confirm();
  const alias = join(root, "alias");
  await symlink(workspace, alias);
  const actual = await realpath(workspace);
  const open = (params: Record<string, unknown> = {}, caller = library) =>
    core("locations.openDesktop", { harness: "local", ...params }, caller);
  const lastDirectory = () => {
    const { cwd, openDirectory } = desktop.mock.calls.at(-1)!.arguments[0];
    return { cwd, openDirectory };
  };
  assert.deepEqual(await open({ cwd: alias }), { opened: true, directoryApplied: true });
  assert.deepEqual(lastDirectory(), { cwd: actual, openDirectory: true });
  assert.deepEqual(await open(), { opened: true });
  assert.deepEqual(lastDirectory(), { cwd: homedir(), openDirectory: false });
  response = { opened: true, directoryApplied: false };
  assert.deepEqual(await open({ cwd: actual }, host), response);
  assert.deepEqual(lastDirectory(), { cwd: actual, openDirectory: true });
  for (const result of [{ opened: false }, { opened: false, directoryApplied: true }]) {
    response = result;
    assert.deepEqual(await open({ cwd: actual }), { opened: false, directoryApplied: false });
  }
  assert.deepEqual(await open(), response);
  response = { opened: true };
  assert.deepEqual(await core("locations.openDesktop", { workspaceId: "project", memberId: "lead" }, owner), response);
  assert.deepEqual(lastDirectory(), { cwd: actual, openDirectory: true });

  const probe = adapter.probe.bind(adapter);
  let capabilities: HarnessInstallationCapabilityOverride = { openDesktopDirectory: false };
  t.mock.method(adapter, "probe", async (entry: string) => ({ ...await probe(entry), capabilities }));
  assert.deepEqual(await open({ cwd: actual }), { opened: true, directoryApplied: false });
  assert.deepEqual(lastDirectory(), { cwd: homedir(), openDirectory: false });
  const launches = desktop.mock.callCount();
  capabilities = { openDesktop: false };
  await assert.rejects(open(), { code: "NOT_SUPPORTED" });
  for (const invalid of [{ cwd: "relative" }, { cwd: entryPath }, { cwd: join(root, "missing") },
    { workspaceId: "project" }, { memberId: "lead" }, { worktree: { memberId: "lead", repoId: "app" } }]) {
    await assert.rejects(open(invalid), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(desktop.mock.callCount(), launches);
});

test("macOS quit requires an observed exit and uses the graceful request", async () => {
  for (const [before, after] of [["false", "false"], ["true", "false"], ["true", "true"], [undefined, undefined]] as const) {
    let quit = false;
    const run: typeof runProcess = async (_command, args) => {
      if (args?.[1]?.includes("to quit")) quit = true;
      return { code: before === undefined ? 1 : 0, signal: null, stdout: (quit ? after : before) ?? "", stderr: "", timedOut: false };
    };
    assert.deepEqual([await quitMacApp("example.fixture", { timeoutMs: 0, run }), quit], [after === "false", before === "true"]);
  }
});

test("Linux standalone auth starts an isolated login, cancels and reports missing terminals",
  { skip: process.platform === "win32", timeout: 12_000 }, async t => {
    const root = await temporaryDirectory(t, "auth terminal "), terminal = join(root, "gnome-terminal");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    t.after(() => Object.defineProperty(process, "platform", platform));
    setTestEnv(t, "PATH", root);
    setTestEnv(t, "HOME", root);
    await writeFile(terminal, '#!/bin/sh\nexec "$3"\n', { mode: 0o700 });
    const env = { GEMINI_CLI_HOME: root }, out = join(root, "login result");
    let complete!: (success: boolean) => void;
    const done = new Promise<boolean>(resolve => { complete = resolve; }), exited = t.mock.fn(complete);
    const stop = await openAuthTerminal(root, process.execPath, env, exited, undefined,
      ["-e", 'require("node:fs").writeFileSync(process.argv[1], process.env.GEMINI_CLI_HOME)', out]);
    assert.equal(await done, true);
    await stop(false);
    assert.equal(await readFile(out, "utf8"), root);
    const cancel = await openAuthTerminal(root, process.execPath, env, exited, undefined, ["-e", "setInterval(() => {}, 1000)"]);
    const launchers = join(root, "launchers"), dir = (await readdir(launchers)).find(name => name.startsWith("tui-"))!;
    const { childPid } = JSON.parse(await readFile(join(launchers, dir, "ready"), "utf8"));
    assert.ok(isProcessAlive(childPid));
    await cancel(true);
    assert.equal(isProcessAlive(childPid), false);
    assert.equal(exited.mock.callCount(), 1);
    await rm(terminal);
    await assert.rejects(openAuthTerminal(root, process.execPath, env, exited), { code: "UNAVAILABLE" });
  });
