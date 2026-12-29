import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { findIsolatedBrowserPids, isolatedSmokeUpdateEnv, matchesIsolatedBrowserCommand, startIsolated } from "./launch-isolated.mjs";

const cli = fileURLToPath(new URL("./launch-isolated.mjs", import.meta.url));
const command = (action, dir, ...args) => JSON.parse(execFileSync(process.execPath, [cli, action, "--dir", dir, ...args], { encoding: "utf8" }));
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const assertExited = pid => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

test("only an explicit smoke opt-in forwards the plugin update source and thin-shell settings", () => {
  const allowed = {
    HIKOO_ENABLE_SMOKE_UPDATES: "1", HIKOO_MARKET_ORIGIN: "http://127.0.0.1:2345",
    HIKOO_RELEASE_PUBLIC_KEY_PEM: "test\nkey", HIKOO_PLUGIN_HOT_UPDATE_POLL_MS: "300",
    HIKOO_THIN_SHELL_PORT: "2346", HIKOO_ENABLE_THIN_SHELL: "1",
  };
  assert.deepEqual(isolatedSmokeUpdateEnv({ ...allowed, HIKOO_ENABLE_SMOKE_UPDATES: undefined }), {});
  assert.deepEqual(isolatedSmokeUpdateEnv({ ...allowed, HIKOO_ENABLE_SMOKE_UPDATES: "0" }), {});
  assert.deepEqual(isolatedSmokeUpdateEnv({ ...allowed, HIKOO_HOME: "/somewhere", HIKOO_UNRELATED: "ignored" }), allowed);
});

