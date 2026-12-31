import * as assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, readFile, readdir, realpath, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isRemoteCallerScopeId, isVortexError, REMOTE_MAX_FRAME_BYTES, SHARED_NEW_REMOTE_FEATURES, type RemoteAsyncJobSummary } from "@hikoo-core/ai-law-contracts";
import { validateWorkspaceAssetDirs, validateWorkspaceFile, workspaceTransferPath } from "@hikoo-core/ai-scroll-spec";
import { generateMobileSigningKey, MobileFrameCipher, mobileIdentityId, mobilePublicKey, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { assetChunkBytes, assetSubscribers, checkOutputManifest, relayAsset, RemoteAssetBridge, type AssetManifest, type AssetSource } from "../remote-asset-bridge.js";
import { RemoteDeviceLeaseTable } from "../remote-device-leases.js";
import { collectRemoteArtifact, linuxBorrowArgs, RemoteEnvHost } from "../remote-env-host.js";
import { RemoteMemberHost } from "../remote-member-host.js";
import { assertRemoteRuntimeAccess, RemoteNodeGateway } from "../remote-node-gateway.js";
import { RemoteAssetStore } from "../remote-assets.js";
import { RemoteNodePool } from "../remote-node-pool.js";
import type { RemoteThroneClient } from "../remote-throne-client.js";
import { RemoteWorkspaceSync } from "../remote-workspace-sync.js";
import { holdRemotePreparation, hostCallTimeoutMs, isTurnRpc } from "../turn-rpc.js";
import { WakeInhibitor } from "../wake-inhibitor.js";
import { setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

const hubDevice = "hk_dev_" + "a".repeat(32);
const sourceHost = "hk_host_" + "b".repeat(32), targetHost = "hk_host_" + "c".repeat(32);
const workspaceId = "project", memberId = "render";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const deviceBusy = (error: unknown) => isVortexError(error) && error.code === "BUSY" && error.details?.code === "DEVICE_BUSY";
const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
const runGit = promisify(execFile);
const nodeCommand = (script: string) => (process.platform === "win32" ? "& " : "") + JSON.stringify(process.execPath) +
  " -e '" + (process.platform === "win32" ? script.replaceAll("'", "''") : script.replaceAll("'", "'\\''")) + "'";
const makeEnv = (root: string) => new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, changed() {},
  wake: new WakeInhibitor(), leases: new RemoteDeviceLeaseTable(),
  capabilities: { targets: async () => ({ targets: [], probedAt: "", sandbox: { supported: false } }) } });

