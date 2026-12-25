import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { findErrorEntry } from "@hikoo-core/ai-law-contracts";
import { DesktopAutostart, isAutostartAllowed, waitForDaemonRestartExit } from "./autostart.js";

const stoppingError = { code: "FAILED_PRECONDITION", details: { code: "DAEMON_STOPPING" } };

test("desktop startup falls back when registration is restricted and preserves probe recovery", async t => {
  const source = await readFile(new URL("../desktop/main.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function connectThroneOnce(");
  const end = source.indexOf("async function recoverAndReconnectThrone(", start);
  assert.ok(start >= 0 && end > start);
  const permission = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const incompatible = Object.assign(new Error("version mismatch"), { code: "DAEMON_VERSION_MISMATCH" });
  const register = t.mock.fn(async () => { throw permission; });
  const connect = t.mock.fn(async (options: unknown) => options);
  const probe = t.mock.fn(async () => ({ close() {} }));
  const warn = t.mock.fn();
  const attempt = runInNewContext("(" + source.slice(start, end).trim() + ")", {
    standalonePlugin: false, app: { isPackaged: true }, background: false,
    startup: { enabled: async () => true, ensure: register, refreshService: register },
    ThroneClient: { connect }, probeExistingDaemon: probe,
    isErrorCode: (error: { code?: string }, code: string) => error.code === code, console: { warn },
  }) as (options: object, refresh?: boolean) => Promise<unknown>;
  const result = { home: "fixture", autoSpawn: true, waitForService: false };
  for (const refresh of [false, true]) {
    assert.deepEqual({ ...await attempt({ home: "fixture" }, refresh) as object }, result);
  }
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(probe.mock.callCount(), 1);
  probe.mock.mockImplementation(async () => { throw incompatible; });
  await assert.rejects(attempt({ home: "fixture" }), { code: "DAEMON_VERSION_MISMATCH" });
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(register.mock.callCount(), 2);
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(process.cwd(), ".autostart-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const osHome = join(root, "user"), temp = join(root, "temp"), agents = join(osHome, "Library", "LaunchAgents");
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP, TEMP: process.env.TEMP,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HIKOO_DISABLE_AUTOSTART: process.env.HIKOO_DISABLE_AUTOSTART,
    HIKOO_NO_LAUNCH_AGENT: process.env.HIKOO_NO_LAUNCH_AGENT };
  process.env.HOME = osHome;
  process.env.USERPROFILE = osHome;
  process.env.TMPDIR = temp;
  process.env.TMP = temp;
  process.env.TEMP = temp;
  process.env.XDG_CONFIG_HOME = join(osHome, ".config");
  delete process.env.HIKOO_DISABLE_AUTOSTART;
  delete process.env.HIKOO_NO_LAUNCH_AGENT;
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await Promise.all([mkdir(agents, { recursive: true }), mkdir(temp)]);
  return { root, osHome, temp, agents, defaultHome: join(osHome, ".hikoo") };
}

async function installedLaunchAgent(t: TestContext, options: ConstructorParameters<typeof DesktopAutostart>[4]) {
  const { defaultHome, agents } = await fixture(t);
  const runtime = join(defaultHome, "runtime");
  const lock = join(runtime, "daemon.lock"), discovery = join(runtime, "daemon.json");
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  await mkdir(runtime, { recursive: true });
  const command = t.mock.fn(async (_file: string, _args: string[]) => ({ stdout: "" }));
  const startup = new DesktopAutostart(defaultHome, process.execPath, command, "darwin", { pollMs: 1, ...options });
  t.mock.method(startup, "allowed", async () => true);
  await startup.ensure();
  command.mock.resetCalls();
  return { lock, discovery, plist: join(agents, label + ".plist"), startup, command };
}

async function writeLegacyLaunchAgent(plist: string) {
  const exitTimeOut = /<key>\s*ExitTimeOut\s*<\/key>\s*<integer>\s*8\s*<\/integer>/;
  const current = await readFile(plist, "utf8");
  assert.match(current, exitTimeOut);
  await writeFile(plist, current.replace(exitTimeOut, ""));
}

test("isolated and opted-out homes never register or persist an autostart preference", async t => {
  const { root, osHome, temp, agents, defaultHome } = await fixture(t);
  const custom = join(root, "custom"), samePrefix = temp + "-other";
  await Promise.all([mkdir(custom), mkdir(samePrefix)]);
  const commands: string[] = [];
  const startup = new DesktopAutostart(custom, process.execPath, async file => { commands.push(file); return { stdout: "" }; });
  assert.equal(await isAutostartAllowed(custom, { HIKOO_NO_LAUNCH_AGENT: "1" }), false);
  assert.equal(await isAutostartAllowed(custom, { HIKOO_DISABLE_AUTOSTART: "1" }), false);
  if (process.platform !== "darwin") {
    assert.deepEqual(await startup.listBackgroundServices(), { supported: false, services: [] });
    return;
  }
  assert.equal(homedir(), osHome);
  assert.equal(await isAutostartAllowed(custom, { HIKOO_HOME: custom }), false);
  await startup.ensure();
  await startup.set(true);
  await startup.set(false);
  assert.deepEqual(commands, []);
  await assert.rejects(access(join(custom, "desktop", "autostart.json")), { code: "ENOENT" });
  await symlink(samePrefix, defaultHome);
  assert.equal(await isAutostartAllowed(defaultHome, {}), true);
  await rm(defaultHome);
  await symlink(temp, defaultHome);
  assert.equal(await isAutostartAllowed(defaultHome, {}), false);
  assert.deepEqual(await startup.listBackgroundServices(), { supported: true, services: [] });
  assert.equal(await realpath(agents), agents);
});

test("managed service actions skip an isolated home or explicit opt-out on all platforms", async t => {
  const { defaultHome, temp } = await fixture(t);
  const isolated = join(temp, ".hikoo");
  await Promise.all([mkdir(isolated), mkdir(defaultHome)]);
  const command = t.mock.fn(async () => ({ stdout: "" }));
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const startup = new DesktopAutostart(isolated, process.execPath, command, platform);
    assert.equal(await startup.stopManagedService(), false);
    await startup.refreshService();
    for (const setting of ["HIKOO_NO_LAUNCH_AGENT", "HIKOO_DISABLE_AUTOSTART"]) {
      const optedOut = new DesktopAutostart(defaultHome, process.execPath, command, platform);
      process.env[setting] = "1";
      assert.equal(await optedOut.stopManagedService(), false);
      await optedOut.refreshService();
      delete process.env[setting];
    }
  }
  assert.equal(command.mock.callCount(), 0);
});

test("managed service stop targets the current label and propagates unexpected failures", async t => {
  const { defaultHome } = await fixture(t);
  await mkdir(defaultHome);
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  const cases = [
    ["darwin", "launchctl", ["bootout", "gui/" + process.getuid?.() + "/" + label], [3, 113]],
    ["linux", "systemctl", ["--user", "stop", label + ".service"], [5]],
    ["win32", "schtasks.exe", ["/End", "/TN", label, "/HRESULT"], [0x80070002, 0x8004130b]],
  ] as const;
  for (const [platform, file, args, absentCodes] of cases) {
    if (platform === "darwin" && !process.getuid) continue;
    let code: number | undefined;
    const command = t.mock.fn(async () => {
      if (code !== undefined) throw Object.assign(Error("service command failed"), { code });
      return { stdout: "" };
    });
    const startup = new DesktopAutostart(defaultHome, process.execPath, command, platform);
    assert.equal(await startup.stopManagedService(), true);
    assert.deepEqual(command.mock.calls[0].arguments, [file, args]);
    for (const absent of absentCodes) {
      code = absent;
      assert.equal(await startup.stopManagedService(), false);
    }
    code = 7;
    await assert.rejects(startup.stopManagedService(), /service command failed/);
  }
});

test("refresh reloads the current executable without enabling opted-out preferences", async t => {
  const { defaultHome, agents, osHome } = await fixture(t);
  await mkdir(join(defaultHome, "desktop"), { recursive: true });
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  const file = join(defaultHome, "desktop", "autostart.json");
  await writeFile(file, '{"enabled":false}');
  for (const platform of ["darwin", "linux", "win32"] as const) {
    if (platform === "darwin" && !process.getuid) continue;
    const executable = platform === "linux" ? "/opt/new application/Hikoo" : join(osHome, "new application", "Hikoo");
    const command = t.mock.fn(async (_file: string, args: string[]) =>
      ({ stdout: args[0] === "list" ? '  "PID" = 1234;' : "" }));
    const startup = new DesktopAutostart(defaultHome, executable, command, platform, { isProcessAlive: () => false });
    // The fixture can live on a mounted build volume. Admission has its own test.
    if (platform === "darwin") t.mock.method(startup, "allowed", async () => true);
    await startup.refreshService();
    assert.equal(command.mock.callCount(), 0);
    await writeFile(file, '{"enabled":true}');
    await startup.refreshService();
    const commands = command.mock.calls.map(({ arguments: args }) => args);
    if (platform === "darwin") {
      const plist = join(agents, label + ".plist"), domain = "gui/" + process.getuid!();
      assert.ok((await readFile(plist, "utf8")).includes("<string>" + executable + "</string>"));
      assert.deepEqual(commands.slice(-2), [
        ["launchctl", ["bootout", domain + "/" + label]], ["launchctl", ["bootstrap", domain, plist]],
      ]);
    } else if (platform === "linux") {
      const unit = label + ".service";
      assert.ok((await readFile(join(osHome, ".config", "systemd", "user", unit), "utf8")).includes('ExecStart="' + executable + '"'));
      assert.ok(commands.some(([, args]) => args.includes("daemon-reload")));
      assert.deepEqual(commands.at(-1), ["systemctl", ["--user", "restart", unit]]);
    } else {
      const task = join(defaultHome, "desktop", "autostart-task.xml");
      assert.ok((await readFile(task, "utf8")).includes("<Command>" + executable + "</Command>"));
      assert.ok(commands.some(([, args]) => args[0] === "/Create" && args.includes(task)));
      assert.deepEqual(commands.at(-1), ["schtasks.exe", ["/Run", "/TN", label]]);
    }
    await writeFile(file, '{"enabled":false}');
  }
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { enabled: false });
});

