import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessAuthStartOptions, HarnessAuthStartResult, HarnessSubscriptionProfile, RpcCallContext, TerminalOpenOptions } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { isProcessAlive, runProcess, type ProcessResult } from "@hikoo-core/ai-tide-core";
import { isExternalOpenDisabled, openExternalBrowser, planBrowser, writeBrowserLauncher, writeBrowserOpenShimDir, writeLauncher } from "../launchers.js";
import { PlatformAccountGateway } from "../platform-auth.js";
import { PtyManager } from "../pty-manager.js";
import { openExternalTui } from "../terminal-apps.js";
import { listenLoopback, setTestEnv, temporaryDirectory } from "./daemon-fixture.js";
import { host, setupSessions } from "./session-fixture.js";

const ok: ProcessResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };

test("W2-32 B2 external TUI hands off expanded argv and prefers a native sibling", async t => {
  const root = await realpath(await temporaryDirectory(t, "Users Test User 张三 terminal-"));
  const app = { id: "windows-terminal", name: "Fixture terminal", launch: "wt", executable: "wt.exe", preferred: true } as const;
  const launchers = join(root, "launchers");
  const entry = join(root, "cli"), sibling = join(root, "fixture.exe"), prompt = "第一行\r\n第二行";
  await writeFile(entry, "");
  await writeFile(join(root, "fixture.cmd"), '@SETLOCAL\r\n@"' + process.execPath + '" "%~dp0\\cli" %*\r\n', { mode: 0o700 });
  let input: { command: string; args: string[] } | undefined;
  const run: typeof runProcess = async () => {
    const dir = join(launchers, (await readdir(launchers)).find(file => file.startsWith("tui-"))!);
    input = JSON.parse(await readFile(join(dir, "launch.json"), "utf8"));
    await writeFile(join(dir, "ready"), "");
    await writeFile(join(dir, "done"), "0");
    return ok;
  };
  const launch = () => openExternalTui(root, app, { command: "fixture.cmd", args: [prompt], cwd: root, env: { PATH: root } }, undefined, run);
  assert.equal(await (await launch()).done, 0);
  assert.deepEqual([input?.command, input?.args], [process.execPath, [entry, prompt]]);
  await writeFile(sibling, "", { mode: 0o700 });
  assert.equal(await (await launch()).done, 0);
  assert.deepEqual([input?.command, input?.args], [sibling, [prompt]]);
});

test("W2-34 a killed terminal launcher settles done and reaps its live CLI", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "Users Test User 张三 terminal-");
  const pidFile = join(root, "cli pid"), launchers = join(root, "launchers");
  const app = { id: "windows-terminal", name: "Fixture terminal", launch: "wt", executable: "wt.exe", preferred: true } as const;
  let launcherPid = 0, childPid = 0;
  const run: typeof runProcess = async () => {
    const runner = (await readdir(launchers)).find(file => file.endsWith(".cjs"))!;
    const child = spawn(process.execPath, [join(launchers, runner)], { stdio: "ignore" });
    await once(child, "spawn");
    launcherPid = child.pid!;
    return ok;
  };
  const launch = await openExternalTui(root, app, { command: "/bin/sh", cwd: root,
    args: ["-c", 'printf "%s" "$$" > "$1" && exec /bin/sleep 60', "fixture-cli", pidFile] }, undefined, run);
  try {
    for (let i = 0; i < 40 && !childPid; i++) {
      childPid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (!childPid) await delay(25);
    }
    assert.ok(childPid && isProcessAlive(childPid));
    process.kill(launcherPid, "SIGKILL");
    const result = await Promise.race([launch.done, delay(1000, "pending", { ref: false })]);
    t.diagnostic("after launcher SIGKILL: done=" + result + ", child alive=" + isProcessAlive(childPid));
    assert.equal(result, 1);
    assert.equal(isProcessAlive(childPid), false);
    assert.deepEqual(await readdir(launchers), []);
  } finally {
    if (isProcessAlive(childPid)) process.kill(childPid, "SIGKILL");
    if (isProcessAlive(launcherPid)) process.kill(launcherPid, "SIGKILL");
    await launch.stop();
  }
});

