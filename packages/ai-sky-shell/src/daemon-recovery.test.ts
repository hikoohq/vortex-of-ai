import * as assert from "node:assert/strict";
import { access, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { protocolMajor, servicePaths } from "@hikoo-core/ai-throne-runtime";
import {
  inspectDaemonProtocol,
  inspectDaemonProcess,
  parseDarwinProcess,
  readDaemonLockIdentity,
  recoverIncompatibleDaemon,
  shutdownDaemonAndManagedService,
  type RecoverIncompatibleDaemonOptions,
} from "./daemon-recovery.js";

const pid = 4321;
const uid = 501;
const linuxEntry = "/opt/Hikoo App/node_modules/@hikoo-core/ai-throne-runtime/dist/daemon-entry.mjs";
const windowsEntry = "C:\\Program Files\\Hikoo\\resources\\app.asar.unpacked\\node_modules\\@hikoo-core\\ai-throne-runtime\\dist\\daemon-entry.mjs";
const fixturePlatform = process.platform === "win32" ? "win32" : "linux";
function daemonCommand(home: string, entry?: string) {
  return fixturePlatform === "win32"
    ? '"C:\\Program Files\\Hikoo\\Hikoo.exe" "' + (entry ?? windowsEntry) + '" --hikoo-home "' + home + '"'
    : ["/opt/Hikoo App/Hikoo", entry ?? linuxEntry, "--hikoo-home", home].join("\0") + "\0";
}

async function fixture(t: TestContext, init: { lock?: unknown; discovery?: unknown } = { lock: { pid }, discovery: { pid } }) {
  const root = await mkdtemp(join(tmpdir(), "hr-"));
  const oldPrivate = process.env.HIKOO_PRIVATE_HOME;
  process.env.HIKOO_PRIVATE_HOME = join(root, "p");
  t.after(async () => {
    if (oldPrivate === undefined) delete process.env.HIKOO_PRIVATE_HOME;
    else process.env.HIKOO_PRIVATE_HOME = oldPrivate;
    await rm(root, { recursive: true, force: true });
  });
  const home = join(root, "data home");
  const paths = await servicePaths(home);
  if (init.lock !== undefined) await writeFile(paths.lock, JSON.stringify(init.lock));
  if (init.discovery !== undefined) await writeFile(paths.discovery, JSON.stringify(init.discovery));
  await writeFile(paths.hostToken, "{}");
  const snapshot = { uid, ownedByCurrentWindowsUser: true, startedAt: "start", commandLine: daemonCommand(paths.home) };
  const inspect = t.mock.fn(async (_pid: number) => alive ? snapshot : undefined);
  const events: string[] = [];
  let alive = init.lock !== undefined && (init.lock as { pid?: number }).pid === pid;
  let time = 0;
  const options: RecoverIncompatibleDaemonOptions = {
    home, platform: fixturePlatform, currentUid: uid, currentPid: pid + 1,
    inspectProcess: inspect,
    stopManagedService: async () => { events.push("stop managed"); return true; },
    killProcess: (candidate, signal) => {
      assert.equal(candidate, pid);
      if (signal === 0) {
        if (!alive) throw Object.assign(Error("exited"), { code: "ESRCH" });
        return;
      }
      events.push(signal);
      alive = false;
    },
    isEndpointAlive: async () => alive,
    now: () => time,
    sleep: async ms => { time += ms; },
  };
  return { root, paths, options, snapshot, inspect, events, time: () => time };
}

test("recovery validates the candidate before stopping management and signals each PID once", async t => {
  const { paths, options, events, inspect } = await fixture(t);
  const stop = options.stopManagedService!;
  const result = await recoverIncompatibleDaemon({ ...options, stopManagedService: async () => {
    assert.equal(inspect.mock.calls[0]?.arguments[0], pid);
    return stop();
  } });
  assert.equal(result.status, "recovered", result.reason);
  assert.deepEqual(result.stoppedPids, [pid]);
  assert.deepEqual(events, ["stop managed", "SIGTERM"]);
  for (const path of [paths.lock, paths.discovery, paths.hostToken]) await assert.rejects(access(path), { code: "ENOENT" });
});

test("recovery removes stale files for dead PIDs and leaves live unknown endpoints alone", async t => {
  const { paths, options, events } = await fixture(t, { lock: { pid: pid + 2 }, discovery: { protocol: 0 } });
  const refused = await recoverIncompatibleDaemon({ ...options, isEndpointAlive: async () => true });
  assert.equal(refused.status, "refused");
  assert.match(refused.reason!, /端点仍在监听/);
  await access(paths.lock);
  const cleaned = await recoverIncompatibleDaemon(options);
  assert.equal(cleaned.status, "cleaned-stale");
  assert.deepEqual(cleaned.stoppedPids, []);
  assert.deepEqual(events, []);
  for (const path of [paths.lock, paths.discovery, paths.hostToken]) await assert.rejects(access(path), { code: "ENOENT" });
});

test("a lock without a PID may be cleaned after the daemon startup window", async t => {
  const { paths, options, events } = await fixture(t, { lock: {} });
  assert.equal((await recoverIncompatibleDaemon(options)).status, "refused");
  await utimes(paths.lock, 1, 1);
  assert.equal((await recoverIncompatibleDaemon(options)).status, "cleaned-stale");
  assert.deepEqual(events, []);
});

test("a stale Unix socket can be removed without touching unrelated runtime files", { skip: process.platform === "win32" }, async t => {
  const { paths, options } = await fixture(t, {});
  const other = join(paths.runtime, "ports.json");
  await writeFile(other, "{}");
  const temporarySocket = paths.endpoint + "f";
  const server = createServer();
  await once(server.listen(temporarySocket), "listening");
  try { await rename(temporarySocket, paths.endpoint); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  const result = await recoverIncompatibleDaemon({ ...options, isEndpointAlive: undefined });
  assert.equal(result.status, "cleaned-stale");
  await assert.rejects(access(paths.endpoint), { code: "ENOENT" });
  assert.equal(await readFile(other, "utf8"), "{}");
});

test("ownership, entry and canonical home must all match before any candidate is stopped", async t => {
  const { paths, options, snapshot, events } = await fixture(t, { lock: { pid }, discovery: { pid: pid + 2 } });
  for (const [other, reason] of [
    [{ ...snapshot, uid: uid + 1, ownedByCurrentWindowsUser: false }, /不属于当前用户/],
    [{ ...snapshot, commandLine: daemonCommand(paths.home, (fixturePlatform === "win32" ? windowsEntry : linuxEntry) + ".backup") }, /无法确认进程入口/],
    [{ ...snapshot, commandLine: daemonCommand(tmpdir()) }, /与当前数据目录不一致/],
    [{ ...snapshot, commandLine: snapshot.commandLine.replace("--hikoo-home", "--unused") }, /无法确认进程的 --hikoo-home/],
  ] as const) {
    const result = await recoverIncompatibleDaemon({
      ...options, inspectProcess: async candidate => candidate === pid ? snapshot : other,
    });
    assert.equal(result.status, "refused");
    assert.deepEqual(result.stoppedPids, []);
    assert.equal(result.refusedPids?.[0].pid, pid + 2);
    assert.match(result.refusedPids?.[0].reason ?? "", reason);
    await access(paths.discovery);
  }
  assert.deepEqual(events, []);
});

test("a protected PID or a symbolic link is never read as a process target", async t => {
  const { root, paths, options, events, inspect } = await fixture(t);
  for (const protectedPid of [1, -pid, options.currentPid]) {
    await writeFile(paths.lock, JSON.stringify({ pid: protectedPid }));
    assert.equal((await recoverIncompatibleDaemon(options)).status, "refused");
  }
  assert.equal(inspect.mock.callCount(), 0);
  const target = join(root, "kept.json");
  await writeFile(target, JSON.stringify({ pid }));
  for (const artifact of [paths.lock, paths.discovery, paths.hostToken]) {
    await rm(artifact);
    await symlink(target, artifact);
    const result = await recoverIncompatibleDaemon(options);
    assert.equal(result.status, "refused");
    await rm(artifact);
  }
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(await readFile(target, "utf8"), JSON.stringify({ pid }));
  assert.deepEqual(events, []);
});

test("SIGKILL requires the same owned daemon after the SIGTERM timeout", async t => {
  const { paths, options, snapshot, events, time } = await fixture(t);
  const kill = options.killProcess!;
  const attempts: number[] = [];
  let mostRecentInspection = -1;
  const result = await recoverIncompatibleDaemon({
    ...options, inspectProcess: async () => { mostRecentInspection = time(); return snapshot; },
    killProcess: (candidate, signal) => {
      if (signal === "SIGTERM") { events.push(signal); return; }
      if (signal === "SIGKILL") {
        attempts.push(time());
        assert.equal(mostRecentInspection, time());
      }
      kill(candidate, signal);
    },
  });
  assert.equal(result.status, "recovered");
  assert.deepEqual(result.stoppedPids, [pid]);
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0] > 0 && attempts[0] <= 5000);
  assert.deepEqual(events, ["stop managed", "SIGTERM", "SIGKILL"]);
  await assert.rejects(access(paths.lock), { code: "ENOENT" });
});