test("an interrupted preparation cannot be submitted or start a command", async t => {
  const root = await realpath(await temporaryDirectory(t, "stale prepare ")), host = makeEnv(root);
  const runId = randomUUID(), coords = { workspaceId, memberId, runId };
  await host.invoke(hubDevice, "peer", "prepare", { ...coords, async: true, callerScope: memberId, repoIds: [],
    command: nodeCommand('require("node:fs").writeFileSync("unexpected", "ran")') });
  await assert.rejects(host.invoke(hubDevice, "peer", "job.status", { jobId: runId }), { details: { code: "JOB_SUBMITTING" } });
  assert.deepEqual(await host.interrupt(runId), { interrupted: true });
  await assert.rejects(host.invoke(hubDevice, "second", "job.submit", { ...coords, jobId: runId }), { details: { code: "JOB_NOT_FOUND" } });
  assert.equal(host.count, 0);
  assert.deepEqual(host.listJobs(), []);
  assert.deepEqual(await readdir(join(root, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs", memberId)), []);
  t.diagnostic("prepared=JOB_SUBMITTING; interrupted submit=JOB_NOT_FOUND; active processes=0");
});

test("recovery gates all operations while the second workspace is read", async t => {
  const root = await realpath(await temporaryDirectory(t, "recovery gate ")), host = makeEnv(root);
  const hubHostId = hubDevice.replace("hk_dev_", "hk_host_");
  const retainUntil = new Date(Date.now() + 3600_000).toISOString();
  const records = await Promise.all(["first", "second"].map(async workspaceId => {
    const jobId = randomUUID();
    await writeJsonAtomic(join(root, "remote-workspaces", hubHostId, workspaceId, "jobs", jobId, "job.json"), {
      summary: { jobId, workspaceId, hubHostId, callerScope: memberId, memberId, execState: "succeeded",
        deliveryState: "pending_collect", startedAt: retainUntil, retainUntil }, outputPaths: [], assetDirs: [], logBytes: 0,
    });
    return { jobId, workspaceId };
  }));
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const readingGate = new Promise<void>(resolve => { release = resolve; });
  const read = fs.readFile;
  let reads = 0;
  const mock = t.mock.method(fs, "readFile", (async (...args: Parameters<typeof read>) => {
    if (String(args[0]).endsWith("job.json") && ++reads === 2) { entered(); await readingGate; }
    return read(...args);
  }) as typeof read);
  syncBuiltinESMExports();
  const recovering = host.recover();
  t.after(async () => { release(); mock.mock.restore(); syncBuiltinESMExports(); await recovering; });
  await reading;
  const input = { ...records[1], runId: randomUUID(), callerScope: memberId, memberId, command: "true", repoIds: [] };
  const cleanup = t.mock.fn(async () => true);
  const retry = { details: { code: "REMOTE_WORKSPACE_RECOVERING" } };
  await assert.rejects(host.jobOperation("status", records[0]), retry);
  await assert.rejects(host.invoke(hubDevice, "peer", "prepare", input), retry);
  await assert.rejects(host.cleanupWorkspace(hubDevice, input.workspaceId, false, cleanup), retry);
  release();
  await recovering;
  assert.equal((await host.jobOperation("status", records[1]) as RemoteAsyncJobSummary).deliveryState, "pending_collect");
  await assert.rejects(host.invoke(hubDevice, "peer", "prepare", input), { code: "BUSY" });
  await assert.rejects(host.cleanupWorkspace(hubDevice, input.workspaceId, false, cleanup), { code: "BUSY" });
  assert.equal(cleanup.mock.callCount(), 0);
  await host.close();
  t.diagnostic("job.json reads=2; status/prepare/cleanup=REMOTE_WORKSPACE_RECOVERING; ready=pending_collect/BUSY/BUSY");
});

test("a nested task and an unconfirmed seat stop retain their leases past TTL", async t => {
  const leases = new RemoteDeviceLeaseTable();
  const target = { id: "adb:test", name: "Fixture", kind: "android-device", state: "available", exclusive: true } as const;
  const owner = { hubHostId: sourceHost, workspaceId, memberId };
  const seat = { ...owner, holderKey: "seat", mode: "seat" } as const;
  const task = { ...owner, holderKey: "task", mode: "task" } as const;
  const other = { ...task, memberId: "other", holderKey: "other" };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const acquire = (holder: typeof other | typeof task | typeof seat) => leases.acquire([target], [target.id], holder);
  acquire(seat);
  acquire(task);
  now += 61_000;
  assert.throws(() => acquire(other), deviceBusy);
  assert.equal((await leases.forceRelease({ deviceId: target.id }, async () => true)).lease?.holderKey, task.holderKey);
  acquire(seat);
  assert.equal((await leases.forceRelease({ deviceId: target.id }, async () => false)).lease, undefined);
  now += 61_000;
  assert.throws(() => acquire(other), deviceBusy);
  await leases.forceRelease({ deviceId: target.id }, async () => true);
  assert.equal(acquire(other)[0].lease?.holderKey, "other");
  t.diagnostic("nested task=DEVICE_BUSY after 61s; unconfirmed seat=DEVICE_BUSY after 61s; confirmed stop=reallocated");
});

test("one async job ID survives a disconnect, locks retention, returns hashed outputs and unlocks on ack", async t => {
  const root = await realpath(await temporaryDirectory(t, "async-job "));
  const worker = join(root, "worker"), hub = join(root, "hub"), cache = join(hub, "parts");
  await Promise.all([mkdir(worker), mkdir(cache, { recursive: true })]);
  const repo = join(hub, "repo"), gitSync = new RemoteWorkspaceSync();
  await runGit("git", ["init", "-q", repo]);
  await writeFile(join(repo, "result.txt"), "initial");
  await runGit("git", ["-C", repo, "add", "result.txt"]);
  await runGit("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "baseline"]);
  const workspace = validateWorkspaceFile({ specVersion: "1", id: workspaceId, name: "Project", repos: [{ id: "repo", path: repo }] });
  const wake = new WakeInhibitor(), leases = new RemoteDeviceLeaseTable();
  const gpu = { id: "adb:test", name: "Fixture", kind: "android-device", state: "available", exclusive: true } as const;
  let completed!: (job: RemoteAsyncJobSummary) => void;
  const terminal = new Promise<RemoteAsyncJobSummary>(resolve => { completed = resolve; });
  const host = new RemoteEnvHost({ storageRoot: () => worker, enabled: () => true, wake, leases,
    capabilities: { targets: async () => ({ targets: [gpu], probedAt: "", sandbox: { supported: false } }) },
    changed: job => { if (job?.execState === "succeeded") completed(job); } });
  t.after(() => wake.close());
  const runId = randomUUID(), coordinates = { runId, workspaceId, memberId };
  const code = 'const fs=require("node:fs");const slab=Buffer.alloc(1048576,120);for(let i=0;i<65;i++)fs.writeSync(1,slab);' +
    'fs.mkdirSync("repo/render/out",{recursive:true});' +
    'fs.writeFileSync("repo/render/out/image.bin",Buffer.alloc(3000000,173));fs.writeFileSync("repo/result.txt","done");console.log("job-complete")';
  const prepare = { ...coordinates, callerScope: memberId, command: nodeCommand(code),
    repoIds: ["repo"], deviceIds: [gpu.id], async: true, collectChanges: true, outputPaths: ["repo/render"],
    assetDirs: [{ id: "render-bin", path: "repo/render" }] };
  const submit = { ...coordinates, jobId: runId };
  await host.invoke(hubDevice, "first", "prepare", prepare);
  await gitSync.sync(hub, workspace, memberId, randomUUID(), <T>(method: string, params: Record<string, unknown>) =>
    host.invoke(hubDevice, "first", method.replace("remote.workspace.", ""), { ...params, runId }) as Promise<T>,
  undefined, ["repo/render"]);
  await host.invoke(hubDevice, "first", "job.submit", submit);
  await host.disconnect("first");
  assert.ok(leases.describe([gpu])[0].lease);
  const job = await terminal;
  assert.equal(job.deliveryState, "pending_collect");
  assert.deepEqual(await host.invoke(hubDevice, "second", "job.submit", submit), job);
  assert.deepEqual(await host.invoke(hubDevice, "second", "job.status", { jobId: runId }), job);
  await assert.rejects(host.invoke(hubDevice, "second", "prepare", { ...prepare, runId: randomUUID() }),
    { code: "BUSY", details: { jobId: runId } });
  const cleanup = t.mock.fn(async () => true);
  await assert.rejects(host.cleanupWorkspace(hubDevice, workspaceId, false, cleanup), { code: "BUSY" });
  assert.equal(cleanup.mock.callCount(), 0);
  const logSize = (await stat(join(worker, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "jobs", runId, "output.log"))).size;
  assert.equal(logSize, 64 * 1024 * 1024);
  const firstLog = await host.jobOperation("logs", { jobId: runId, offset: 0, maxBytes: 100 }) as { offset: number };
  assert.ok(firstLog.offset >= 1024 * 1024);
  assert.match((await host.jobOperation("logs", { jobId: runId, offset: 65 * 1024 * 1024 - 16, maxBytes: 100 }) as { data: string }).data, /job-complete/);
  const source = { workspaceId, assetId: "outputs", sourceScope: { kind: "remote-job", hostId: targetHost, jobId: runId } };
  const workerRepo = join(worker, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs", memberId, "repo");
  const handoff = { ...source, assetId: "render-bin" };
  await runGit("git", ["-C", workerRepo, "add", "-f", "render/out/image.bin"]);
  await assert.rejects(host.jobAssets(hubDevice, "manifest", handoff), { details: { code: "ASSET_PATH_TRACKED_BY_GIT" } });
  await runGit("git", ["-C", workerRepo, "rm", "--cached", "-q", "render/out/image.bin"]);
  await writeFile(join(workerRepo, "result.txt"), "staged version");
  await runGit("git", ["-C", workerRepo, "add", "result.txt"]);
  await writeFile(join(workerRepo, "result.txt"), "done");
  for (const method of ["job.bundle.collect", "job.ack"])
    await assert.rejects(host.invoke(hubDevice, "second", method, { jobId: runId, repoId: "repo" }), { details: { code: "JOB_PENDING_INDEX" } });
  const indexHash = hash(Buffer.from((await runGit("git", ["-C", workerRepo, "show", ":result.txt"])).stdout));
  const treeHash = hash(await readFile(join(workerRepo, "result.txt")));
  assert.equal(indexHash, hash(Buffer.from("staged version")));
  assert.equal(treeHash, hash(Buffer.from("done")));
  assert.equal((await host.jobOperation("status", { jobId: runId }) as RemoteAsyncJobSummary).deliveryState, "pending_collect");
  await runGit("git", ["-C", workerRepo, "reset", "-q", "--", "result.txt"]);
  const manifest = await host.jobAssets(hubDevice, "manifest", source, true) as AssetManifest;
  const bridge = new RemoteAssetBridge();
  await relayAsset(manifest, (path, offset) => host.jobAssets(hubDevice, "readChunk",
    { ...source, path, offset, manifestVersion: manifest.manifestVersion }, true),
  <T>(method: string, params: Record<string, unknown>) =>
    bridge.receive({ root: hub, cache, scope: "hub", ephemeral: true }, method, params, ["repo/render"]) as Promise<T>);
  const sha256 = hash(await readFile(join(repo, "render", "out", "image.bin")));
  assert.equal(sha256, hash(Buffer.alloc(3_000_000, 173)));
  assert.equal(sha256, manifest.files[0].sha256);
  const returned = await gitSync.collect(hub, workspace, memberId, <T>(method: string, params: Record<string, unknown>) =>
    host.invoke(hubDevice, "second", method.replace("remote.workspace.", "job."), { ...params, jobId: runId }) as Promise<T>, undefined, "env");
  assert.equal(returned[0].changedFiles, 1);
  await host.invoke(hubDevice, "second", "job.bundle.collect", { jobId: runId, repoId: "repo" });
  const bundles = join(worker, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "jobs", runId, "bundles");
  assert.ok((await readdir(join(bundles, "repo"))).some(name => name.endsWith(".bundle")));
  const handoffManifest = await host.jobAssets(hubDevice, "manifest", handoff) as AssetManifest;
  assert.equal(handoffManifest.files[0].sha256, sha256);
  const ack = await host.invoke(hubDevice, "second", "job.ack", { jobId: runId });
  await assert.rejects(stat(bundles), { code: "ENOENT" });
  await assert.rejects(host.jobAssets(hubDevice, "manifest", handoff), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(await host.invoke(hubDevice, "second", "job.ack", { jobId: runId }), ack);
  const nextRunId = randomUUID();
  await host.invoke(hubDevice, "second", "prepare", { ...prepare, runId: nextRunId });
  await assert.rejects(host.jobAssets(hubDevice, "readChunk", { ...handoff, path: handoffManifest.files[0].path,
    offset: 0, manifestVersion: handoffManifest.manifestVersion }), { code: "FAILED_PRECONDITION" });
  await gitSync.sync(hub, workspace, memberId, randomUUID(), <T>(method: string, params: Record<string, unknown>) =>
    host.invoke(hubDevice, "second", method.replace("remote.workspace.", ""), { ...params, runId: nextRunId }) as Promise<T>,
  undefined, ["repo/render"]);
  assert.equal((await stat(join(worker, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs",
    memberId, "repo", "render", "out", "image.bin"))).size, 3_000_000);
  await host.disconnect("second");
  assert.equal(leases.describe([gpu])[0].lease, undefined);
  t.diagnostic(JSON.stringify({ jobId: runId, receipt: "same", retention: job.deliveryState, cleanupCalls: cleanup.mock.callCount(),
    sha256, indexHash, treeHash, stagedAsset: "ASSET_PATH_TRACKED_BY_GIT", independentIndex: "JOB_PENDING_INDEX",
    gitChangedFiles: returned[0].changedFiles, logSize, bundlesRemoved: true, unlocked: true }));
});

test("offline device revocation stops a real process tree and force release waits for confirmation", async t => {
  const root = await realpath(await temporaryDirectory(t, "revoked-job "));
  const devicePub = mobilePublicKey(generateMobileSigningKey());
  const deviceId = mobileIdentityId("dev", devicePub);
  const wake = new WakeInhibitor(), leases = new RemoteDeviceLeaseTable();
  const gpu = { id: "adb:test", name: "Fixture", kind: "android-device", state: "available", exclusive: true } as const;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const host = new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, wake, leases,
    capabilities: { targets: async () => ({ targets: [gpu], probedAt: "", sandbox: { supported: false } }) },
    changed() {}, phase: (_device, info) => { if (info.phase === "executing") started(); } });
  t.after(() => wake.close());
  const runId = randomUUID(), coords = { runId, workspaceId, memberId };
  const folder = join(root, "remote-workspaces", deviceId.replace("hk_dev_", "hk_host_"), workspaceId);
  const envRoot = join(folder, "envs", memberId);
  const descendant = 'setTimeout(() => require("node:fs").writeFileSync("orphan", "alive"), 1200)';
  const script = 'require("node:child_process").spawn(process.execPath,["-e",' + JSON.stringify(descendant) +
    '],{stdio:"inherit"});require("node:fs").writeFileSync("started","yes");setTimeout(()=>{},10000)';
  await host.invoke(deviceId, "offline", "prepare", { ...coords, async: true, callerScope: memberId, repoIds: [],
    deviceIds: [gpu.id], command: nodeCommand(script) });
  await host.invoke(deviceId, "offline", "job.submit", { ...coords, jobId: runId });
  await ready;
  const deadline = Date.now() + 1500;
  while (!(await stat(join(envRoot, "started")).catch(() => undefined)) && Date.now() < deadline) await delay(10);
  assert.equal(await readFile(join(envRoot, "started"), "utf8"), "yes");
  await host.disconnect("offline");
  assert.equal((await host.jobOperation("status", { jobId: runId }) as RemoteAsyncJobSummary).execState, "running");
  let stopped!: (value: boolean) => void;
  const gate = new Promise<boolean>(resolve => { stopped = resolve; });
  const releasing = leases.forceRelease({ deviceId: gpu.id }, () => gate);
  assert.ok(leases.describe([gpu])[0].lease);
  stopped(false);
  assert.equal((await releasing).lease, undefined);
  assert.ok(leases.describe([gpu])[0].lease);
  const jumped = Date.now() + 61_000;
  const clock = t.mock.method(Date, "now", () => jumped);
  assert.throws(() => leases.acquire([gpu], [gpu.id], { mode: "task", holderKey: "other-task",
    hubHostId: sourceHost, workspaceId, memberId }), deviceBusy);
  clock.mock.restore();

  const pairedAt = new Date().toISOString();
  await writeJsonAtomic(join(root, "remote-gateway.json"), { config: { enabled: false, hostAlias: "Node", listenHost: "127.0.0.1", privateNet: [],
    allowSecretReveal: false }, devices: [{ deviceId, deviceSigningPublicKey: devicePub, deviceName: "Hub", pairedAt, lastSeenAt: pairedAt }], push: {} });
  const gateway = await RemoteNodeGateway.open({ privateRoot: root, hikooHome: root,
    assets: new RemoteAssetStore({ plugin: () => undefined, avatarsDir: root }),
    signingKey: async () => generateMobileSigningKey(), invoke: async () => null, revokeRemoteDevice: device => host.revokeDevice(device) });
  t.after(() => gateway.stop());
  assert.equal(gateway.listDevices()[0].activeTier, undefined);
  assert.equal(await gateway.revokeDevice({ deviceId }), true);
  assert.equal(leases.describe([gpu])[0].lease, undefined);
  await assert.rejects(host.jobOperation("status", { jobId: runId }), { code: "NOT_FOUND" });
  await mkdir(envRoot, { recursive: true });
  await delay(1300);
  await assert.rejects(readFile(join(envRoot, "orphan")), { code: "ENOENT" });
  t.diagnostic("disconnect=running; forceRelease(false)=lease retained; offline revoke=job removed, lease released, descendant marker absent");
});

test("a crashed Unix daemon closes the survival pipe and preserves the wrapped log cursor", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporaryDirectory(t, "crashed-node "));
  const runId = randomUUID();
  const code = 'const slab=Buffer.alloc(1048576,120);for(let i=0;i<65;i++)require("node:fs").writeSync(1,slab);' +
    'process.stdout.write("0123456789ABCDEFGHIJ\\n");require("node:child_process").spawn(process.execPath,["-e",' +
    JSON.stringify('setTimeout(()=>require("node:fs").writeFileSync("orphan","alive"),1800)') +
    '],{stdio:"inherit"});require("node:fs").writeFileSync("started","1");setTimeout(()=>{},20000)';
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    'import { RemoteEnvHost } from ' + JSON.stringify(new URL("../remote-env-host.js", import.meta.url).href),
    'import { RemoteDeviceLeaseTable } from ' + JSON.stringify(new URL("../remote-device-leases.js", import.meta.url).href),
    'import { WakeInhibitor } from ' + JSON.stringify(new URL("../wake-inhibitor.js", import.meta.url).href),
    'const [root, runId, command, deviceId] = process.argv.slice(1);',
    'const host = new RemoteEnvHost({storageRoot:()=>root,enabled:()=>true,changed(){},wake:new WakeInhibitor(),leases:new RemoteDeviceLeaseTable(),capabilities:{}});',
    'const coords={runId,workspaceId:"project",memberId:"render"};',
    'await host.invoke(deviceId,"peer","prepare",{...coords,async:true,repoIds:[],callerScope:"render",command,outputPaths:["orphan"]});',
    'await host.invoke(deviceId,"peer","job.submit",{...coords,jobId:runId});',
    'process.on("message",async offset=>process.send(await host.jobOperation("logs",{jobId:runId,offset,maxBytes:10})));',
  ].join("\n"), root, runId, nodeCommand(code), hubDevice], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const env = join(root, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs", memberId);
  const deadline = Date.now() + 5000;
  while (!(await stat(join(env, "started")).catch(() => undefined)) && Date.now() < deadline) await delay(10);
  assert.equal(await readFile(join(env, "started"), "utf8"), "1");
  const offset = 65 * 1024 * 1024;
  type Log = { data: string; offset: number; nextOffset: number; eof: boolean };
  const logs = async (from: number) => {
    const reply = once(child, "message");
    child.send(from);
    return (await reply)[0] as Log;
  };
  let first = await logs(offset);
  while (first.data !== "0123456789" && Date.now() < deadline) { await delay(10); first = await logs(offset); }
  assert.equal(first.data, "0123456789");
  assert.equal(first.nextOffset, offset + 10);
  const tail = await logs(first.nextOffset);
  assert.equal(tail.data, "ABCDEFGHIJ");
  assert.ok(child.kill("SIGKILL"));
  await exited;
  const host = new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, changed() {}, wake: new WakeInhibitor(), leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => ({ targets: [], probedAt: "", sandbox: { supported: false } }) } });
  await host.recover(new Set([hubDevice]));
  const interrupted = await host.jobOperation("status", { jobId: runId }) as RemoteAsyncJobSummary;
  assert.deepEqual([interrupted.execState, interrupted.deliveryState], ["interrupted_by_reboot", "discarded"]);
  assert.deepEqual(await host.jobOperation("logs", { jobId: runId, offset: first.nextOffset, maxBytes: 10 }), tail);
  await delay(1900);
  await assert.rejects(stat(join(env, "orphan")), { code: "ENOENT" });
  t.diagnostic(JSON.stringify({ signal: "SIGKILL", orphan: "ENOENT", state: interrupted.execState,
    delivery: interrupted.deliveryState, continuedOffset: first.nextOffset, before: tail.data, after: tail.data }));
});