test("W2-34 B5 an empty legacy ready file still waits for the exit status", async t => {
  const root = await temporaryDirectory(t, "Users Test User legacy terminal-");
  const launchers = join(root, "launchers");
  const app = { id: "windows-terminal", name: "Fixture terminal", launch: "wt", executable: "wt.exe", preferred: true } as const;
  let session = "";
  const run: typeof runProcess = async () => {
    session = join(launchers, (await readdir(launchers)).find(file => file.startsWith("tui-"))!);
    await writeFile(join(session, "ready"), "");
    return ok;
  };
  const launch = await openExternalTui(root, app, { command: "fixture.exe", cwd: root }, undefined, run);
  try {
    const pending = await Promise.race([launch.done, delay(4000, "pending")]);
    assert.equal(pending, "pending");
    await writeFile(join(session, "done"), "0");
    assert.equal(await launch.done, 0);
  } finally {
    await launch.stop();
  }
});

test("W2-34 a force-closed external window releases the same record for reopening", { skip: process.platform === "win32" }, async t => {
  const f = await setupSessions(t, undefined, undefined, "fake-cli");
  const cwd = join(f.workspace, "Test User 中文"), apps = join(f.root, "test-terminals");
  await Promise.all([mkdir(cwd), mkdir(apps)]);
  await writeFile(join(apps, "x-terminal-emulator"), '#!/bin/sh\nexec "$2"\n', { mode: 0o755 });
  await writeFile(f.entryPath, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  await f.confirm();
  f.adapter.prepareTuiLaunch = async ({ options }) => ({ args: [], env: { ...options.environment?.env }, mode: "resume",
    nativeSessionId: options.nativeSessionId ?? "external-session" });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  setTestEnv(t, "PATH", apps + delimiter + (process.env.PATH ?? ""));
  const launchers = join(f.privateRoot, "launchers"), target = { terminalApp: "terminal", workspaceIsolation: false };
  const open = (params: Record<string, unknown>) => f.core<{ recordId: string }>("sessions.openTuiExternal", { ...target, ...params });
  const { recordId } = await open({ harness: "local", cwd });
  await assert.rejects(open({ recordId }), { code: "BUSY" });
  const sessionDir = (await readdir(launchers)).find(file => file.startsWith("tui-"))!;
  const ready = join(launchers, sessionDir, "ready");
  const { pid, childPid } = JSON.parse(await readFile(ready, "utf8")) as { pid: number; childPid: number };
  assert.ok(isProcessAlive(pid) && isProcessAlive(childPid));
  const mtime = (await lstat(ready)).mtimeMs;
  for (let i = 0; i < 24 && (await lstat(ready)).mtimeMs === mtime; i++) await delay(50);
  assert.ok((await lstat(ready)).mtimeMs > mtime, "The launcher refreshes ready while the CLI runs.");
  const start = performance.now();
  process.kill(pid, "SIGKILL");
  process.kill(childPid, "SIGKILL");
  for (let i = 0; i < 40 && (await readdir(launchers)).includes(sessionDir); i++) await delay(25);
  assert.ok(performance.now() - start < 1000);
  await assert.rejects(lstat(join(launchers, sessionDir)), { code: "ENOENT" });
  assert.equal((await open({ recordId })).recordId, recordId);
});

test("W2-34 stop recovers the registered CLI when the launcher cannot read cancellation", { skip: process.platform === "win32" }, async t => {
  const root = await temporaryDirectory(t, "Test User 中文 stopped launcher-");
  const launchers = join(root, "launchers");
  const app = { id: "windows-terminal", name: "Fixture terminal", launch: "wt", executable: "wt.exe", preferred: true } as const;
  const run: typeof runProcess = async () => {
    const runner = (await readdir(launchers)).find(file => file.endsWith(".cjs"))!;
    await once(spawn(process.execPath, [join(launchers, runner)], { stdio: "ignore" }), "spawn");
    return ok;
  };
  const launch = await openExternalTui(root, app, { command: process.execPath, cwd: root,
    args: ["-e", "setInterval(() => {}, 1000)"] }, undefined, run);
  const sessionDir = (await readdir(launchers)).find(file => file.startsWith("tui-"))!;
  const { pid, childPid } = JSON.parse(await readFile(join(launchers, sessionDir, "ready"), "utf8")) as { pid: number; childPid: number };
  try {
    process.kill(pid, "SIGSTOP");
    await Promise.all([launch.stop(), launch.stop()]);
    const actual = [await launch.done, isProcessAlive(pid), isProcessAlive(childPid)];
    t.diagnostic("after timed-out cancellation " + JSON.stringify(actual));
    assert.deepEqual(actual, [1, false, false]);
    assert.deepEqual(await readdir(launchers), []);
  } finally {
    if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
    if (isProcessAlive(childPid)) process.kill(childPid, "SIGKILL");
    await launch.stop();
  }
});

test("Linux launchers use sh and xdg-open returns while the browser command is still running", {
  skip: process.platform === "win32", timeout: 10_000,
}, async t => {
  const root = await temporaryDirectory(t, "hikoo Linux launch-");
  const command = join(root, "xdg-open"), started = join(root, "spawned"), ready = join(root, "release"), done = join(root, "opened");
  await writeFile(command, `#!/bin/sh
printf 'started' > "$HIKOO_TEST_SPAWNED"
tries=0
while [ "$tries" -lt 100 ]; do
  if [ -f "$HIKOO_TEST_RELEASE" ]; then
    printf '%s' "$1" > "$HIKOO_TEST_OPENED"
    exit 0
  fi
  sleep 0.10
  tries=$((tries + 1))
done
exit 1
`, { mode: 0o700 });
  setTestEnv(t, "PATH", root + delimiter + (process.env.PATH ?? ""));
  setTestEnv(t, "HIKOO_TEST_SPAWNED", started);
  setTestEnv(t, "HIKOO_TEST_RELEASE", ready);
  setTestEnv(t, "HIKOO_TEST_OPENED", done);
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "0");
  const url = "https://example.invalid/linux-launch";
  let result: ProcessResult | undefined;
  const opening = openExternalBrowser(url, { platform: "linux" }).then(value => { result = value; });
  try {
    for (let tries = 0; tries < 150 && !(await lstat(started).catch(() => undefined)); tries++) await delay(20);
    assert.equal(await readFile(started, "utf8"), "started");
    assert.equal(result?.code, 0, "xdg-open should return on spawn while the command is waiting");
    await assert.rejects(lstat(done), { code: "ENOENT" });
  } finally {
    await writeFile(ready, "");
    await opening;
  }
  let opened: string | undefined;
  for (let tries = 0; tries < 150 && !opened; tries++) {
    opened = await readFile(done, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!opened) await delay(20);
  }
  assert.equal(opened, url);

  const runner = await writeLauncher(root, 'console.log(process.argv[2]);', "linux");
  assert.match(await readFile(runner, "utf8"), /^#!\/bin\/sh\n/);
  const ran = await runProcess(runner, ["spaces & quotes '"]);
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "spaces & quotes '");
  assert.deepEqual(await planBrowser(root, "identity", "linux"), { args: [], isolated: false });
  const missing = await openExternalBrowser(url, { platform: "linux", env: { PATH: join(root, "missing") } });
  assert.match(missing.error ?? "", /ENOENT/);
});