test("systemd unit quotes literal dollar signs in the installation path", async t => {
  const { defaultHome, osHome } = await fixture(t);
  await mkdir(defaultHome);
  const executable = "/opt/Hikoo $install/${release}/Hikoo";
  const startup = new DesktopAutostart(defaultHome, executable, async () => ({ stdout: "" }), "linux");
  await startup.ensure();
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  const unit = await readFile(join(osHome, ".config", "systemd", "user", label + ".service"), "utf8");
  assert.ok(unit.includes('ExecStart="/opt/Hikoo $$install/$${release}/Hikoo"'));
});

test("refresh waits for the old LaunchAgent daemon lock before bootstrapping", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const { defaultHome } = await fixture(t);
  const pid = 1234;
  const lock = join(defaultHome, "runtime", "daemon.lock");
  const discovery = join(dirname(lock), "daemon.json");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid, token: "old" }));
  await writeFile(discovery, JSON.stringify({ pid }));

  let release: Promise<void> | undefined;
  const command = t.mock.fn(async (_file: string, args: string[]) => {
    if (args[0] === "bootout") {
      await rm(discovery);
      release = delay(75).then(() => rm(lock));
    }
    if (args[0] === "bootstrap") assert.equal(existsSync(lock), false);
    return { stdout: args[0] === "list" ? `  "PID" = ${pid};` : "" };
  });
  const startup = new DesktopAutostart(defaultHome, process.execPath, command, "darwin", {
    isProcessAlive: candidate => candidate === pid && existsSync(lock),
  });
  t.mock.method(startup, "allowed", async () => true);
  try {
    await startup.refreshService();
    assert.deepEqual(command.mock.calls.slice(-2).map(({ arguments: [, args] }) => args[0]), ["bootout", "bootstrap"]);
  } finally {
    await release;
  }
});