test("30s preparation heartbeats keep a silent prepare alive and writeChunk renews the idle lease", async t => {
  const root = await realpath(await temporaryDirectory(t, "preparation "));
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const host = new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, changed() {}, wake: new WakeInhibitor(), leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => ({ targets: [], probedAt: "", sandbox: { supported: false } }) } });
  const runId = randomUUID(), coords = { runId, workspaceId, memberId };
  const invoke = (method: string, input: Record<string, unknown> = {}) => host.invoke(hubDevice, "peer", method, { ...input, ...coords });
  const asset = { id: "film", path: "film" };
  await invoke("prepare", { callerScope: memberId, command: "true", repoIds: [], assetDirs: [asset] });
  const ping = t.mock.fn(() => invoke("heartbeat"));
  const stop = holdRemotePreparation(ping);
  for (let count = 0; count < 5; count++) {
    t.mock.timers.tick(30_000);
    await ping.mock.calls.at(-1)?.result;
    await Promise.resolve();
  }
  stop();
  assert.equal(ping.mock.callCount(), 5);
  assert.equal(host.count, 1);
  const from = join(root, "from");
  await mkdir(join(from, asset.path), { recursive: true });
  const path = "film/clip.bin";
  await writeFile(join(from, path), "clip");
  const source = { workspaceId, assetId: asset.id, sourceScope: { kind: "hub-local" } } as const;
  const bridge = new RemoteAssetBridge();
  const manifest = await bridge.manifest(from, source, [asset.path]);
  const binding = { ...source, manifestVersion: manifest.manifestVersion };
  await invoke("asset.begin", manifest);
  t.mock.timers.tick(110_000);
  await invoke("asset.writeChunk", { ...binding, path, offset: 0, chunk: await bridge.read(from, { ...binding, path, offset: 0 }) });
  t.mock.timers.tick(20_000);
  assert.equal(host.count, 1);
  await invoke("asset.finish", binding);
  await invoke("finish");
  assert.ok(hostCallTimeoutMs("remote.env.applyBaseline", {}) > 60 * 60_000);
  assert.ok(hostCallTimeoutMs("remote.env.bundle.finish", {}) > 60 * 60_000);
  const methods = ["remote.env.job.submit", "remote.env.job.collect", "remote.workspace.sync", "remote.workspace.collect",
    "remote.workspace.snapshot", "remote.asset.sync", "remote.env.bundle.collect", "remote.env.job.bundle.collect", "remote.asset.output.manifest"];
  const timeouts = Object.fromEntries(methods.map(method => [method, hostCallTimeoutMs(method, {})]));
  assert.ok(Object.values(timeouts).every(timeout => timeout === 3_615_000));
  const reverse = { action: "mcp", method: "hostMcp.call", params: { tool: "run_remote_command" } };
  assert.ok(isTurnRpc("remote.hostMcp.invoke", reverse));
  assert.equal(hostCallTimeoutMs("remote.hostMcp.invoke", reverse), 4_515_000);
  assert.equal(hostCallTimeoutMs("remote.env.run", { command: "true" }), 4_515_000);
  t.diagnostic("150s silent preparation kept alive by five 30s heartbeats; writeChunk crossed the original 120s deadline; RPC limit=3615000ms");
  t.diagnostic(JSON.stringify({ timeouts, reverseRemoteMcp: 4_515_000, ordinaryEnvRun: 4_515_000 }));
});

