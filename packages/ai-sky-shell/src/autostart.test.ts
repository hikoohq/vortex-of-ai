import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { DesktopAutostart, isAutostartAllowed } from "./autostart.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(process.cwd(), ".autostart-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const osHome = join(root, "user"), temp = join(root, "temp"), agents = join(osHome, "Library", "LaunchAgents");
  const original = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = osHome;
  process.env.TMPDIR = temp;
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await Promise.all([mkdir(agents, { recursive: true }), mkdir(temp)]);
  return { root, osHome, temp, agents, defaultHome: join(osHome, ".hikoo") };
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