test("refresh bootstraps a LaunchAgent without a PID while an unrelated daemon holds the lock", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const { defaultHome } = await fixture(t);
  const lock = join(defaultHome, "runtime", "daemon.lock");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: "other" }));
  const command = t.mock.fn(async (_file: string, args: string[]) => {
    if (args[0] === "bootstrap") assert.equal(existsSync(lock), true);
    return { stdout: args[0] === "list" ? '  "LastExitStatus" = 0;' : "" };
  });
  const startup = new DesktopAutostart(defaultHome, process.execPath, command, "darwin");
  t.mock.method(startup, "allowed", async () => true);
  await startup.refreshService();
  assert.deepEqual(command.mock.calls.slice(-2).map(({ arguments: [, args] }) => args[0]), ["bootout", "bootstrap"]);
});

test("upgrading a legacy LaunchAgent waits for the old PID even after its lock disappears", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  for (const exits of [true, false]) await t.test(exits ? "old PID exits" : "old PID outlives the budget", async t => {
    const pid = 1234;
    let running = true, exited: Promise<void> | undefined;
    const { command, startup, lock, plist } = await installedLaunchAgent(t, {
      exitTimeoutMs: 80, isProcessAlive: candidate => candidate === pid && running,
    });
    await writeLegacyLaunchAgent(plist);
    await writeFile(lock, JSON.stringify({ pid, token: "old" }));
    command.mock.mockImplementation(async (_file, [action]) => {
      if (action === "bootout") {
        await rm(lock);
        if (exits) exited = delay(20).then(() => { running = false; });
      }
      if (action === "bootstrap") assert.equal(running, false);
      return { stdout: action === "list" ? `  "PID" = ${pid};` : "" };
    });

    try {
      if (exits) await startup.ensure();
      else await assert.rejects(startup.ensure(), stoppingError);
      assert.equal(command.mock.calls.at(-1)?.arguments[1][0], exits ? "bootstrap" : "bootout");
    } finally { await exited; }
  });
});

test("upgrading a legacy LaunchAgent preserves a healthy replacement PID", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const oldPid = 1234, newPid = 2345;
  const { command, startup, lock, discovery, plist } = await installedLaunchAgent(t, {
    isProcessAlive: pid => pid === oldPid || pid === newPid,
  });
  const record = (pid: number) => JSON.stringify({ pid });
  await writeLegacyLaunchAgent(plist);
  await Promise.all([writeFile(lock, record(oldPid)), writeFile(discovery, record(oldPid))]);
  let lists = 0;
  command.mock.mockImplementation(async (_file, [action]) => {
    if (action === "list") {
      if (++lists === 1) return { stdout: `  "PID" = ${oldPid};` };
      if (lists === 2) await Promise.all([writeFile(lock, record(newPid)), writeFile(discovery, record(newPid))]);
      return { stdout: `  "PID" = ${newPid};` };
    }
    assert.notEqual(action, "bootout");
    assert.notEqual(action, "bootstrap");
    return { stdout: "" };
  });
  await startup.ensure();
  assert.equal(JSON.parse(await readFile(lock, "utf8")).pid, newPid);
});