test("isExternalOpenDisabled and openExternalBrowser suppress external launches only when opted in", async t => {
  for (const value of [undefined, "", "0", "false", "no"]) {
    assert.equal(isExternalOpenDisabled({ HIKOO_DISABLE_EXTERNAL_OPEN: value }), false);
  }
  for (const value of ["1", "true", "YES", " 1 "]) {
    assert.equal(isExternalOpenDisabled({ HIKOO_DISABLE_EXTERNAL_OPEN: value }), true);
  }

  const run = t.mock.fn(async (_cmd: string, _args?: string[]) => ok);
  const isolatedArgs = ["-n", "-a", "/Applications/Google Chrome.app", "--args", "--user-data-dir=/tmp/profile"];
  const url = "https://example.invalid/login";

  assert.equal((await openExternalBrowser(url, { args: isolatedArgs, env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "darwin", run })).code, 0);
  assert.equal((await openExternalBrowser(url, { env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "darwin", run })).code, 0);
  assert.equal((await openExternalBrowser(url, { env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "win32", run })).code, 0);
  assert.equal(run.mock.callCount(), 0);

  await openExternalBrowser(url, { args: isolatedArgs, env: {}, platform: "darwin", run });
  await openExternalBrowser(url, { env: {}, platform: "darwin", run });
  await openExternalBrowser(url, { env: {}, platform: "win32", run });
  await openExternalBrowser(url, { env: {}, platform: "linux", run });
  assert.deepEqual(run.mock.calls.map(call => call.arguments), [
    ["/usr/bin/open", [...isolatedArgs, url]],
    ["/usr/bin/open", [url]],
    ["rundll32", ["url.dll,FileProtocolHandler", url], { independentLifecycle: true }],
    ["xdg-open", [url]],
  ]);
});