test("clearing the last asset subscriber selects no target while legacy entries still match", () => {
  const asset = { id: "film", path: "assets/film" };
  const cleared = validateWorkspaceAssetDirs([{ ...asset, nodeIds: [] }]);
  assert.deepEqual(assetSubscribers(cleared, targetHost), []);
  assert.deepEqual(assetSubscribers([asset], targetHost), [asset]);
});

test("stopped source seat bridges encrypted chunks across a diskless Hub and resumes at target .part", async t => {
  const root = await realpath(await temporaryDirectory(t, "asset-bridge "));
  const source = join(root, "source"), target = join(root, "target"), hub = join(root, "hub"), hubTemp = join(root, "hub-tmp");
  await Promise.all([source, target, hub, hubTemp].map(path => mkdir(path)));
  setTestEnv(t, "TMPDIR", hubTemp);
  const verifyHub = async () => assert.deepEqual(await Promise.all([readdir(hub), readdir(hubTemp)]), [[], []]);
  const host = (home: string) => new RemoteMemberHost({ home, call: async () => [], reverse: async () => { throw Error("unexpected reverse RPC"); },
    event() {}, revokeWorkspaceKeys: async () => {} });
  const spec = { id: "film", path: "assets/film", nodeIds: [targetHost] };
  const context = { workspaceId, workspaceName: "Project", member: { id: memberId, name: "Render", role: "Worker", identity: "worker" },
    leaseId: randomUUID(), repos: [], rules: "", assetDirs: [spec] };
  await host(source).invoke(hubDevice, "remote.workspace.prepareContext", context);
  const receiver = host(target);
  await receiver.invoke(hubDevice, "remote.workspace.prepareContext", context);
  const relative = "assets/film/payload.bin";
  const seat = join(source, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "seats", memberId);
  await mkdir(join(seat, spec.path), { recursive: true });
  const bytes = randomBytes(9 * assetChunkBytes + 17);
  await writeFile(join(seat, relative), bytes);
  const stopped = host(source);
  const binding: AssetSource = { workspaceId, assetId: spec.id, sourceScope: { kind: "remote-seat", memberId, hostId: sourceHost } };
  let manifest = await stopped.assetOperation(hubDevice, "manifest", binding, sourceHost) as AssetManifest;
  const cipher = (id: string) => {
    const material = randomBytes(64);
    return [new MobileFrameCipher(id, hubDevice, Buffer.from(material), "host"), new MobileFrameCipher(id, hubDevice, Buffer.from(material), "device")] as const;
  };
  const [sourceSend, hubRead] = cipher(sourceHost), [targetRead, hubSend] = cipher(targetHost);
  let peak = 0, inFlight = 0, maxFrame = 0, fail = true;
  const offsets: number[] = [];
  const read = async (path: string, offset: number) => {
    offsets.push(offset);
    peak = Math.max(peak, ++inFlight);
    await verifyHub();
    const chunk = await stopped.assetOperation(hubDevice, "readChunk", { ...binding, path, offset, manifestVersion: manifest.manifestVersion }, sourceHost);
    const frame = sourceSend.seal(JSON.stringify(chunk));
    maxFrame = Math.max(maxFrame, Buffer.byteLength(JSON.stringify(frame)));
    return JSON.parse(hubRead.open(frame));
  };
  const receive = async <T>(method: string, raw: Record<string, unknown>) => {
    if (method === "writeChunk" && fail && raw.offset === assetChunkBytes) throw Error("lost link");
    const frame = hubSend.seal(JSON.stringify(raw));
    maxFrame = Math.max(maxFrame, Buffer.byteLength(JSON.stringify(frame)));
    const result = await receiver.assetOperation(hubDevice, method, { ...JSON.parse(targetRead.open(frame)), memberId }, targetHost);
    if (method === "writeChunk") inFlight--;
    await verifyHub();
    return result as T;
  };
  await assert.rejects(relayAsset(manifest, read, receive), /lost link/);
  const targetBase = join(target, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId);
  const blob = join(targetBase, "cache", "blobs", manifest.files[0].sha256.slice(0, 2), manifest.files[0].sha256);
  assert.equal((await stat(blob + ".part")).size, assetChunkBytes);
  offsets.length = 0;
  inFlight = 0;
  fail = false;
  await relayAsset(manifest, read, receive);
  assert.equal(offsets[0], assetChunkBytes);
  assert.equal(peak, 4);
  assert.ok(maxFrame < REMOTE_MAX_FRAME_BYTES);
  await verifyHub();
  assert.equal(hash(await readFile(join(targetBase, "seats", memberId, relative))), hash(bytes));
  await assert.rejects(stat(blob + ".part"), { code: "ENOENT" });
  await writeFile(join(seat, relative), Buffer.alloc(bytes.length));
  await assert.rejects(read(relative, 0), { code: "FAILED_PRECONDITION", details: { code: "ASSET_SOURCE_CHANGED" } });
  const resumedAt = offsets[0];
  await writeFile(join(seat, relative), bytes);
  const bridgeSizes = [];
  for (const size of [9 * assetChunkBytes + 17, 137 * assetChunkBytes + 19]) {
    const file = join(seat, spec.path, "scale.bin");
    await writeFile(file, "");
    await truncate(file, size);
    manifest = await stopped.assetOperation(hubDevice, "manifest", binding, sourceHost) as AssetManifest;
    inFlight = peak = 0;
    offsets.length = 0;
    globalThis.gc?.();
    const baseline = process.memoryUsage();
    let arrayBuffers = 0, rss = 0, measuredChunks = 0;
    await relayAsset(manifest, read, async <T>(method: string, raw: Record<string, unknown>) => {
      if (method === "writeChunk") {
        if (measuredChunks++ % 4 === 0) globalThis.gc?.();
        const memory = process.memoryUsage();
        arrayBuffers = Math.max(arrayBuffers, memory.arrayBuffers - baseline.arrayBuffers);
        rss = Math.max(rss, memory.rss - baseline.rss);
      }
      return receive<T>(method, raw);
    });
    assert.equal((await stat(join(targetBase, "seats", memberId, spec.path, "scale.bin"))).size, size);
    assert.equal(peak, 4);
    assert.ok(offsets.length >= Math.ceil(size / assetChunkBytes));
    bridgeSizes.push({ size, peakChunks: peak, measuredChunks, arrayBuffers, rss });
  }
  assert.ok(maxFrame < REMOTE_MAX_FRAME_BYTES);
  if (globalThis.gc) assert.ok(bridgeSizes[1].arrayBuffers < 32 * assetChunkBytes);
  const driftPath = spec.path + "/drift.bin";
  await writeFile(join(seat, driftPath), "");
  await truncate(join(seat, driftPath), 7 * assetChunkBytes);
  manifest = await stopped.assetOperation(hubDevice, "manifest", binding, sourceHost) as AssetManifest;
  let firstWrite = false;
  const readDrift = async (path: string, offset: number) => {
    if (path === driftPath && offset >= 4 * assetChunkBytes) assert.equal(firstWrite, true);
    return read(path, offset);
  };
  await assert.rejects(relayAsset(manifest, readDrift, async <T>(method: string, raw: Record<string, unknown>) => {
    const result = await receive<T>(method, raw);
    if (method === "writeChunk" && raw.path === driftPath && raw.offset === 0) {
      firstWrite = true;
      const file = await open(join(seat, driftPath), "r+");
      try { await file.write(Buffer.of(42), 0, 1, 5 * assetChunkBytes); }
      finally { await file.close(); }
    }
    return result;
  }), { details: { code: "ASSET_SOURCE_CHANGED" } });
  assert.equal(firstWrite, true);
  await assert.rejects(stat(join(targetBase, "seats", memberId, driftPath)), { code: "ENOENT" });
  await verifyHub();
  t.diagnostic(JSON.stringify({ hubWorkspaceBytes: 0, hubTempBytes: 0, peakChunks: peak, maxFrameBytes: maxFrame,
    resumedAt, partRemoved: true, sourceDrift: "ASSET_SOURCE_CHANGED", unreadBlockChangedAfterFirstWrite: firstWrite,
    driftTarget: "ENOENT", bridgeSizes, forcedGc: typeof globalThis.gc === "function" }));
});