test("DAEMON_STOPPING is registered and admitted by desktop startup", async () => {
  assert.deepEqual(findErrorEntry("DAEMON_STOPPING"), { code: "DAEMON_STOPPING", ref: "AP-1137", categories: ["FAILED_PRECONDITION"], retryable: true });
  assert.match(await readFile(new URL("../desktop/main.mjs", import.meta.url), "utf8"), /startupCodes\s*=\s*new Set\s*\(\s*\[[^\]]*["']DAEMON_STOPPING["']/);
});

test("Windows retries registration with the new executable after a failed lock wait", async t => {
  const { defaultHome, osHome } = await fixture(t);
  await mkdir(defaultHome);
  const command = t.mock.fn(async (_file: string, _args: string[]) => ({ stdout: "" }));
  const previous = new DesktopAutostart(defaultHome, join(osHome, "previous", "Hikoo.exe"), command, "win32");
  await previous.ensure();

  const xml = join(defaultHome, "desktop", "autostart-task.xml");
  const previousDefinition = await readFile(xml, "utf8");
  const lock = join(defaultHome, "runtime", "daemon.lock");
  await mkdir(lock, { recursive: true });
  const executable = join(osHome, "updated", "Hikoo.exe");
  const current = new DesktopAutostart(defaultHome, executable, command, "win32");
  command.mock.resetCalls();
  await assert.rejects(current.ensure(), { code: "FORBIDDEN" });
  assert.equal(await readFile(xml, "utf8"), previousDefinition);
  assert.deepEqual(command.mock.calls.map(({ arguments: [, args] }) => args[0]), ["/End"]);

  await rm(lock, { recursive: true });
  command.mock.resetCalls();
  await current.ensure();
  assert.deepEqual(command.mock.calls.map(({ arguments: [, args] }) => args[0]), ["/End", "/Create", "/Change", "/Run"]);
  assert.ok((await readFile(xml, "utf8")).includes("<Command>" + executable + "</Command>"));
});

test("ensure reloads a changed definition and uses the daemon entry from the target bundle", async t => {
  const { defaultHome, agents, osHome } = await fixture(t);
  await mkdir(defaultHome);
  const previousVersion = process.env.HIKOO_APP_VERSION;
  process.env.HIKOO_APP_VERSION = "0.1.0-beta.1";
  t.after(() => {
    if (previousVersion === undefined) delete process.env.HIKOO_APP_VERSION;
    else process.env.HIKOO_APP_VERSION = previousVersion;
  });
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  for (const platform of ["darwin", "linux", "win32"] as const) {
    if (platform === "darwin" && !process.getuid) continue;
    const target = join(osHome, "updated App");
    const executable = platform === "darwin" ? join(target + ".app", "Contents", "MacOS", "Hikoo") : join(target, "Hikoo");
    const resources = platform === "darwin" ? join(dirname(executable), "..", "Resources") : join(target, "resources");
    const entry = join(resources, "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "service-entry.mjs");
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, "");
    let listedPid = 1234;
    const command = t.mock.fn(async (_file: string, args: string[]) =>
      ({ stdout: args[0] === "list" ? `  "PID" = ${listedPid};` : "" }));
    const previous = new DesktopAutostart(defaultHome, join(osHome, "previous", "Hikoo"), command, platform, { isProcessAlive: () => false });
    if (platform === "darwin") t.mock.method(previous, "allowed", async () => true);
    await previous.ensure();
    command.mock.resetCalls();
    const activePid = 2345;
    const current = new DesktopAutostart(defaultHome, executable, command, platform, { isProcessAlive: pid => pid === activePid });
    if (platform === "darwin") t.mock.method(current, "allowed", async () => true);
    await current.ensure();
    const actions = command.mock.calls.map(({ arguments: [, args] }) => args[0] === "--user" ? args[1] : args[0]);
    if (platform === "darwin") {
      assert.deepEqual(actions.slice(-2), ["bootout", "bootstrap"]);
      const plist = await readFile(join(agents, label + ".plist"), "utf8");
      assert.ok(plist.includes("<string>" + entry + "</string>"));
      assert.equal(plist.includes("HIKOO_APP_VERSION"), false);
    } else if (platform === "linux") {
      assert.deepEqual(actions, ["daemon-reload", "enable", "restart"]);
      const unit = await readFile(join(osHome, ".config", "systemd", "user", label + ".service"), "utf8");
      assert.ok(unit.includes(entry.replaceAll("\\", "\\\\")));
      assert.equal(unit.includes("HIKOO_APP_VERSION"), false);
    } else {
      assert.deepEqual(actions, ["/End", "/Create", "/Change", "/Run"]);
      const task = await readFile(join(defaultHome, "desktop", "autostart-task.xml"), "utf8");
      assert.ok(task.includes(entry));
    }
    command.mock.resetCalls();
    const lock = join(defaultHome, "runtime", "daemon.lock");
    const discovery = join(dirname(lock), "daemon.json");
    if (platform === "darwin") {
      await mkdir(dirname(lock), { recursive: true });
      await writeFile(lock, JSON.stringify({ pid: activePid, token: "active" }));
      await writeFile(discovery, JSON.stringify({ pid: activePid }));
      listedPid = activePid;
    }
    await current.ensure();
    if (platform === "darwin") await Promise.all([rm(lock), rm(discovery)]);
    assert.equal(command.mock.calls.some(({ arguments: [, args] }) =>
      args.includes("bootout") || args.includes("restart") || args.includes("/End") || args.includes("/Create")), false);
  }
});

test("LaunchAgent migrates its executable to the Helper and keeps the outer service entry", {
  skip: process.platform !== "darwin",
}, async t => {
  const { defaultHome, agents, osHome } = await fixture(t);
  await mkdir(defaultHome);
  const contents = join(osHome, "Applications", "Hikoo", "Hikoo.app", "Contents");
  const main = join(contents, "MacOS", "Hikoo");
  const helper = join(contents, "Frameworks", "Hikoo Helper.app", "Contents", "MacOS", "Hikoo Helper");
  const entry = join(contents, "Resources", "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "service-entry.mjs");
  for (const file of [main, entry]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "", { mode: 0o700 });
  }
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  const plist = join(agents, label + ".plist");
  const programArguments = async () => {
    const { stdout } = await promisify(execFile)("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist]);
    return JSON.parse(stdout).ProgramArguments.slice(0, 2);
  };
  const command = t.mock.fn(async (_file: string, args: string[]) => ({
    stdout: args[0] === "list" ? '"LastExitStatus" = 0;' : "",
  }));
  const startup = new DesktopAutostart(defaultHome, main, command, "darwin");
  await startup.ensure();
  assert.deepEqual(await programArguments(), [main, entry]);
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "", { mode: 0o700 });
  await t.test("upgrades an existing plist pointing at the main binary", async () => {
    command.mock.resetCalls();
    await startup.ensure();
    assert.deepEqual(await programArguments(), [helper, entry]);
    assert.deepEqual(command.mock.calls.slice(-2).map(({ arguments: [, args] }) => args[0]), ["bootout", "bootstrap"]);
  });
  await t.test("runs ensure from the Helper without losing the outer Resources directory", async () => {
    const fromHelper = new DesktopAutostart(defaultHome, helper, command, "darwin");
    await fromHelper.ensure();
    assert.deepEqual(await programArguments(), [helper, entry]);
    assert.deepEqual((await fromHelper.listBackgroundServices()).services.map(({ state }) => state), ["current"]);
    assert.deepEqual(await fromHelper.removeBackgroundServices([label]), {
      removed: [], skipped: [{ label, reason: "当前活跃主服务" }],
    });
  });
});

test("ensure starts an idle LaunchAgent or recovers a stale listing after the lock grace", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const pid = 1234;
  for (const missing of [false, true]) await t.test(missing ? "job disappeared before kickstart" : "stopping lock owner exited", async t => {
    let running = true, listed = true;
    const alive = t.mock.fn(() => running);
    const { command, startup, lock } = await installedLaunchAgent(t, { isProcessAlive: alive });
    await writeFile(lock, JSON.stringify({ pid, token: "stopping" }));
    let shutdown: Promise<void> | undefined;
    alive.mock.mockImplementation(() => {
      shutdown ??= rm(lock).then(() => { running = false; });
      return running;
    });
    command.mock.mockImplementation(async (_file, args) => {
      if (args[0] === "list") {
        const stdout = listed ? `  "PID" = ${pid};` : "";
        if (!running) listed = false;
        return { stdout };
      }
      if (args[0] === "kickstart") {
        assert.equal(args.length, 2);
        if (missing) throw Object.assign(Error("job unloaded"), { code: 113 });
      }
      return { stdout: "" };
    });
    try {
      await startup.ensure();
      assert.deepEqual(command.mock.calls.map(({ arguments: [, args] }) => args[0]).filter(action =>
        action !== "list" && action !== "enable"), missing ? ["kickstart", "bootstrap"] : ["kickstart"]);
    } finally {
      await shutdown;
    }
  });

  await t.test("lock grace elapsed while PID remained alive", async t => {
    let bootedOut = false, exitProbes = 0;
    const { command, startup } = await installedLaunchAgent(t, {
      lockGraceMs: 5, isProcessAlive: () => !bootedOut || ++exitProbes === 1,
    });
    command.mock.mockImplementation(async (_file, args) => {
      if (args[0] === "bootout") bootedOut = true;
      if (args[0] === "bootstrap") assert.equal(exitProbes, 2);
      return { stdout: args[0] === "list" ? `  "PID" = ${pid};` : "" };
    });
    await startup.ensure();
    assert.deepEqual(command.mock.calls.slice(-2).map(({ arguments: [, args] }) => args[0]), ["bootout", "bootstrap"]);
  });

  await t.test("bootout times out while the old PID remains alive", async t => {
    const { command, startup } = await installedLaunchAgent(t, {
      lockGraceMs: 0, exitTimeoutMs: 0, isProcessAlive: candidate => candidate === pid,
    });
    command.mock.mockImplementation(async (_file, args) => ({ stdout: args[0] === "list" ? `  "PID" = ${pid};` : "" }));
    await assert.rejects(startup.ensure(), stoppingError);
    assert.equal(command.mock.calls.at(-1)?.arguments[1][0], "bootout");
  });

  await t.test("lock grace elapsed with an exited PID still listed", async t => {
    const { command, startup } = await installedLaunchAgent(t, { lockGraceMs: 0, isProcessAlive: () => false });
    command.mock.mockImplementation(async (_file, args) => ({ stdout: args[0] === "list" ? `  "PID" = ${pid};` : "" }));
    await startup.ensure();
    assert.deepEqual(command.mock.calls.slice(-2).map(({ arguments: [, args] }) => args[0]), ["bootout", "bootstrap"]);
  });
});

test("ensure accepts a healthy LaunchAgent immediately or waits for a concurrent daemon to take the lock", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const pid = 2345;
  let listedPid = pid;
  const alive = t.mock.fn((candidate: number): boolean => candidate === pid);
  const { command, startup, lock, discovery } = await installedLaunchAgent(t, { isProcessAlive: alive, lockGraceMs: 5 });
  command.mock.mockImplementation(async (_file, args) => {
    if (args[0] !== "list") return { stdout: "" };
    const stdout = `  "PID" = ${listedPid};`;
    listedPid = pid;
    return { stdout };
  });
  const owner = JSON.stringify({ pid, token: "active" });
  await writeFile(lock, owner);
  await writeFile(discovery, JSON.stringify({ pid }));
  await startup.ensure();
  assert.deepEqual(command.mock.calls.map(({ arguments: [, args] }) => args[0]), ["enable", "list"]);
  assert.equal(alive.mock.callCount(), 1);

  await Promise.all([rm(lock), rm(discovery)]);
  command.mock.resetCalls();
  alive.mock.resetCalls();
  alive.mock.mockImplementation(candidate => {
    if (candidate !== pid) return false;
    if (!existsSync(lock)) writeFileSync(lock, owner);
    return true;
  });
  listedPid = pid - 1;
  await startup.ensure();
  assert.ok(alive.mock.calls.some(call => call.arguments[0] === pid));
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(discovery), false);
  assert.ok(command.mock.calls.every(({ arguments: [, args] }) => args[0] === "list" || args[0] === "enable"));
});