test("HIKOO_DISABLE_EXTERNAL_OPEN makes writeBrowserLauncher an executable no-op and blocks runtime browser opens", {
  skip: process.platform === "win32",
}, async t => {
  const bin = await temporaryDirectory(t, "hikoo-noop-open-");
  const invoked = join(bin, "open-invoked");
  for (const tool of ["open", "xdg-open"]) {
    await writeFile(join(bin, tool), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(invoked)}\nexit 9\n`, { mode: 0o700 });
  }
  await writeFile(join(bin, "osascript"), '#!/bin/sh\nprintf \'[{"id":"com.google.Chrome","path":"/Applications/Google Chrome.app","preferred":true}]\'\n', { mode: 0o700 });
  setTestEnv(t, "PATH", bin + delimiter + (process.env.PATH ?? ""));
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");

  const privateRoot = await temporaryDirectory(t, "hikoo-launcher-noop-");
  const launcher = await writeBrowserLauncher(privateRoot, {
    isolated: true,
    browser: "Google Chrome",
    profilePath: join(privateRoot, "profile"),
    args: ["-n", "-a", "/Applications/Google Chrome.app", "--args", "--user-data-dir=" + join(privateRoot, "profile")],
  });
  assert.ok(launcher);
  assert.equal((await lstat(launcher)).mode & 0o777, 0o700);
  const launcherResult = await runProcess(launcher, ["https://example.invalid/auth"], { timeoutMs: 4_000 });
  assert.equal(launcherResult.code, 0, launcherResult.stderr);

  const official: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" };
  const oidc = createServer((req, res) => {
    if (req.url === "/.well-known/openid-configuration") {
      res.end(JSON.stringify({ authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token" }));
      return;
    }
    res.writeHead(404).end();
  });
  const issuer = await listenLoopback(t, oidc);
  const { home, vault, core, adapter, confirm } = await setupSessions(t, { pluginId: official.callerId });
  await confirm();

  // 1. Locations.openBrowser ("browsers.open")
  await writeResource(home, "identity", "saved", { harness: "local" });
  const browser = await core<{ isolated: boolean; warnings: unknown[] }>("browsers.open", { identity: "saved" });
  assert.equal(browser.isolated, true);
  assert.deepEqual(browser.warnings, []);

  // 2. HarnessAccountManager device-code login + browserLauncherPath
  let capturedLauncher: string | undefined;
  Object.assign(adapter, {
    authStart: async (options: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> => {
      capturedLauncher = options.browserLauncherPath;
      return { flowId: "device-flow", kind: "device-code", verificationUri: "https://example.invalid/device", userCode: "ABCD-1234" };
    },
  });
  await core("harnessAccounts.create", { id: "work", targetId: adapter.targetId, label: "Work" });

  // 1b. browsers.open managed account: reuses home/browsers/<accountId> and keeps existing cookies
  const accountProfile = join(home, "browsers", "work", "chrome");
  await mkdir(accountProfile, { recursive: true });
  const cookieSentinel = join(accountProfile, "Cookies");
  await writeFile(cookieSentinel, "keep-me");
  const accountBrowser = await core<{ isolated: boolean; profilePath?: string; warnings: unknown[] }>("browsers.open", { accountId: "work" });
  assert.equal(accountBrowser.isolated, true);
  assert.equal(accountBrowser.profilePath, accountProfile);
  assert.deepEqual(accountBrowser.warnings, []);
  assert.equal(await readFile(cookieSentinel, "utf8"), "keep-me");
  await assert.rejects(core("browsers.open", { accountId: "missing-account" }), { code: "NOT_FOUND" });
  await assert.rejects(lstat(join(home, "browsers", "missing-account")), { code: "ENOENT" });
  const nativeAccountId = "native-" + adapter.targetId;
  await assert.rejects(core("browsers.open", { accountId: nativeAccountId }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(lstat(join(home, "browsers", nativeAccountId)), { code: "ENOENT" });
  for (const bad of [{}, { identity: "saved", accountId: "work" }, { accountId: "work", extra: true }, { accountId: "../bad id" }])
    await assert.rejects(core("browsers.open", bad), { code: "INVALID_ARGUMENT" });

  const deviceFlow = await core<HarnessAuthStartResult>("harnessAccounts.auth.start", { accountId: "work", method: "device-code" });
  assert.equal(deviceFlow.flowId, "device-flow");
  assert.ok(capturedLauncher);
  assert.equal((await runProcess(capturedLauncher, ["https://example.invalid/device"], { timeoutMs: 4_000 })).code, 0);
  await core("harnessAccounts.auth.cancel", { accountId: "work" });

  // 3. GatewayAuthManager default openSubscriptionBrowser path
  const baseUrl = issuer + "/v1";
  const profile: HarnessSubscriptionProfile = {
    issuer, baseUrl: baseUrl + "/", protocols: ["openai-responses"],
    scopes: ["openid"], requiredScopes: ["openid"], resource: baseUrl,
    dynamicClientId: "dynamic_agent_client", clientName: "Hikoo", supportsQuota: false,
  };
  Object.assign(adapter, { capabilities: { ...adapter.capabilities, subscriptionOAuth: true }, subscriptionProfile: profile });
  await writeResource(home, "gateway", "sub", {
    upstreamUrl: profile.baseUrl, protocol: "openai-responses", authMode: "subscription", subscriptionTarget: adapter.targetId,
  });
  const gatewayFlow = await core<{ flowId: string }>("gateway.auth.start", { gatewayId: "sub", proxy: { mode: "direct" } }, official);
  assert.ok(gatewayFlow.flowId);
  await core("gateway.auth.cancel", { gatewayId: "sub" }, official);

  // 4. PlatformAccountGateway default openSystemBrowser path
  const platformAuth = new PlatformAccountGateway({ home, vault, origin: issuer });
  try {
    const platformFlow = await platformAuth.start(host);
    assert.ok(platformFlow.flowId);
    assert.deepEqual(platformAuth.cancel(host), { cancelled: true });
  } finally {
    platformAuth.dispose();
  }

  await assert.rejects(lstat(invoked), { code: "ENOENT" });
});

test("writeBrowserLauncher invokes /usr/bin/open on darwin to prevent PATH shim recursion", {
  skip: process.platform !== "darwin",
}, async t => {
  const privateRoot = await temporaryDirectory(t, "hikoo-launcher-darwin-");
  const launcher = await writeBrowserLauncher(privateRoot, {
    isolated: true,
    browser: "Google Chrome",
    profilePath: join(privateRoot, "profile"),
    args: ["-n", "-a", "/Applications/Google Chrome.app", "--args", "--user-data-dir=" + join(privateRoot, "profile")],
  }, {});
  assert.ok(launcher);
  const script = await readFile(launcher, "utf8");
  assert.ok(script.includes("spawn('/usr/bin/open',"), script);
  assert.equal(script.includes("spawn('open',"), false);
});

test("writeBrowserOpenShimDir returns undefined on non-darwin or without a browser launcher", async t => {
  const privateRoot = await temporaryDirectory(t, "hikoo-shim-noop-");
  assert.equal(await writeBrowserOpenShimDir(privateRoot, undefined, { platform: "darwin" }), undefined);
  assert.equal(await writeBrowserOpenShimDir(privateRoot, "", { platform: "darwin" }), undefined);
  assert.equal(await writeBrowserOpenShimDir(privateRoot, "/tmp/launcher.command", { platform: "linux" }), undefined);
  assert.equal(await writeBrowserOpenShimDir(privateRoot, "/tmp/launcher.command", { platform: "win32" }), undefined);
});

test("writeBrowserOpenShimDir intercepts single http(s) URLs and passes everything else through without recursion", {
  skip: process.platform !== "darwin",
}, async t => {
  const root = await temporaryDirectory(t, "hikoo-open-shim-");
  const privateRoot = join(root, "private");
  const launcherDir = join(root, "it's a dir");
  await mkdir(launcherDir, { recursive: true, mode: 0o700 });
  const fakeLauncher = join(launcherDir, "browser launcher.command");
  const fakeRealOpen = join(root, "fake-real-open");
  const launcherLog = join(root, "launcher.log");
  const realOpenLog = join(root, "real-open.log");

  await writeFile(fakeLauncher, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(launcherLog)}\n`, { mode: 0o700 });
  await writeFile(fakeRealOpen, `#!/bin/sh\nprintf '%s\\n' "$#|$*" >> ${JSON.stringify(realOpenLog)}\n`, { mode: 0o700 });

  const defaultShimDir = await writeBrowserOpenShimDir(privateRoot, fakeLauncher);
  assert.ok(defaultShimDir);
  const defaultScript = await readFile(join(defaultShimDir, "open"), "utf8");
  assert.ok(defaultScript.includes("exec '/usr/bin/open' \"$@\""), defaultScript);
  await rm(defaultShimDir, { recursive: true, force: true });

  const shimDir = await writeBrowserOpenShimDir(privateRoot, fakeLauncher, { realOpenPath: fakeRealOpen });
  assert.ok(shimDir);
  assert.equal((await lstat(join(shimDir, "open"))).mode & 0o777, 0o700);
  const env = { ...process.env, PATH: shimDir + delimiter + (process.env.PATH ?? "") };
  const invokeOpen = (...args: string[]) => runProcess("/bin/sh", ["-c", 'open "$@"', "sh", ...args], { env, timeoutMs: 4_000 });

  // 1) Single http/https URL -> isolated launcher, zero calls to real open
  assert.equal((await invokeOpen("https://example.invalid/oauth?a=1&b=2")).code, 0);
  assert.equal((await invokeOpen("http://127.0.0.1:4321/callback")).code, 0);
  assert.equal(await readFile(launcherLog, "utf8"), "https://example.invalid/oauth?a=1&b=2\nhttp://127.0.0.1:4321/callback\n");
  await assert.rejects(lstat(realOpenLog), { code: "ENOENT" });

  // 2) Non-URL / multi-arg / 0-arg -> passthrough to realOpenPath
  assert.equal((await invokeOpen("-a", "Finder", "/tmp")).code, 0);
  assert.equal((await invokeOpen("/tmp")).code, 0);
  assert.equal((await invokeOpen("https://a.invalid", "https://b.invalid")).code, 0);
  assert.equal((await invokeOpen("file:///tmp/report.html")).code, 0);
  assert.equal((await invokeOpen()).code, 0);
  assert.equal(
    await readFile(realOpenLog, "utf8"),
    "3|-a Finder /tmp\n1|/tmp\n2|https://a.invalid https://b.invalid\n1|file:///tmp/report.html\n0|\n",
  );
  assert.equal(await readFile(launcherLog, "utf8"), "https://example.invalid/oauth?a=1&b=2\nhttp://127.0.0.1:4321/callback\n");
});