test("asset exclusions reject tracked paths, symlinks, credentials and Windows reserved spellings", async t => {
  const root = await realpath(await temporaryDirectory(t, "transfer-paths "));
  const repo = join(root, "film");
  await mkdir(join(repo, "assets"), { recursive: true });
  await runGit("git", ["init", "-q", repo]);
  await writeFile(join(repo, "assets", "keep.bin"), "git data");
  await runGit("git", ["-C", repo, "add", "assets/keep.bin"]);
  const workspace = validateWorkspaceFile({ specVersion: "1", id: workspaceId, name: "Paths", repos: [{ id: "film", path: repo }],
    assetDirs: [{ id: "data", path: "film/assets" }] });
  await assert.rejects(new RemoteWorkspaceSync().snapshot(root, workspace),
    { code: "FAILED_PRECONDITION", details: { code: "ASSET_PATH_TRACKED_BY_GIT" } });
  for (const path of ["a/../b", "C:/Temp/reel", "C:temp", "assets\\\\take", "assets/COM1.txt", "assets/.env", "assets/id_rsa", "assets/.git/config"])
    assert.throws(() => workspaceTransferPath(path), { code: "INVALID_ARGUMENT" });
  await symlink(join(repo, "assets"), join(root, "link"), "junction");
  const bridge = new RemoteAssetBridge();
  await assert.rejects(bridge.manifest(root, { workspaceId, assetId: "data", sourceScope: { kind: "hub-local" } }, ["link"]),
    { code: "FORBIDDEN" });
  assert.throws(() => assertRemoteRuntimeAccess(true, "throne.callCapability", {
    method: "remote.config.update", params: { authorizedAssetMounts: { foo: null } },
  }), { code: "FORBIDDEN" });
  t.diagnostic("tracked=ASSET_PATH_TRACKED_BY_GIT; symlink=FORBIDDEN; traversal, Windows reserved paths and credentials=INVALID_ARGUMENT");
});