test("a PID reused after SIGTERM is refused without sending SIGKILL or cleaning files", async t => {
  const { paths, options, snapshot, events } = await fixture(t);
  const result = await recoverIncompatibleDaemon({
    ...options,
    inspectProcess: async () => ({ ...snapshot, startedAt: events.includes("SIGTERM") ? "reused" : snapshot.startedAt }),
    killProcess: (_candidate, signal) => { if (signal) events.push(signal); },
  });
  assert.equal(result.status, "refused");
  assert.deepEqual(events, ["stop managed", "SIGTERM"]);
  assert.match(result.refusedPids?.[0].reason ?? "", /进程启动身份已变化/);
  await access(paths.lock);
});

test("managed stop failure and replacement of a live endpoint or lock preserve the runtime files", async t => {
  const { paths, options, events } = await fixture(t);
  const failed = await recoverIncompatibleDaemon({ ...options, stopManagedService: async () => { throw Error("bootout denied"); } });
  assert.equal(failed.status, "failed");
  assert.match(failed.reason!, /bootout denied/);
  assert.deepEqual(events, []);
  const listening = await recoverIncompatibleDaemon({ ...options, isEndpointAlive: async () => true });
  assert.equal(listening.status, "failed");
  assert.deepEqual(listening.stoppedPids, [pid]);
  await access(paths.discovery);

  const replacement = JSON.stringify({ pid: pid + 2 });
  const replaced = await recoverIncompatibleDaemon({ ...options, isEndpointAlive: async () => {
    await writeFile(paths.lock, replacement);
    return false;
  } });
  assert.equal(replaced.status, "refused");
  assert.equal(await readFile(paths.lock, "utf8"), replacement);
  await access(paths.hostToken);
});

