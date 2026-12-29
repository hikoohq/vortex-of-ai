import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { type RemoteEnvCommandResult, type MountedTargetEnvironment } from "@hikoo-core/ai-law-contracts";
import { runProcess } from "@hikoo-core/ai-tide-core";
import { RemoteDeviceLeaseTable } from "../remote-device-leases.js";
import { collectRemoteArtifact, RemoteEnvHost, windowsBorrowCommand } from "../remote-env-host.js";
import { RemoteMemberHost } from "../remote-member-host.js";
import { RemoteNodeCapabilities } from "../remote-node-capabilities.js";
import { WakeInhibitor } from "../wake-inhibitor.js";
import { setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

const adb: MountedTargetEnvironment = { id: "adb:fixture", kind: "android-device", name: "Fixture handset",
  exclusive: true, state: "online", redlineNote: "Fixture only" };
const deviceId = "hk_dev_" + "d".repeat(32);
const node = (script: string) => (process.platform === "win32" ? "& " : "") + JSON.stringify(process.execPath) + " -e '" +
  (process.platform === "win32" ? script.replaceAll("'", "''") : script.replaceAll("'", "'\''")) + "'";

test("environment host isolates scopes, connection ownership and device leases across interrupt and timeout", async t => {
  const storageRoot = await realpath(await temporaryDirectory(t, "Borrow Environment "));
  const leases = new RemoteDeviceLeaseTable(), wake = new WakeInhibitor();
  let enabled = false;
  let notify!: () => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const host = new RemoteEnvHost({ storageRoot: () => storageRoot, enabled: () => enabled, wake, leases,
    capabilities: { targets: async () => ({ targets: leases.describe([adb]), probedAt: new Date().toISOString(), sandbox: { supported: false } }) },
    changed: () => { if (host.list().length) notify(); },
  });
  t.after(async () => { await host.close(); wake.close(); });
  const workspaceId = "project", callerScope = "build";
  const first = { runId: randomUUID(), workspaceId, memberId: "one" };
  const second = { runId: randomUUID(), workspaceId, memberId: "two" };
  const prepare = (coords: typeof first, scope: string, command: string, timeoutMs?: number) => host.invoke(deviceId, coords.memberId, "prepare", {
    ...coords, callerScope: scope, repoIds: [], deviceIds: [adb.id], timeoutMs, command,
  });
  const invoke = (coords: typeof first, method: string) => host.invoke(deviceId, coords.memberId, method, coords);
  const active = node("setTimeout(() => {}, 10_000);");
  await assert.rejects(prepare(first, callerScope, active), { code: "FORBIDDEN" });
  enabled = true;
  await prepare(first, callerScope, active);
  const firstRun = invoke(first, "run") as Promise<RemoteEnvCommandResult>;
  await entered;
  await assert.rejects(host.invoke(deviceId, "stranger", "run", first), { code: "NOT_FOUND" });
  const deviceBusy = (error: unknown) => {
    const failure = error as { code?: string; details?: { code?: string; lease?: { memberId: string } } };
    return failure.code === "BUSY" && failure.details?.code === "DEVICE_BUSY" && failure.details.lease?.memberId === "one";
  };
  await assert.rejects(prepare(second, "another-scope", active), deviceBusy);
  await assert.rejects(prepare(second, callerScope, active), deviceBusy);
  await assert.rejects(prepare({ ...first, runId: randomUUID() }, callerScope, active), deviceBusy);
  await assert.rejects(invoke(second, "run"), { code: "NOT_FOUND" });
  assert.deepEqual(await host.interrupt(first.runId), { interrupted: true });
  assert.equal((await firstRun).interrupted, true);
  assert.equal(leases.describe([adb])[0].lease, undefined);
  const output = { ...second, runId: randomUUID() };
  await prepare(output, callerScope, node('process.stdout.write("HEAD" + "x".repeat(80_000) + "TAIL");'));
  const result = await invoke(output, "run") as RemoteEnvCommandResult;
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^HEAD[\s\S]*14472 bytes omitted[\s\S]*TAIL$/);
  assert.equal(result.targets[0].redlineNote, "Fixture only");
  await invoke(output, "finish");

  const expired = { ...first, runId: randomUUID() };
  const marker = join(storageRoot, "remote-workspaces", "hk_host_" + "d".repeat(32), workspaceId, "envs", callerScope, "child-left-file");
  const child = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 1100)`;
  await prepare(expired, callerScope, node(
    `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" }); setTimeout(() => {}, 10_000);`), 300);
  const timeout = await invoke(expired, "run") as RemoteEnvCommandResult;
  assert.equal(timeout.timedOut, true);
  await wait(1200);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  await invoke(expired, "finish");
  assert.equal(host.count, 0);
});