test("restart waits for lock release, daemon exit and launchd reclamation without signaling the daemon", {
  skip: !process.getuid, timeout: 3_000,
}, async t => {
  const alive = t.mock.fn(() => true);
  const { command, startup, lock } = await installedLaunchAgent(t, { isProcessAlive: alive });
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    assert.equal(signal, 0);
    return realKill(pid, signal);
  });
  const options = { expectedPid: process.pid, expectedToken: "old", managedAutostart: startup, pollMs: 1, exitTimeoutMs: 500 };
  await writeFile(lock, JSON.stringify({ pid: options.expectedPid, token: options.expectedToken }));
  assert.deepEqual(await waitForDaemonRestartExit(lock, { ...options, lockTimeoutMs: 0 }), { released: false, exited: false });
  assert.equal(alive.mock.callCount(), 0);

  let processProbes = 0, listProbes = 0;
  alive.mock.mockImplementation(() => {
    assert.equal(existsSync(lock), false);
    return ++processProbes === 1;
  });
  command.mock.mockImplementation(async (_file, args) => {
    assert.equal(args[0], "list");
    assert.ok(processProbes >= 2);
    return { stdout: ++listProbes === 1 ? `  "PID" = ${process.pid};` : "" };
  });
  const restarted = waitForDaemonRestartExit(lock, options);
  await rm(lock);
  assert.deepEqual(await restarted, { released: true, exited: true });
  assert.equal(listProbes, 2);

  alive.mock.mockImplementation(() => true);
  command.mock.resetCalls();
  assert.deepEqual(await waitForDaemonRestartExit(lock, { ...options, exitTimeoutMs: 10 }), { released: true, exited: false });
  assert.equal(command.mock.callCount(), 0);
});