test("macOS space-containing argv and Windows quoted arguments identify the same data home", async t => {
  const { root, paths, options, snapshot, events } = await fixture(t);
  const alias = join(root, "home alias");
  await symlink(paths.home, alias, process.platform === "win32" ? "junction" : "dir");
  const mac = {
    ...snapshot,
    executable: "/Applications/Hikoo App.app/Contents/MacOS/Hikoo",
    commandLine: "/Applications/Hikoo App.app/Contents/Resources/ai-throne-runtime/dist/service-entry.mjs " +
      "--throne-service --hikoo-home " + alias + " --hikoo-private-home " + join(root, "private home"),
  };
  const windows = {
    ...snapshot,
    ownedByCurrentWindowsUser: true,
    commandLine: '"C:\\Program Files\\Hikoo\\Hikoo.exe" --throne-service --hikoo-home "' + alias + '"',
  };
  for (const [platform, record] of [["darwin", mac], ["win32", windows]] as const) {
    if (platform === "darwin" && process.platform === "win32") continue;
    await writeFile(paths.lock, JSON.stringify({ pid }));
    let live = true;
    const result = await recoverIncompatibleDaemon({
      ...options, platform, inspectProcess: async () => live ? record : undefined,
      isEndpointAlive: async () => live,
      killProcess: (_candidate, signal) => {
        if (signal === "SIGTERM") live = false;
        if (signal === 0 && !live) throw Object.assign(Error("exited"), { code: "ESRCH" });
        assert.notEqual(signal, "SIGKILL");
      },
    });
    assert.equal(result.status, "recovered", result.reason);
  }
  assert.ok(events.length);

  await writeFile(paths.lock, JSON.stringify({ pid }));
  const result = await recoverIncompatibleDaemon({
    ...options, platform: "win32", inspectProcess: async () => ({ ...windows, ownedByCurrentWindowsUser: false }),
    stopManagedService: async () => assert.fail("foreign Windows process reached managed stop"),
  });
  assert.equal(result.status, "refused");
  assert.match(result.reason!, /不属于当前用户/);
});