test("authorized asset mounts reject protected roots and writes through a read-only mount", async t => {
  const root = await realpath(await temporaryDirectory(t, "mount rules "));
  const [privateRoot, source, dest] = ["private", "source", "dest"].map(name => join(root, name));
  await Promise.all([privateRoot, source, dest].map(path => mkdir(path)));
  const gateway = await RemoteNodeGateway.open({ privateRoot, hikooHome: privateRoot,
    assets: new RemoteAssetStore({ plugin: () => undefined, avatarsDir: privateRoot }),
    signingKey: async () => generateMobileSigningKey(), invoke: async () => null });
  t.after(() => gateway.stop());
  const configure = (hostPath: string) => gateway.configUpdate({ authorizedAssetMounts: { plate: { hostPath, mode: "ro" } } });
  for (const path of [".ssh", ".hikoo", ".aws", ".gnupg"].map(name => join(homedir(), name)).concat(parse(homedir()).root))
    await assert.rejects(configure(path), { code: "FORBIDDEN" });
  await configure(dest);
  await mkdir(join(source, "plate"));
  await writeFile(join(source, "plate", "frame.bin"), "new");
  await writeFile(join(dest, "frame.bin"), "keep");
  const bridge = new RemoteAssetBridge(), mount = await gateway.authorizedAssetMount("plate");
  assert.ok(mount);
  const manifest = await bridge.manifest(source, { workspaceId, assetId: "plate", sourceScope: { kind: "hub-local" } }, ["plate"]);
  const receiver = { root, cache: privateRoot, scope: "mount", mount: { prefix: "plate", root: mount.hostPath, readOnly: mount.mode === "ro" } };
  await bridge.receive(receiver, "begin", manifest, ["plate"]);
  await assert.rejects(bridge.receive(receiver, "writeChunk", { ...manifest, path: "plate/frame.bin", offset: 0 }, ["plate"]), { code: "FORBIDDEN" });
  assert.equal(await readFile(join(dest, "frame.bin"), "utf8"), "keep");
  t.diagnostic(".ssh/.hikoo/.aws/.gnupg/volume-root=FORBIDDEN; ro write=FORBIDDEN; original bytes=keep");
});

test("Linux borrowed root under .hikoo is bound after all credential masks", async t => {
  const home = await realpath(await temporaryDirectory(t, "bwrap order "));
  const root = join(home, ".hikoo", "remote-workspaces", "borrow"), mount = join(home, "library");
  await Promise.all([root, mount, ...[".ssh", ".aws", ".gnupg"].map(name => join(home, name))].map(path => mkdir(path, { recursive: true })));
  const args = await linuxBorrowArgs(root, root, home, [{ prefix: "assets", root: mount, readOnly: true }], ["/dev/dri/renderD128"], ["sh"]);
  assert.deepEqual(args, ["--ro-bind", "/", "/", "--tmpfs", join(home, ".hikoo"), "--tmpfs", join(home, ".ssh"),
    "--tmpfs", join(home, ".aws"), "--tmpfs", join(home, ".gnupg"), "--bind", root, root, "--dev", "/dev",
    "--ro-bind", mount, join(root, "assets"), "--dir", "/dev/dri", "--dev-bind", "/dev/dri/renderD128", "/dev/dri/renderD128",
    "--chdir", root, "--", "sh"]);
  t.diagnostic("bwrap argv: four tmpfs masks → workspace bind → read-only assets → one GPU device → chdir");
});