test("temporary macOS executables cannot register autostart", async t => {
  const { defaultHome, agents } = await fixture(t);
  await mkdir(defaultHome);
  const command = t.mock.fn(async () => ({ stdout: "" }));
  for (const path of [
    "/Volumes/Hikoo/Hikoo.app/Contents/MacOS/Hikoo",
    "/private/var/folders/a/t/AppTranslocation/id/d/Hikoo.app/Contents/MacOS/Hikoo",
  ]) {
    const startup = new DesktopAutostart(defaultHome, path, command, "darwin");
    assert.equal(await startup.enabled(), false);
    await startup.ensure();
    await startup.refreshService();
  }
  assert.equal(command.mock.callCount(), 0);
  assert.deepEqual(await readdir(agents), []);
});

test("resume launches the registered definition without writing a standalone executable", async t => {
  const { defaultHome, agents } = await fixture(t);
  await mkdir(defaultHome);
  const label = "com.hikoohq.throne." + createHash("sha256").update(defaultHome).digest("hex").slice(0, 12);
  const plist = join(agents, label + ".plist");
  const definition = "<plist><dict><key>Label</key><string>" + label + "</string></dict></plist>";
  await writeFile(plist, definition);
  const command = t.mock.fn(async (_file: string, _args: string[]) => ({ stdout: "" }));
  for (const [platform, file, args] of [
    ["darwin", "launchctl", ["bootstrap", "gui/" + process.getuid?.(), plist]],
    ["linux", "systemctl", ["--user", "start", label + ".service"]],
    ["win32", "schtasks.exe", ["/Run", "/TN", label]],
  ] as const) {
    if (platform === "darwin" && !process.getuid) continue;
    command.mock.resetCalls();
    const startup = new DesktopAutostart(defaultHome, "/Volumes/Standalone/Standalone", command, platform);
    assert.equal(await startup.resumeManagedService(), true);
    assert.deepEqual(command.mock.calls.map(call => call.arguments), [[file, args]]);
  }
  assert.equal(await readFile(plist, "utf8"), definition);
  await assert.rejects(access(join(defaultHome, "desktop")), { code: "ENOENT" });
});