test("macOS ps uses the complete final comm column for a spaced executable path", () => {
  const executable = "/Applications/Hikoo App.app/Contents/MacOS/Hikoo App";
  const commandLine = "/Applications/Hikoo App.app/Contents/Resources/ai-throne-runtime/dist/daemon-entry.mjs --hikoo-home /tmp/data home";
  const row = " 4321 501 S   Tue Dec 15 10:02:03 2026 " + executable + " " + commandLine + "\n";
  assert.deepEqual(parseDarwinProcess(pid, row, executable + "\n"), {
    uid, startedAt: "Tue Dec 15 10:02:03 2026", executable, commandLine,
  });
  assert.throws(() => parseDarwinProcess(pid, row, executable.slice(0, 16) + "\n"), /无法从进程检查结果确认启动参数/);
});

test("macOS recovery recognizes spaced Helper paths with either daemon entry form", {
  skip: process.platform === "win32",
}, async t => {
  const executable = "/Applications/Hikoo/Hikoo.app/Contents/Frameworks/Hikoo Helper.app/Contents/MacOS/Hikoo Helper";
  const resources = "/Applications/Hikoo/Hikoo.app/Contents/Resources";
  for (const entry of ["", resources + "/ai-throne-runtime/dist/service-entry.mjs "]) {
    await t.test(entry ? "explicit script entry" : "packaged flag entry", async t => {
      const { paths, options, events } = await fixture(t);
      const commandLine = entry + "--throne-service --hikoo-home " + paths.home;
      const row = " 4321 501 S   Tue Dec 15 10:02:03 2026 " + executable + " " + commandLine + "\n";
      const snapshot = parseDarwinProcess(pid, row, executable + "\n");
      assert.deepEqual(snapshot, { uid, startedAt: "Tue Dec 15 10:02:03 2026", executable, commandLine });
      let alive = true;
      const result = await recoverIncompatibleDaemon({
        ...options, platform: "darwin", inspectProcess: async () => alive ? snapshot : undefined,
        killProcess: (pid, signal) => {
          options.killProcess!(pid, signal);
          if (signal === "SIGTERM") alive = false;
        },
      });
      assert.equal(result.status, "recovered", result.reason);
      assert.deepEqual(events, ["stop managed", "SIGTERM"]);
    });
  }
});

test("macOS parses real ps output for the current process", { skip: process.platform !== "darwin" }, async t => {
  try {
    const snapshot = await inspectDaemonProcess("darwin", process.pid);
    assert.ok(snapshot?.executable);
    assert.equal(snapshot.uid, process.getuid!());
    assert.ok(snapshot.startedAt);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.env.CI !== "true" && (code === "EPERM" || code === "EACCES")) {
      t.skip("Local sandbox denies /bin/ps; macOS CI exercises the native parser.");
      return;
    }
    throw error;
  }
});