test("isolates the desktop and bundled plugins, reports console failures, and stops the whole process group", {
  skip: process.platform === "win32",
}, async t => {
  const base = await mkdtemp(join(tmpdir(), "sk-"));
  const bundled = join(base, "plugins");
  const physical = join(base, "physical-" + "p".repeat(90)), short = join(base, "t"), alternate = join(base, "a");
  let dir;
  const daemon = join(base, "daemon.mjs"), desktop = join(base, "desktop.mjs");
  const runtime = new URL("../../packages/ai-throne-runtime/dist/", import.meta.url);
  const { packRelease, setTestEnv } = await import(new URL("test/daemon-fixture.js", runtime));
  const { ThroneClient } = await import(new URL("index.js", runtime));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pluginId = "hikoo.as-ai-has-written";
  await Promise.all([mkdir(bundled), mkdir(physical)]);
  await Promise.all([symlink(physical, short), symlink(physical, alternate)]);
  await packRelease(bundled, pluginId, "1.0.0", privateKey);
  await writeFile(daemon, `
    import { startThroneDaemon } from ${JSON.stringify(new URL("index.js", runtime).href)};
    import { realpath, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    await writeFile(join(process.env.HIKOO_HOME, "daemon-market-repo"), process.env.HIKOO_MARKET_REPO ?? "");
    const daemon = await startThroneDaemon({ home: await realpath(process.env.HIKOO_HOME), officialKey: ${JSON.stringify(publicKey.export({ type: "spki", format: "pem" }))} });
    process.on("SIGTERM", () => void daemon.stop());
    await daemon.closed;
  `);
  await writeFile(desktop, `
    import { spawn } from "node:child_process";
    import { readFileSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.on("SIGTERM", () => {
      const runtime = JSON.parse(readFileSync(join(process.env.HIKOO_HOME, "runtime", "daemon.json"), "utf8"));
      process.kill(runtime.pid, 0);
      writeFileSync(join(process.env.HIKOO_HOME, "desktop-quit"), "done");
      worker.once("exit", () => process.exit(0));
      worker.kill("SIGTERM");
    });
    const { HOME, HIKOO_HOME, HIKOO_PRIVATE_HOME, TMPDIR, TMP, TEMP, MAC_CHROMIUM_TMPDIR, ELECTRON_DISABLE_SANDBOX,
      HIKOO_NO_LAUNCH_AGENT, HIKOO_DISABLE_AUTOSTART, HIKOO_DISABLE_EXTERNAL_OPEN, HIKOO_MARKET_REPO,
      ELECTRON_RUN_AS_NODE, HIKOO_MEMBER_KEY_FILE } = process.env;
    writeFileSync(join(process.env.HIKOO_HOME, "observed.tmp"),
      JSON.stringify({ env: { HOME, HIKOO_HOME, HIKOO_PRIVATE_HOME, TMPDIR, TMP, TEMP, MAC_CHROMIUM_TMPDIR, ELECTRON_DISABLE_SANDBOX,
        HIKOO_NO_LAUNCH_AGENT, HIKOO_DISABLE_AUTOSTART, HIKOO_DISABLE_EXTERNAL_OPEN, HIKOO_MARKET_REPO,
        ELECTRON_RUN_AS_NODE, HIKOO_MEMBER_KEY_FILE },
        argv: process.argv, workerPid: worker.pid }));
    console.error("[ERROR] [shell] fixture renderer gone: clean-exit (exit 0)");
    renameSync(join(process.env.HIKOO_HOME, "observed.tmp"), join(process.env.HIKOO_HOME, "observed.json"));
    const ready = process.env.HIKOO_SMOKE_READY_FILE;
    writeFileSync(ready + ".tmp", JSON.stringify({ pid: process.pid }));
    renameSync(ready + ".tmp", ready);
    setInterval(() => {}, 1000);
  `);
  t.after(async () => {
    if (dir) {
      try { command("stop", dir); } catch (error) { if (error.status !== 1) throw error; }
    }
    await rm(base, { recursive: true, force: true });
  });
  setTestEnv(t, "HIKOO_MEMBER_KEY_FILE", join(base, "outside-member-key"));
  setTestEnv(t, "TMPDIR", short);
  setTestEnv(t, "ELECTRON_DISABLE_SANDBOX", "1");
  setTestEnv(t, "HIKOO_MARKET_REPO", bundled);
  const remoteDebuggingPort = 12345;
  const started = await startIsolated({ executable: process.execPath, args: [desktop], daemon, appTitle: "Smoke fixture" },
    { bundled, remoteDebuggingPort });
  dir = join(alternate, basename(started.rootDir));
  assert.equal(dirname(started.rootDir), short);
  assert.ok(Buffer.byteLength(join(await realpath(started.rootDir), "s/runtime/throne.sock")) > 104);
  assert.equal(started.running, true);
  assert.equal(started.appTitle, "Smoke fixture");
  const home = started.hikooHome;
  const daemonState = await readJson(join(home, "runtime", "daemon.json"));
  assert.equal(started.daemonPid, daemonState.pid);
  assert.equal(daemonState.endpoint, join(home, "runtime", "throne.sock"));
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(started.rootDir, "p"));
  const client = await ThroneClient.connect({ home, role: "control", autoSpawn: false });
  try { assert.ok((await client.listPlugins()).some(plugin => plugin.id === pluginId && plugin.version === "1.0.0")); }
  finally { client.close(); }
  const observedPath = join(home, "observed.json");
  let seen;
  for (let i = 0; !seen && i < 80; i++) {
    seen = await readJson(observedPath).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!seen) await delay(25);
  }
  assert.ok(seen, "the desktop ran with the isolated launch environment");
  const { env, argv, workerPid } = seen;
  const root = started.rootDir;
  assert.deepEqual([env.HOME, env.HIKOO_HOME, env.HIKOO_PRIVATE_HOME, env.TMPDIR], ["h", "s", "p", "t"].map(name => join(root, name)));
  assert.deepEqual([env.TMP, env.TEMP, env.MAC_CHROMIUM_TMPDIR], [env.TMPDIR, env.TMPDIR, env.TMPDIR]);
  assert.equal(env.ELECTRON_DISABLE_SANDBOX, "1");
  assert.deepEqual(
    [env.HIKOO_NO_LAUNCH_AGENT, env.HIKOO_DISABLE_AUTOSTART, env.HIKOO_DISABLE_EXTERNAL_OPEN, env.ELECTRON_RUN_AS_NODE],
    ["1", "1", "1", undefined],
  );
  assert.equal(env.HIKOO_MEMBER_KEY_FILE, undefined);
  assert.equal(env.HIKOO_MARKET_REPO, bundled);
  assert.equal(await readFile(join(home, "daemon-market-repo"), "utf8"), bundled);
  assert.ok(argv.includes(`--remote-debugging-port=${remoteDebuggingPort}`));
  assert.ok(argv.includes("--use-mock-keychain"));
  assert.ok(argv.includes(`--user-data-dir=${join(root, "u")}`));
  const status = command("status", dir);
  assert.deepEqual([status.electronPid, status.daemonPid, status.errorCount], [started.electronPid, started.daemonPid, 0]);
  await appendFile(started.logFile, "[ERROR] [shell] fixture renderer gone: crashed (exit 11)\n");
  assert.equal(command("status", dir).errorCount, 1);
  const agents = await readdir(join(env.HOME, "Library", "LaunchAgents")).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  assert.deepEqual(agents, []);
  const stopped = command("stop", dir);
  assert.deepEqual([stopped.running, stopped.electronPid, stopped.daemonPid], [false, null, null]);
  assert.equal(await readFile(join(home, "desktop-quit"), "utf8"), "done");
  for (const pid of [started.electronPid, started.daemonPid, workerPid]) assertExited(pid);
  assert.equal(command("stop", dir, "--cleanup").ok, true);
  await assert.rejects(readdir(dir), { code: "ENOENT" });
});