test("terminal login and identity openTerminal prepend open shim dir to PATH and remove it on cleanup", {
  skip: process.platform !== "darwin",
}, async t => {
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");
  const { home, privateRoot, adapter, core, confirm } = await setupSessions(t, undefined, undefined, "fake-cli");
  await confirm();
  await writeResource(home, "identity", "saved", { harness: "local" });

  const calls: Array<{ env?: Record<string, string>; onExit?: (event: { exitCode: number }) => void }> = [];
  let shouldThrow = false;
  let nextTerminalId = 0;
  t.mock.method(PtyManager.prototype, "open", async (options: TerminalOpenOptions, onExit?: (event: { exitCode: number }) => void) => {
    if (shouldThrow) throw new Error("pty failed");
    calls.push({ env: options.env, onExit });
    return { terminalId: `term-${++nextTerminalId}` };
  });
  t.mock.method(PtyManager.prototype, "kill", async () => {});

  // 1) HarnessAccountManager kind === "terminal" flow under HIKOO_DISABLE_EXTERNAL_OPEN=1
  let flowSeq = 0;
  Object.assign(adapter, {
    authStart: async (): Promise<HarnessAuthStartResult> => ({ flowId: `term-flow-${++flowSeq}`, kind: "terminal" }),
    authCancel: async () => ({ cancelled: true }),
  });
  await core("harnessAccounts.create", { id: "work", targetId: adapter.targetId, label: "Work" });
  await core("harnessAccounts.auth.start", { accountId: "work", method: "terminal" });
  const authCall = calls.at(-1);
  assert.ok(authCall?.env?.BROWSER);
  const authShimDir = authCall.env.PATH?.split(delimiter)[0];
  assert.ok(authShimDir && authShimDir.startsWith(join(privateRoot, "launchers", "open-shim-")), authShimDir);
  assert.ok((await lstat(join(authShimDir, "open"))).isFile());
  assert.equal((await runProcess("/bin/sh", ["-c", 'open "https://example.invalid/auth"'], { env: authCall.env, timeoutMs: 4_000 })).code, 0);

  await core("harnessAccounts.auth.cancel", { accountId: "work" });
  await assert.rejects(lstat(authCall.env.BROWSER), { code: "ENOENT" });
  await assert.rejects(lstat(authShimDir), { code: "ENOENT" });

  // 2) Locations.openTerminal embedded success + exit cleanup
  const opened = await core<{ opened: boolean; mode: string }>("locations.openTerminal", { identity: "saved" });
  assert.deepEqual([opened.opened, opened.mode], [true, "embedded"]);
  const locCall = calls.at(-1);
  assert.ok(locCall?.env?.BROWSER);
  const locShimDir = locCall.env.PATH?.split(delimiter)[0];
  assert.ok(locShimDir && locShimDir.startsWith(join(privateRoot, "launchers", "open-shim-")), locShimDir);
  assert.equal((await runProcess("/bin/sh", ["-c", 'open "https://example.invalid/ide"'], { env: locCall.env, timeoutMs: 4_000 })).code, 0);
  locCall.onExit?.({ exitCode: 0 });
  for (let i = 0; i < 40; i++) {
    const exists = await lstat(locShimDir).then(() => true, () => false);
    if (!exists) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await assert.rejects(lstat(locCall.env.BROWSER), { code: "ENOENT" });
  await assert.rejects(lstat(locShimDir), { code: "ENOENT" });

  // 3) Locations.openTerminal error path leaves no leftover launcher or shim dir
  shouldThrow = true;
  await assert.rejects(core("locations.openTerminal", { identity: "saved" }), /pty failed/);
  assert.deepEqual(await readdir(join(privateRoot, "launchers")), []);
});