test("background cleanup rechecks classification, protects the current service and keeps plists after bootout errors", async t => {
  if (process.platform !== "darwin") {
    assert.deepEqual(await new DesktopAutostart("unused", process.execPath).removeBackgroundServices(["unused"]), { removed: [], skipped: [] });
    return;
  }
  const { root, agents, temp, defaultHome } = await fixture(t);
  const actual = join(root, "running"), alias = join(root, "alias"), healthy = join(root, "healthy");
  await Promise.all([mkdir(actual), mkdir(healthy), mkdir(defaultHome)]);
  await symlink(actual, alias);
  const labelFor = (path: string) => "com.hikoohq.throne." + createHash("sha256").update(path).digest("hex").slice(0, 12);
  const item = async (label: string, path: string, labelInPlist = label) => {
    await writeFile(join(agents, label + ".plist"), `<plist version="1.0"><dict><key>Label</key><string>${labelInPlist}</string><key>ProgramArguments</key><array><string>hikoo</string><string>--throne-service</string><string>--hikoo-home</string><string>${path}</string></array></dict></plist>`);
    return label;
  };
  const current = await item(labelFor(actual), temp), aliasLabel = await item(labelFor(alias), alias);
  const primary = await item(labelFor(defaultHome), defaultHome), other = await item(labelFor(healthy), healthy);
  const history = (name: string) => {
    const home = join(root, name);
    return item(labelFor(home), home);
  };
  const stale = await item(labelFor(temp), temp), failed = await history("missing");
  const moved = await history("moved"), unloaded = await history("unloaded");
  const migrated = await item(labelFor(join(root, "original")), join(root, "restored"));
  const fake = await item(labelFor("fake"), temp, stale), linked = labelFor("linked");
  await symlink(join(agents, stale + ".plist"), join(agents, linked + ".plist"));
  const attempted: string[] = [];
  const startup = new DesktopAutostart(actual, process.execPath, async (file, args) => {
    if (file === "plutil") return promisify(execFile)(file, args);
    if (args[0] === "list") return { stdout: `PID Status Label\n1234 0 ${other}\n2345 0 ${stale}\n` };
    assert.equal(args[0], "bootout");
    const label = args[1].split("/").at(-1)!;
    attempted.push(label);
    if (label === failed) throw Object.assign(Error("bootout denied"), { code: 5 });
    if (label === unloaded) throw Object.assign(Error("not loaded"), { code: 113, stderr: "Could not find specified service" });
    return { stdout: "" };
  });
  const items = new Map((await startup.listBackgroundServices()).services.map(row => [row.label, row]));
  for (const label of [current, aliasLabel]) assert.equal(items.get(label)?.state, "current");
  for (const label of [primary, other, fake, linked, migrated]) assert.equal(items.get(label)?.state, "protected");
  for (const label of [stale, failed, unloaded]) assert.equal(items.get(label)?.removable, true);
  // A definition that now points into the current home must survive a stale UI selection.
  await item(moved, alias);
  const [result, retry] = await Promise.all([
    startup.removeBackgroundServices([current, aliasLabel, primary, other, fake, linked, moved, stale, failed, unloaded, migrated, "../foreign"]),
    startup.removeBackgroundServices([stale]),
  ]);
  assert.deepEqual(result.removed, [stale, unloaded]);
  assert.deepEqual(retry.removed, []);
  assert.deepEqual(attempted, [stale, failed, unloaded]);
  await access(join(agents, failed + ".plist"));
  await access(join(agents, moved + ".plist"));
  await access(join(agents, migrated + ".plist"));
  await assert.rejects(access(join(agents, stale + ".plist")), { code: "ENOENT" });
});

test("background services reject redirected LaunchAgents directories", { skip: process.platform !== "darwin" }, async t => {
  for (const redirected of ["LaunchAgents", "Library"]) await t.test(redirected, async t => {
    const { root, osHome, agents, defaultHome } = await fixture(t);
    const managed = join(root, "managed"), directory = redirected === "Library" ? join(osHome, "Library") : agents;
    await rename(directory, managed);
    await symlink(managed, directory);
    const label = "com.hikoohq.throne.abcdef012345";
    const file = join(redirected === "Library" ? join(managed, "LaunchAgents") : managed, label + ".plist");
    const definition = JSON.stringify({ Label: label, ProgramArguments: ["hikoo", "--throne-service", "--hikoo-home", join(root, "missing")] });
    await writeFile(file, definition);
    const command = t.mock.fn(async (file: string) => ({ stdout: file === "plutil" ? definition : "" }));
    const startup = new DesktopAutostart(defaultHome, process.execPath, command);
    await assert.rejects(startup.listBackgroundServices(), { code: "FAILED_PRECONDITION" });
    await assert.rejects(startup.removeBackgroundServices([label]), { code: "FAILED_PRECONDITION" });
    assert.equal(command.mock.callCount(), 0);
    assert.equal(await readFile(file, "utf8"), definition);
  });
});