test("a packaged desktop startup error is returned by start and stops its daemon", {
  skip: process.platform !== "darwin",
}, async t => {
  const base = await mkdtemp(join(tmpdir(), "sk-"));
  const app = join(base, "Preview.app"), contents = join(app, "Contents");
  const appRoot = join(contents, "Resources", "app");
  const runtime = join(appRoot, "node_modules/@hikoo-core/ai-throne-runtime/dist");
  t.after(() => rm(base, { recursive: true, force: true }));
  for (const subdir of [join(contents, "MacOS"), join(appRoot, "desktop"), runtime]) await mkdir(subdir, { recursive: true });
  await writeFile(join(contents, "Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Smoke</string><key>CFBundleName</key><string>Package Name</string></dict></plist>');
  await writeFile(join(contents, "MacOS", "Smoke"), `#!/bin/sh
if [ "$ELECTRON_RUN_AS_NODE" = "1" ]; then exec "$SMOKE_TEST_NODE" "$@"; fi
echo '[ERROR] [shell] Isolated desktop startup failed: fixture' >&2
exit 1
`, { mode: 0o755 });
  await writeFile(join(runtime, "daemon-entry.mjs"), `
    import { renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const path = join(process.env.HIKOO_HOME, "runtime", "daemon.json");
    writeFileSync(path + ".tmp", JSON.stringify({ pid: process.pid }));
    renameSync(path + ".tmp", path);
    setInterval(() => {}, 1000);
  `);
  const product = { name: "hikoo-desktop", productName: "Hikoo", version: "0.1.0", build: "20261216010359342" };
  for (const [metadata, expectedTitle] of [
    [product, "Hikoo"],
    [{ ...product, title: "Fixture desktop title" }, "Fixture desktop title"],
  ]) {
    await t.test(`reports the window title ${expectedTitle}`, async () => {
      const dir = await mkdtemp(join(base, "r-"));
      await writeFile(join(appRoot, "desktop", "package.json"), JSON.stringify(metadata));
      assert.throws(() => execFileSync(process.execPath, [cli, "start", "--dir", dir, "--app", app], {
        encoding: "utf8", env: { ...process.env, SMOKE_TEST_NODE: process.execPath },
      }), error => {
        assert.equal(error.status, 1);
        const result = JSON.parse(error.stdout);
        assert.deepEqual([result.ok, result.running, result.errorCount, result.appTitle], [false, false, 1, expectedTitle]);
        assert.equal(result.logFile, join(result.rootDir, "launch.log"));
        return true;
      });
      assertExited((await readJson(join(dir, "s/runtime/daemon.json"))).pid);
    });
  }
});

test("status and cleanup preserve a private directory that was never started", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "sk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "launch.json");
  await writeFile(file, JSON.stringify({ program: "editor" }), { mode: 0o600 });
  for (const [action, ...args] of [["status"], ["stop", "--cleanup"]]) {
    assert.throws(() => command(action, dir, ...args), error => error.status === 1 && JSON.parse(error.stdout).ok === false);
  }
  assert.deepEqual(await readJson(file), { program: "editor" });
});

test("a start that loses the exclusive run reservation keeps the other run's files", { skip: process.platform === "win32" }, async t => {
  const base = await mkdtemp(join(tmpdir(), "sk-")), dir = join(base, "r");
  t.after(() => rm(base, { recursive: true, force: true }));
  const record = join(dir, ".hikoo-ui-smoke.json"), log = join(dir, "launch.log");
  const winner = { appTitle: "Winning start" };
  const app = {
    daemon: cli,
    get appTitle() {
      // The competing start reserves the same root after this start observed it empty.
      writeFileSync(record, JSON.stringify(winner), { flag: "wx", mode: 0o600 });
      writeFileSync(log, "The winning process started.", { mode: 0o600 });
      return "Losing start";
    },
  };
  await assert.rejects(startIsolated(app, { dir }), /隔离目录已被使用/);
  assert.deepEqual([await readJson(record), await readFile(log, "utf8")], [winner, "The winning process started."]);
});

test("isolated browser matching targets only the owned root (with realpath) and never sibling prefixes or plain Chrome", () => {
  const roots = ["/tmp/a", "/private/tmp/a"];
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/a/s/browsers/chrome https://example.com", roots), true);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/private/tmp/a/u", roots), true);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --restore-last-session", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/ab/s/browsers/chrome", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/private/tmp/ab/s/browsers/chrome", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/a", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --foo--user-data-dir=/tmp/a/s/chrome", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/user/Library/Application Support/Google/Chrome", roots), false);
  assert.equal(matchesIsolatedBrowserCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/anything/u", ["/", ""]), false);

  const psOutput = [
    "    1 Ss   /sbin/launchd",
    " 1001 S    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    " 1002 S    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/ab/s/browsers/chrome",
    " 1003 S    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/a/s/browsers/chrome",
    " 1004 S    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/private/tmp/a/s/browsers/edge",
    " 1005 Z    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/a/s/browsers/zombie",
    " 1006 S    /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/a/s/browsers/excluded",
  ].join("\n");
  assert.deepEqual(findIsolatedBrowserPids(psOutput, roots, new Set([1006])), [1003, 1004]);
});

test("stop cleans detached isolated browsers (SIGTERM and SIGKILL fallback) on normal and error paths without touching sibling or plain processes", {
  skip: process.platform === "win32",
}, async t => {
  const base = await mkdtemp(join(tmpdir(), "sk-"));
  const dir = join(base, "a");
  const daemon = join(base, "daemon.mjs"), desktop = join(base, "desktop.mjs"), browserScript = join(base, "browser.mjs");
  const children = [];
  const spawnDetached = (args = []) => {
    const child = spawn(process.execPath, [browserScript, ...args], { detached: true, stdio: "ignore" });
    children.push(child);
    return child;
  };
  const waitExit = async pid => {
    for (let i = 0; i < 60; i++) {
      try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return; }
      await delay(25);
    }
    assertExited(pid);
  };
  t.after(async () => {
    for (const child of children) {
      if (child.pid) {
        try { process.kill(child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
    try { command("stop", dir); } catch (error) { if (error.status !== 1) throw error; }
    await rm(base, { recursive: true, force: true });
  });
  await writeFile(daemon, `
    import { renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const path = join(process.env.HIKOO_HOME, "runtime", "daemon.json");
    writeFileSync(path + ".tmp", JSON.stringify({ pid: process.pid }));
    renameSync(path + ".tmp", path);
    setInterval(() => {}, 1000);
  `);
  await writeFile(desktop, `
    import { renameSync, writeFileSync } from "node:fs";
    const ready = process.env.HIKOO_SMOKE_READY_FILE;
    writeFileSync(ready + ".tmp", JSON.stringify({ pid: process.pid }));
    renameSync(ready + ".tmp", ready);
    setInterval(() => {}, 1000);
  `);
  await writeFile(browserScript, `
    if (process.argv.includes("--ignore-term")) process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
  `);

  const started = await startIsolated({ executable: process.execPath, args: [desktop], daemon, appTitle: "Cleanup fixture" }, { dir });
  const rootDir = started.rootDir;
  const physical = await realpath(rootDir);
  const rootVariants = [...new Set([rootDir, physical])];
  const orphanTerm = spawnDetached([`--user-data-dir=${join(rootVariants[0], "s/browsers/chrome")}`]);
  const orphanKill = spawnDetached(["--ignore-term", `--user-data-dir=${join(rootVariants.at(-1), "s/browsers/edge")}`]);
  const sibling = spawnDetached([`--user-data-dir=${join(rootDir + "b", "s/browsers/chrome")}`]);
  const plain = spawnDetached(["--restore-last-session"]);
  await delay(150);
  for (const child of [orphanTerm, orphanKill, sibling, plain]) assert.doesNotThrow(() => process.kill(child.pid, 0));

  const stopped = command("stop", dir);
  assert.equal(stopped.ok, true);
  await waitExit(orphanTerm.pid);
  await waitExit(orphanKill.pid);
  assert.doesNotThrow(() => process.kill(sibling.pid, 0));
  assert.doesNotThrow(() => process.kill(plain.pid, 0));

  // Error path inside stop(): broken layout throws, yet detached orphan for this root is still cleaned up.
  await rm(join(rootDir, "h"), { recursive: true, force: true });
  const errorPathOrphan = spawnDetached([`--user-data-dir=${join(rootVariants.at(-1), "s/browsers/chrome")}`]);
  await delay(150);
  assert.doesNotThrow(() => process.kill(errorPathOrphan.pid, 0));
  assert.throws(() => command("stop", dir), error => error.status === 1 && JSON.parse(error.stdout).ok === false);
  await waitExit(errorPathOrphan.pid);
  assert.doesNotThrow(() => process.kill(sibling.pid, 0));
  assert.doesNotThrow(() => process.kill(plain.pid, 0));
});