test("an environment command receives installed tool paths and proxies with an isolated temp", async t => {
  const storageRoot = await realpath(await temporaryDirectory(t, "Borrow SDK "));
  const profile = join(storageRoot, "Profile with spaces");
  const proxy = "http://proxy.invalid:8888";
  setTestEnv(t, "ANDROID_SDK_ROOT", join(profile, "SDK"));
  setTestEnv(t, "HTTPS_PROXY", proxy);
  setTestEnv(t, "HIKOO_TEST_SECRET_TOKEN", "private-fixture");
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const originalHome = process.env[homeKey];
  const wake = new WakeInhibitor();
  const host = new RemoteEnvHost({ storageRoot: () => storageRoot, enabled: () => true, wake, leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => { throw Error("No device probe expected"); } }, changed() {} });
  t.after(async () => { await host.close(); wake.close(); });
  const coords = { runId: randomUUID(), workspaceId: "project", memberId: "one" };
  const script = `console.log(JSON.stringify([process.env.${homeKey}, process.env.ANDROID_SDK_ROOT, process.env.HTTPS_PROXY,
    process.env.TMPDIR, process.env.HIKOO_TEST_SECRET_TOKEN]));`.replaceAll("\n", " ");
  await host.invoke(deviceId, "connection", "prepare", { ...coords, callerScope: "build", repoIds: [], command: node(script) });
  const result = await host.invoke(deviceId, "connection", "run", coords) as RemoteEnvCommandResult;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [originalHome ?? null, join(profile, "SDK"), proxy,
    join(storageRoot, "remote-workspaces", deviceId.replace("hk_dev_", "hk_host_"), "project", "envs", "build", ".hikoo", "tmp"), null]);
});

test("a borrowed command can invoke adb installed only under the Android SDK", async t => {
  const root = await realpath(await temporaryDirectory(t, "Android SDK "));
  const tools = join(root, "platform-tools");
  await mkdir(tools);
  const windows = process.platform === "win32";
  await writeFile(join(tools, windows ? "adb.cmd" : "adb"), windows ? "@echo fixture-device\r\n" : "#!/bin/sh\necho fixture-device\n", { mode: 0o700 });
  setTestEnv(t, "ANDROID_HOME", root);
  setTestEnv(t, "PATH", windows ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0") : "/usr/bin:/bin");
  const wake = new WakeInhibitor();
  const host = new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, wake, leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => { throw Error("No device probe expected"); } }, changed() {} });
  t.after(async () => { await host.close(); wake.close(); });
  const coords = { runId: randomUUID(), workspaceId: "project", memberId: "one" };
  await host.invoke(deviceId, "connection", "prepare", { ...coords, callerScope: "build", repoIds: [], command: "adb devices" });
  const result = await host.invoke(deviceId, "connection", "run", coords) as RemoteEnvCommandResult;
  assert.equal(result.stdout.trim(), "fixture-device", result.stderr);
});