test("ensure cleans up residual same-home LaunchAgents (including symlink aliases) without touching other homes", {
  skip: process.platform !== "darwin",
}, async t => {
  const { root, agents, defaultHome } = await fixture(t);
  const aliasHome = join(root, "hikoo-alias");
  const otherHome = join(root, "other-home");
  await Promise.all([mkdir(defaultHome), mkdir(otherHome)]);
  await symlink(defaultHome, aliasHome);

  const labelFor = (path: string) => "com.hikoohq.throne." + createHash("sha256").update(path).digest("hex").slice(0, 12);
  const currentLabel = labelFor(defaultHome);
  const aliasLabel = labelFor(aliasHome);
  const liveAliasLabel = labelFor(aliasHome + "/./.");
  const failedLabel = labelFor(aliasHome + "/.");
  const otherLabel = labelFor(otherHome);
  assert.notEqual(aliasLabel, currentLabel);
  assert.notEqual(liveAliasLabel, currentLabel);
  assert.notEqual(failedLabel, currentLabel);

  const writePlist = async (label: string, homePath: string) => {
    const file = join(agents, label + ".plist");
    await writeFile(
      file,
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string><key>HIKOO_APP_VERSION</key><string>0.1.2</string></dict><key>ProgramArguments</key><array><string>/Applications/Hikoo/Hikoo.app/Contents/MacOS/Hikoo</string><string>--throne-service</string><string>--hikoo-home</string><string>${homePath}</string></array></dict></plist>`,
    );
    return file;
  };

  const aliasPlist = await writePlist(aliasLabel, aliasHome);
  const liveAliasPlist = await writePlist(liveAliasLabel, aliasHome);
  const failedPlist = await writePlist(failedLabel, aliasHome);
  const otherPlist = await writePlist(otherLabel, otherHome);
  const livePid = 7788;
  await mkdir(join(defaultHome, "runtime"), { recursive: true });
  await writeFile(join(defaultHome, "runtime", "daemon.lock"), JSON.stringify({ pid: livePid, token: "live" }));

  const prevVersion = process.env.HIKOO_APP_VERSION;
  process.env.HIKOO_APP_VERSION = "0.1.2";
  t.after(() => {
    if (prevVersion === undefined) delete process.env.HIKOO_APP_VERSION;
    else process.env.HIKOO_APP_VERSION = prevVersion;
  });

  const events: string[] = [];
  const command = t.mock.fn(async (file: string, args: string[]) => {
    if (file === "plutil") return promisify(execFile)(file, args);
    const action = args[0];
    if (action === "list") {
      return { stdout: args[1] === liveAliasLabel ? `  "PID" = ${livePid};` : "" };
    }
    if (action === "bootout") {
      const targetLabel = args[1]!.split("/").at(-1)!;
      events.push(`bootout:${targetLabel}`);
      if (targetLabel === failedLabel) throw Object.assign(Error("bootout denied"), { code: 5 });
      return { stdout: "" };
    }
    if (action === "bootstrap") {
      events.push(`bootstrap:${args[2]}`);
      return { stdout: "" };
    }
    return { stdout: "" };
  });

  const startup = new DesktopAutostart(defaultHome, "/Applications/Hikoo/Hikoo.app/Contents/MacOS/Hikoo", command, "darwin", {
    isProcessAlive: (pid) => pid === livePid,
  });
  await startup.ensure();

  // Residual alias pointing to defaultHome is booted out and deleted before bootstrap.
  assert.ok(events.includes(`bootout:${aliasLabel}`));
  assert.ok(events.includes(`bootout:${failedLabel}`));
  // Residual label currently holding live daemon.lock must NOT be booted out or deleted.
  assert.equal(events.includes(`bootout:${liveAliasLabel}`), false);
  await access(liveAliasPlist);
  assert.equal(events.includes(`bootout:${otherLabel}`), false);
  const currentPlist = join(agents, currentLabel + ".plist");
  assert.ok(events.indexOf(`bootout:${aliasLabel}`) < events.indexOf(`bootstrap:${currentPlist}`));
  await assert.rejects(access(aliasPlist), { code: "ENOENT" });
  // Failed bootout keeps its plist without blocking primary bootstrap.
  await access(failedPlist);
  // Unrelated home LaunchAgent remains completely untouched.
  await access(otherPlist);
  // Newly written primary plist omits static HIKOO_APP_VERSION.
  const written = await readFile(currentPlist, "utf8");
  assert.equal(written.includes("HIKOO_APP_VERSION"), false);
});