test("ordinary seat checkout and collection use the latest asset exclusions", async t => {
  const root = await realpath(await temporaryDirectory(t, "seat exclusions "));
  const hub = join(root, "hub"), source = join(hub, "repo"), home = join(root, "worker");
  await mkdir(source, { recursive: true });
  await mkdir(home);
  await runGit("git", ["init", "-q", source]);
  await writeFile(join(source, "baseline.txt"), "base");
  await runGit("git", ["-C", source, "add", "baseline.txt"]);
  await runGit("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "baseline"]);
  const workspace = validateWorkspaceFile({ specVersion: "1", id: workspaceId, name: "Seat", repos: [{ id: "repo", path: source }] });
  const host = new RemoteMemberHost({ home, call: async () => [], reverse: async () => { throw new Error("Unexpected reverse call"); },
    event() {}, revokeWorkspaceKeys: async () => {} });
  t.after(() => host.close());
  await host.invoke(hubDevice, "remote.workspace.prepareContext", { workspaceId, workspaceName: "Seat", repos: [{ id: "repo", relativePath: "repo" }],
    leaseId: randomUUID(), rules: "", member: { id: memberId, name: "Render", role: "Worker", identity: "worker" } });
  const sync = new RemoteWorkspaceSync();
  const call = <T>(method: string, params: Record<string, unknown>) => host.invoke(hubDevice, method, params) as Promise<T>;
  const manifest = await sync.sync(hub, workspace, memberId, randomUUID(), call);
  const repo = join(home, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "seats", memberId, "repo");
  await mkdir(join(repo, "archive"));
  await writeFile(join(repo, "archive", "frame.bin"), "stored");
  await runGit("git", ["-C", repo, "add", "archive/frame.bin"]);
  const assetDirs = [{ id: "archive", path: "repo/archive" }];
  const failure = { details: { code: "ASSET_PATH_TRACKED_BY_GIT" } };
  await assert.rejects(call("remote.workspace.bundle.collect", { workspaceId, memberId, repoId: "repo", assetDirs }), failure);
  await assert.rejects(call("remote.workspace.applyBaseline", { ...manifest, dispatchId: randomUUID(), assetDirs }), failure);
  assert.equal((await runGit("git", ["-C", repo, "show", ":archive/frame.bin"])).stdout, "stored");
  t.diagnostic("stored config has no assets; live exclusion blocks collect and applyBaseline; index=stored");
});

test("Hub validates final output limits and rejects a swapped source before hashing", async t => {
  const root = await realpath(await temporaryDirectory(t, "output limits "));
  const source = { workspaceId, assetId: "outputs", sourceScope: { kind: "remote-job", hostId: targetHost, jobId: randomUUID() } } as const;
  const files = Array.from({ length: 5 }, (_, index) => ({ path: `x${index}`, size: 2 * 1024 ** 3, version: "test", sha256: "a".repeat(64) }));
  const manifest = (entries: typeof files) => ({ ...source, files: entries,
    manifestVersion: hash(Buffer.from(JSON.stringify([JSON.stringify([workspaceId, source.assetId, source.sourceScope]), entries]))) });
  assert.deepEqual(checkOutputManifest(manifest(files)).files, files);
  assert.throws(() => checkOutputManifest(manifest([{ ...files[0], size: files[0].size + 1 }])), { code: "INVALID_ARGUMENT" });
  assert.throws(() => checkOutputManifest(manifest([...files, { ...files[0], path: "x5", size: 1 }])), { code: "INVALID_ARGUMENT" });
  const path = join(root, "out.bin"), replacement = join(root, "too-large.bin");
  await writeFile(path, "small");
  await writeFile(replacement, "");
  await truncate(replacement, files[0].size + 1);
  const bridge = new RemoteAssetBridge();
  await assert.rejects(bridge.manifest(root, source, ["too-large.bin"], { output: true }), { code: "INVALID_ARGUMENT" });
  const openFile = open;
  const mock = t.mock.method(fs, "open", (async (...args: Parameters<typeof open>) => {
    if (args[0] === path) await fs.rename(replacement, path);
    return openFile(...args);
  }) as typeof open);
  syncBuiltinESMExports();
  try { await assert.rejects(bridge.manifest(root, source, ["out.bin"], { output: true }), { details: { code: "ASSET_SOURCE_CHANGED" } }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  t.diagnostic("2GiB and 10GiB metadata=accepted; each limit+1=INVALID_ARGUMENT; swap before open=ASSET_SOURCE_CHANGED");
});

test("output receipts follow the last installed bytes at each path across job IDs", async t => {
  const root = await realpath(await temporaryDirectory(t, "output receipts "));
  const hub = join(root, "hub"), from = join(root, "from");
  await Promise.all([mkdir(hub), mkdir(from)]);
  const bridge = new RemoteAssetBridge(), path = "shot.bin";
  const transfer = async (label: string, bytes: string) => {
    const local = join(from, label);
    await mkdir(local, { recursive: true });
    await writeFile(join(local, path), bytes);
    const source = { workspaceId, assetId: "outputs", sourceScope: { kind: "remote-job", hostId: targetHost, jobId: randomUUID() } } as const;
    const manifest = await bridge.manifest(local, source, [path], { output: true });
    const scope = join(root, label);
    await mkdir(scope);
    const deliver = () => relayAsset(manifest, (path, offset) => bridge.read(local, { ...manifest, path, offset }),
      <T>(method: string, params: Record<string, unknown>) => bridge.receive({ root: hub, cache: scope, scope, ephemeral: true }, method, params, [path]) as Promise<T>);
    return { deliver, hash: manifest.files[0].sha256 };
  };
  for (const [label, bytes] of [["a1", "a"], ["b1", "b"], ["a2", "a"]]) {
    await (await transfer(label, bytes)).deliver();
    assert.equal(await readFile(join(hub, path), "utf8"), bytes);
  }
  const [c, d] = await Promise.all([transfer("c", "c"), transfer("d", "d")]);
  await Promise.all([c.deliver(), d.deliver()]);
  const current = await readFile(join(hub, path));
  assert.ok([c.hash, d.hash].includes(hash(current)));
  const receipt = JSON.parse(await readFile(join(hub, ".hikoo", "asset-index", "job-output-hashes.json"), "utf8"));
  assert.equal(receipt[path], hash(current));
  await writeFile(join(hub, path), "locally edited");
  await assert.rejects((await transfer("a3", "a")).deliver(), { details: { code: "ASSET_DESTINATION_CONFLICT" } });
  assert.equal(await readFile(join(hub, path), "utf8"), "locally edited");
  t.diagnostic(JSON.stringify({ sequence: "a→b→a", concurrentHash: receipt[path], localEdit: "ASSET_DESTINATION_CONFLICT" }));
});

test("72h expiry protects unsubscribed assets and releases the original output lock", async t => {
  const root = await realpath(await temporaryDirectory(t, "retention assets ")), host = makeEnv(root);
  const hubHostId = hubDevice.replace("hk_dev_", "hk_host_"), jobId = randomUUID();
  const folder = join(root, "remote-workspaces", hubHostId, workspaceId), env = join(folder, "envs", memberId);
  const created = Date.now(), retention = 72 * 3600_000;
  const retainUntil = new Date(created + retention).toISOString();
  await writeJsonAtomic(join(folder, "jobs", jobId, "job.json"), { summary: { jobId, workspaceId, hubHostId, callerScope: memberId,
    memberId, execState: "succeeded", deliveryState: "pending_collect", startedAt: new Date(created).toISOString(), retainUntil },
    outputPaths: ["artifacts", "cache/clip.bin", "discard.bin"], excludedPaths: ["artifacts/Cafe\u0301", "cache"], assetDirs: [], logBytes: 0 });
  const protectedAssets = ["artifacts/Café/input.bin", "cache/clip.bin"];
  for (const name of [...protectedAssets, "discard.bin"]) {
    await mkdir(dirname(join(env, name)), { recursive: true });
    await writeFile(join(env, name), name);
  }
  await host.recover(new Set([hubDevice]));
  t.after(() => host.close());
  const prepare = () => host.invoke(hubDevice, "peer", "prepare", { workspaceId, memberId, runId: randomUUID(), callerScope: memberId,
    repoIds: [], command: nodeCommand(""), async: true });
  await assert.rejects(prepare(), { code: "BUSY" });
  t.mock.method(Date, "now", () => created + retention + 1);
  await assert.rejects(host.jobOperation("status", { jobId }), { details: { code: "JOB_OUTPUT_EXPIRED" } });
  for (const path of protectedAssets) assert.equal(hash(await readFile(join(env, path))), hash(Buffer.from(path)));
  await assert.rejects(stat(join(env, "discard.bin")), { code: "ENOENT" });
  await prepare();
  t.diagnostic("72h+1ms: JOB_OUTPUT_EXPIRED, lock reacquired, ancestor/child assets unchanged, discard.bin=ENOENT");
});

test("a legacy feature profile admits sync/screenshots and rejects all three new features", async t => {
  const privateRoot = await temporaryDirectory(t, "legacy-remote ");
  const cap = { os: "test", arch: "test", platformTag: "test", osRelease: "", identities: [], harnesses: [], toolTags: [] };
  const pool = await RemoteNodePool.open({ privateRoot, localHostId: async () => sourceHost, local: async () => cap, changed() {}, event() {},
    hostMcp: async () => ({}), warn() {} });
  t.after(() => pool.close());
  const requests: string[] = [];
  const client = { target: { status: "connected", remoteFeatures: ["lanes-v1", "env-borrow-v1", "target-probes-v1", "device-lease-v1"] }, close() {},
    request: async (method: string) => {
      requests.push(method);
      return method === "remote.env.artifact" ? { dataBase64: "b2s=", mimeType: "image/png", name: "shot.png" } : { exitCode: 0 };
    } } as unknown as RemoteThroneClient;
  pool["clients"].set(targetHost, client);
  pool.requireFeature(targetHost, "env-borrow-v1");
  assert.deepEqual(await pool.request(targetHost, "remote.env.run", {}), { exitCode: 0 });
  assert.deepEqual(await collectRemoteArtifact(offset => pool.request(targetHost, "remote.env.artifact", { offset })),
    { dataBase64: "b2s=", mimeType: "image/png", name: "shot.png" });
  for (const feature of SHARED_NEW_REMOTE_FEATURES) assert.throws(() => pool.requireFeature(targetHost, feature),
    { code: "FAILED_PRECONDITION", details: { code: "REMOTE_FEATURE_UNSUPPORTED", feature, localVersion: undefined, remoteVersion: undefined } });
  assert.deepEqual(requests, ["remote.env.run", "remote.env.artifact"]);
  t.diagnostic("legacy sync exitCode=0; screenshot=b2s=; async-job-v1, asset-sync-v1, generic-artifact-v1=REMOTE_FEATURE_UNSUPPORTED");
});

test("node profile refresh persists available and offline GPU targets", async t => {
  const privateRoot = await temporaryDirectory(t, "GPU profile ");
  const hostSigningPublicKey = mobilePublicKey(generateMobileSigningKey());
  const hostId = mobileIdentityId("host", hostSigningPublicKey);
  const profile = { hostId, hostAlias: "Compute", hostSigningPublicKey, deviceId: hubDevice,
    endpoints: { lan: [], privateNet: [] }, pairedAt: new Date().toISOString() };
  const base = { os: "linux", arch: "x64", osRelease: "fixture", platformTag: "linux-x64", toolTags: [], identities: [], harnesses: [] };
  const targets = ["available", "offline"].map((state, slot) => ({ id: "gpu:" + slot, name: "GPU " + slot, kind: "gpu", state, exclusive: true }));
  await writeJsonAtomic(join(privateRoot, "remote-nodes.json"), { nodes: [{ binding: profile }], pendingCleanups: [] });
  const options = { privateRoot, localHostId: async () => sourceHost, local: async () => base, changed() {}, event() {}, hostMcp: async () => ({}), warn() {} };
  const pool = await RemoteNodePool.open(options);
  const client = { profile, target: { status: "connected" }, close() {}, request: async () => ({ ...base, targets }) } as unknown as RemoteThroneClient;
  pool["clients"].set(hostId, client);
  await pool["update"](hostId, client);
  const connected = await pool.list({});
  pool.close();
  const restored = await RemoteNodePool.open(options);
  t.after(() => restored.close());
  for (const response of [connected, await restored.list({})]) {
    assert.ok("nodes" in response);
    assert.deepEqual(response.nodes.find(node => node.hostId === hostId)?.capabilities?.targets, targets);
  }
  assert.equal(isRemoteCallerScopeId("seat-" + "x".repeat(64)), true);
  assert.equal(isRemoteCallerScopeId("seat-" + "x".repeat(65)), false);
  t.diagnostic(JSON.stringify({ refreshedAndRestored: targets, legacySeatIdLength: 69 }));
});

test("revocation catches a registering seat and revokes its keys while a failed stop remains retryable", async t => {
  const home = await realpath(await temporaryDirectory(t, "revoked seat "));
  let registered!: () => void, allowRegistration!: () => void, busy!: () => void, completeSend!: () => void, probed!: () => void, completeProbe!: () => void;
  const registration = new Promise<void>(resolve => { registered = resolve; });
  const registrationGate = new Promise<void>(resolve => { allowRegistration = resolve; });
  const sending = new Promise<void>(resolve => { busy = resolve; });
  const sendGate = new Promise<void>(resolve => { completeSend = resolve; });
  const probe = new Promise<void>(resolve => { probed = resolve; });
  const probeGate = new Promise<void>(resolve => { completeProbe = resolve; });
  const target = { id: "adb:test", name: "Fixture", kind: "android-device", state: "available", exclusive: true } as const;
  let paired = true, failClose = false;
  const revokeWorkspaceKeys = t.mock.fn(async (_id: string) => {});
  const leases = new RemoteDeviceLeaseTable();
  const host = new RemoteMemberHost({ home, leases, authorized: () => paired, revokeWorkspaceKeys,
    event() {}, reverse: async () => { throw new Error("Unexpected reverse RPC"); },
    targets: async () => { probed(); await probeGate; return { targets: [target], probedAt: "", sandbox: { supported: false } }; },
    call: async (_plugin, method) => {
      if (method === "harness.listSessions") return [{ id: "live" }];
      if (method === "harness.closeSession" && failClose) throw new Error("process still live");
      if (method === "harness.send") { busy(); await sendGate; }
      return {};
    } });
  t.after(() => { allowRegistration(); completeSend(); completeProbe(); host.close(); });
  const rename = fs.rename;
  const hook = t.mock.method(fs, "rename", (async (from, to) => {
    if (String(to).startsWith(join(home, "workspaces") + "/")) { registered(); await registrationGate; }
    await rename(from, to);
  }) as typeof rename);
  syncBuiltinESMExports();
  const prepare = () => host.invoke(hubDevice, "remote.workspace.prepareContext", { workspaceId, workspaceName: "Project", rules: "", repos: [],
    leaseId: randomUUID(), member: { id: memberId, name: "Render", role: "Worker", identity: "worker" } });
  const preparing = prepare();
  try {
    await registration;
    paired = false;
    const revoke = host.revokeDevice(hubDevice);
    allowRegistration();
    await assert.rejects(preparing, { code: "FORBIDDEN" });
    await revoke;
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readdir(join(home, "workspaces")), []);
  assert.equal(revokeWorkspaceKeys.mock.callCount(), 1);
  paired = true;
  const { workspaceId: registryId } = await prepare() as { workspaceId: string };
  const send = host.invoke(hubDevice, "remote.member.call", { workspaceId, memberId, method: "harness.send", params: { messageId: "busy" } });
  await sending;
  const acquisition = host.invoke(hubDevice, "remote.leases.manage", { workspaceId, memberId, action: "acquire", deviceIds: [target.id] });
  await probe;
  paired = false;
  failClose = true;
  await assert.rejects(host.revokeDevice(hubDevice), /process still live/);
  assert.deepEqual(revokeWorkspaceKeys.mock.calls.map(call => call.arguments), [[registryId], [registryId]]);
  assert.ok((await readdir(join(home, "workspaces"))).includes(registryId + ".json"));
  completeProbe();
  await assert.rejects(acquisition, { code: "FORBIDDEN" });
  assert.equal(leases.describe([target])[0].lease, undefined);
  completeSend();
  await send;
  failClose = false;
  await host.revokeDevice(hubDevice);
  assert.deepEqual(await readdir(join(home, "workspaces")), []);
  t.diagnostic("registration race=FORBIDDEN and registry empty; stop failed=keys revoked; late probe=FORBIDDEN; retry removed seat");
});