test("concurrent forced probes share a cold SDK adb start and allow a later retry", async t => {
  const root = await temporaryDirectory(t, "Cold SDK "), tools = join(root, "platform-tools");
  await mkdir(tools);
  setTestEnv(t, "ANDROID_HOME", root);
  setTestEnv(t, "PATH", tools);
  const windows = process.platform === "win32", probe = join(root, "probe.cjs");
  const command = `"${process.execPath}" "${probe}"`;
  await writeFile(join(tools, windows ? "adb.cmd" : "adb"), windows ? `@${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
  await writeFile(probe, `
    const fs = require("node:fs"), starts = __dirname + "/starts";
    if (process.argv[2] === "start-server") setTimeout(() => fs.appendFileSync(starts, "s"), fs.existsSync(starts) ? 0 : 3200);
    else if (process.argv.length === 4 && process.argv[2] === "devices" && process.argv[3] === "-l")
      setTimeout(() => console.log("fixture device model:Phone"), fs.existsSync(starts) ? 0 : 3200);
  `);
  const caps = new RemoteNodeCapabilities(async () => ({ harnesses: [], adapters: [], issues: [] }),
    async () => ({ identities: [], issues: [] }), () => []);
  for (const result of await Promise.all([caps.targets(true), caps.targets(true)]))
    assert.ok(result.targets.some(target => target.id === adb.id && target.state === "online"));
  assert.equal(await readFile(join(root, "starts"), "utf8"), "s");
  await caps.targets(true);
  assert.equal(await readFile(join(root, "starts"), "utf8"), "ss");
});

async function screenshots(t: TestContext, storageRoot: string, artifactPaths: string[], script: string) {
  const wake = new WakeInhibitor();
  const host = new RemoteEnvHost({ storageRoot: () => storageRoot, enabled: () => true, wake, leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => { throw Error("No device probe expected"); } }, changed() {} });
  t.after(async () => { await host.close(); wake.close(); });
  const coords = { runId: randomUUID(), workspaceId: "project", memberId: "one" };
  await host.invoke(deviceId, "connection", "prepare", { ...coords, callerScope: "build", repoIds: [], artifactPaths, command: node(script) });
  const result = await host.invoke(deviceId, "connection", "run", coords) as RemoteEnvCommandResult;
  assert.equal(result.exitCode, 0, result.stderr);
  return (index: number, offset?: number) => host.invoke(deviceId, "connection", "artifact", { ...coords, index, offset });
}

test("artifact paths tolerate a symlinked storage root and still reject escapes", async t => {
  const root = await temporaryDirectory(t, "Storage "), alias = join(root, "alias");
  await mkdir(join(root, "data"));
  await symlink(join(root, "data"), alias, "junction");
  const read = await screenshots(t, alias, ["ok.png"], 'require("node:fs").writeFileSync("ok.png","ok")');
  assert.deepEqual(await read(0), { name: "ok.png", mimeType: "image/png", dataBase64: "b2s=" });
  await assert.rejects(screenshots(t, alias, ["../outside.png"], "process.exit(0)"), { code: "INVALID_ARGUMENT" });
});

test("large native screenshots are collected in bounded chunks", async t => {
  const root = await realpath(await temporaryDirectory(t, "Screenshots "));
  const read = await screenshots(t, root, ["shot.png", "huge.webp"],
    'const fs=require("node:fs");fs.writeFileSync("shot.png",Buffer.alloc(2574157,"abc"));fs.writeFileSync("huge.webp",Buffer.alloc(8388609))');
  const image = await collectRemoteArtifact(async offset => {
    const part = await read(0, offset);
    assert.ok(Buffer.byteLength(JSON.stringify(part)) < 512 * 1024);
    return part;
  });
  assert.deepEqual(image, { name: "shot.png", mimeType: "image/png", dataBase64: Buffer.alloc(2_574_157, "abc").toString("base64") });
  await assert.rejects(read(0), { code: "INVALID_ARGUMENT" });
  await assert.rejects(read(1, 0), { code: "INVALID_ARGUMENT" });
});

test("force release compares the visible lease and notifies only for changes", t => {
  const notify = t.mock.fn();
  const leases = new RemoteDeviceLeaseTable(notify);
  const holder = { holderKey: "seat:one", mode: "seat", hubHostId: "hub", workspaceId: "project", memberId: "one" } as const;
  const first = leases.acquire([adb], [adb.id], holder)[0].lease!;
  assert.equal(leases.release(first.holderKey), true);
  const next = leases.acquire([adb], [adb.id], holder)[0].lease!;
  const options = { deviceId: adb.id, expectedHolderKey: first.holderKey, expectedAcquiredAt: first.acquiredAt };
  assert.deepEqual(leases.forceRelease(options), { stale: true });
  assert.deepEqual(leases.describe([adb])[0].lease, next);
  assert.equal(notify.mock.callCount(), 3);
  assert.deepEqual(leases.forceRelease({ ...options, expectedAcquiredAt: next.acquiredAt }), { lease: next });
  assert.deepEqual(leases.forceRelease({ deviceId: adb.id }), { lease: undefined });
  assert.equal(leases.describe([adb])[0].lease, undefined);
  assert.equal(notify.mock.callCount(), 4);
});

test("the Windows borrow command binds the existing PowerShell to a kill-on-close job before user code", () => {
  const command = 'Write-Output "borrowed"; exit 17';
  const args = windowsBorrowCommand(command);
  assert.deepEqual(args.slice(0, -1), ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
  const script = args.at(-1)!;
  assert.match(script, /public static IntPtr Job;/);
  assert.match(script, /UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize/);
  assert.match(script, /UIntPtr Affinity/);
  assert.match(script, /KillOnJobClose = 0x2000/);
  assert.match(script, /AssignProcessToJobObject\(Job, GetCurrentProcess\(\)\)/);
  assert.match(script, /Add-Type -ErrorAction Stop[\s\S]*\| Out-Null\n  \[HikooBorrowJob\]::Bind\(\)/);
  assert.match(script, /catch \{[^}]*exit 1/);
  assert.doesNotMatch(script, /CloseHandle|Start-Process/);
  assert.ok(script.endsWith(`$global:LASTEXITCODE = $null\n${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`));
});

test("normal Unix process exit stops a background child with independent stdio", { skip: process.platform === "win32" }, async t => {
  const dir = await temporaryDirectory(t, "Borrow Parent Exits ");
  const marker = join(dir, "orphan wrote here");
  const child = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 850);`;
  const result = await runProcess(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" });
    child.on("spawn", () => { console.log(child.pid); child.unref(); });
    process.exitCode = 17;
  `], { cwd: dir, stopTreeOnExit: true });
  assert.equal(result.code, 17);
  assert.match(result.stdout, /^\d+\s*$/);
  assert.equal(result.terminationConfirmed, true);
  await wait(950);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("two active seats on the same lane compete for a device and completion frees it", async t => {
  const home = await realpath(await temporaryDirectory(t, "Lane Handset "));
  const leases = new RemoteDeviceLeaseTable();
  let enteredOne!: () => void, enteredTwo!: () => void;
  let finishOne!: () => void, finishTwo!: () => void;
  const ready = {
    one: new Promise<void>(resolve => { enteredOne = resolve; }),
    two: new Promise<void>(resolve => { enteredTwo = resolve; }),
  };
  const turn = {
    one: new Promise<void>(resolve => { finishOne = resolve; }),
    two: new Promise<void>(resolve => { finishTwo = resolve; }),
  };
  const host = new RemoteMemberHost({ home, leases,
    targets: async () => ({ targets: leases.describe([adb]), probedAt: new Date().toISOString(), sandbox: { supported: false } }),
    call: async (_plugin, method, params) => {
      if (method !== "harness.send") return [];
      const member = params.messageId as "one" | "two";
      (member === "one" ? enteredOne : enteredTwo)();
      await turn[member];
      return { messageId: member, accepted: true, complete: true };
    },
    reverse: async () => { throw Error("Unexpected reverse RPC"); },
    event() {}, revokeWorkspaceKeys: async () => {},
  });
  t.after(() => { finishOne(); finishTwo(); host.close(); });
  const workspaceId = "project";
  const lane = { id: "sqlite", branch: "lane/sqlite", mode: "lane-writer" } as const;
  async function seat(memberId: "one" | "two") {
    const prepared = await host.invoke(deviceId, "remote.workspace.prepareContext", { workspaceId, workspaceName: "Project",
      rules: "", repos: [], lane, leaseId: randomUUID(), member: { id: memberId, name: memberId, role: "dev", harness: "fixture" } });
    return {
      prepared: prepared as { workspaceId: string; leaseId: string },
      send: () => host.invoke(deviceId, "remote.member.call",
        { workspaceId, memberId, method: "harness.send", params: { messageId: memberId } }),
      acquire: () => host.invoke(deviceId, "remote.leases.manage", { workspaceId, memberId, action: "acquire", deviceIds: [adb.id] }),
    };
  }
  const one = await seat("one"), two = await seat("two");
  assert.equal(one.prepared.workspaceId, two.prepared.workspaceId);
  assert.notEqual(one.prepared.leaseId, two.prepared.leaseId);
  const runningOne = one.send(), runningTwo = two.send();
  await Promise.all([ready.one, ready.two]);
  await one.acquire();
  await assert.rejects(two.acquire(), (error: unknown) =>
    (error as { details?: { code?: string } }).details?.code === "DEVICE_BUSY");
  finishOne();
  await runningOne;
  await two.acquire();
  assert.equal(leases.describe([adb])[0].lease?.memberId, "two");
  finishTwo();
  await runningTwo;
  assert.equal(leases.describe([adb])[0].lease, undefined);
});