test("recoverIncompatibleDaemon aborts with instance-changed when a replacement daemon takes over daemon.lock", async t => {
  const { paths, options, events } = await fixture(t, {
    lock: { pid: pid + 10, token: "replacement-b" },
    discovery: { protocol: protocolMajor, version: "0.1.3", pid: pid + 10 },
  });
  const result = await recoverIncompatibleDaemon({
    ...options,
    expectedLock: { pid, token: "original-a" },
  });
  assert.equal(result.status, "instance-changed");
  assert.deepEqual(result.stoppedPids, []);
  assert.deepEqual(events, []);
  await access(paths.lock);
  await access(paths.discovery);
  assert.deepEqual(await readDaemonLockIdentity(options.home), { pid: pid + 10, token: "replacement-b" });
});

test("inspectDaemonProtocol flags higher protocol regardless of version field while permitting same/older protocol", async t => {
  for (const [discovery, expectedHigher] of [
    [{ protocol: protocolMajor + 1, version: "0.2.0", pid }, true],
    [{ protocol: protocolMajor + 1, version: "0.1.3", pid }, true],
    [{ protocol: protocolMajor + 1, pid }, true],
    [{ protocol: protocolMajor, version: "0.1.2", pid }, false],
    [{ protocol: protocolMajor - 1, version: "0.1.0", pid }, false],
  ] as const) {
    const { options } = await fixture(t, { lock: { pid }, discovery });
    const inspected = await inspectDaemonProtocol(options.home);
    assert.equal(inspected.higherProtocol, expectedHigher);
    assert.equal(inspected.protocol, discovery.protocol);
  }
});

test("full tray shutdown sends daemon.shutdown, runs bootout, surfaces stopManagedService failures, and preserves autostart preference", async t => {
  const { paths } = await fixture(t, { lock: { pid, token: "tok-1" } });
  const autostartFile = join(paths.home, "desktop", "autostart.json");
  await writeFile(autostartFile, JSON.stringify({ enabled: true })).catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(paths.home, "desktop"), { recursive: true });
    await writeFile(autostartFile, JSON.stringify({ enabled: true }));
  });

  const steps: string[] = [];
  const ok = await shutdownDaemonAndManagedService({
    client: {
      request: async <T = unknown>(method: string): Promise<T> => {
        steps.push(`ipc:${method}`);
        return true as T;
      },
      close: () => {
        steps.push("close");
      },
    },
    stopManagedService: async () => {
      steps.push("bootout");
      return true;
    },
  });
  assert.deepEqual(ok, {});
  assert.deepEqual(steps, ["ipc:daemon.shutdown", "close", "bootout"]);
  assert.deepEqual(JSON.parse(await readFile(autostartFile, "utf8")), { enabled: true });

  const failed = await shutdownDaemonAndManagedService({
    client: {
      request: async () => { throw Error("ipc closed"); },
      close: () => {},
    },
    stopManagedService: async () => { throw Error("launchctl bootout failed"); },
  });
  assert.equal(failed.shutdownError, "ipc closed");
  assert.equal(failed.stopManagedError, "launchctl bootout failed");
});

test("tray shutdown waits for the live daemon lock to be released before stopping its manager", async t => {
  const dir = await mkdtemp(join(tmpdir(), "daemon-shutdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockFile = join(dir, "daemon.lock");
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, token: "a".repeat(32) }));
  let closed!: () => void;
  const closing = new Promise<void>(resolve => { closed = resolve; });
  const stopManagedService = t.mock.fn(async () => true);
  const options = {
    lockFile,
    stopManagedService,
    client: { request: async <T>() => true as T, close: closed },
  };
  const stopped = shutdownDaemonAndManagedService(options);
  await closing;
  assert.equal(stopManagedService.mock.callCount(), 0);
  await unlink(lockFile);
  assert.deepEqual(await stopped, {});
  assert.equal(stopManagedService.mock.callCount(), 1);
});
