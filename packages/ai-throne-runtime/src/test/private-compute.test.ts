import * as assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { REMOTE_MAX_FRAME_BYTES, SHARED_NEW_REMOTE_FEATURES, type RemoteAsyncJobSummary } from "@hikoo-core/ai-law-contracts";
import { validateWorkspaceFile, workspaceTransferPath } from "@hikoo-core/ai-scroll-spec";
import { generateMobileSigningKey, MobileFrameCipher, mobileIdentityId, mobilePublicKey, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { assetChunkBytes, relayAsset, RemoteAssetBridge, type AssetManifest, type AssetSource } from "../remote-asset-bridge.js";
import { RemoteDeviceLeaseTable } from "../remote-device-leases.js";
import { collectRemoteArtifact, RemoteEnvHost } from "../remote-env-host.js";
import { RemoteMemberHost } from "../remote-member-host.js";
import { assertRemoteRuntimeAccess, RemoteNodeGateway } from "../remote-node-gateway.js";
import { RemoteAssetStore } from "../remote-assets.js";
import { RemoteNodePool } from "../remote-node-pool.js";
import type { RemoteThroneClient } from "../remote-throne-client.js";
import { RemoteWorkspaceSync } from "../remote-workspace-sync.js";
import { holdRemotePreparation, hostCallTimeoutMs } from "../turn-rpc.js";
import { WakeInhibitor } from "../wake-inhibitor.js";
import { setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

const hubDevice = "hk_dev_" + "a".repeat(32);
const sourceHost = "hk_host_" + "b".repeat(32), targetHost = "hk_host_" + "c".repeat(32);
const workspaceId = "project", memberId = "render";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const runGit = promisify(execFile);
const nodeCommand = (script: string) => (process.platform === "win32" ? "& " : "") + JSON.stringify(process.execPath) +
  " -e '" + (process.platform === "win32" ? script.replaceAll("'", "''") : script.replaceAll("'", "'\\''")) + "'";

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
  await host.invoke(hubDevice, "second", "job.ack", { jobId: runId });
  await assert.rejects(stat(bundles), { code: "ENOENT" });
  const handoff = { ...source, assetId: "render-bin" };
  const handoffManifest = await host.jobAssets(hubDevice, "manifest", handoff) as AssetManifest;
  assert.equal(handoffManifest.files[0].sha256, sha256);
  const nextRunId = randomUUID();
  await host.invoke(hubDevice, "second", "prepare", { ...prepare, runId: nextRunId });
  await assert.rejects(host.jobAssets(hubDevice, "readChunk", { ...handoff, path: handoffManifest.files[0].path,
    offset: 0, manifestVersion: handoffManifest.manifestVersion }), { code: "FAILED_PRECONDITION", details: { code: "ASSET_SOURCE_CHANGED" } });
  await gitSync.sync(hub, workspace, memberId, randomUUID(), <T>(method: string, params: Record<string, unknown>) =>
    host.invoke(hubDevice, "second", method.replace("remote.workspace.", ""), { ...params, runId: nextRunId }) as Promise<T>,
  undefined, ["repo/render"]);
  assert.equal((await stat(join(worker, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs",
    memberId, "repo", "render", "out", "image.bin"))).size, 3_000_000);
  await host.disconnect("second");
  assert.equal(leases.describe([gpu])[0].lease, undefined);
  t.diagnostic(JSON.stringify({ jobId: runId, receipt: "same", retention: job.deliveryState, cleanupCalls: cleanup.mock.callCount(),
    sha256, gitChangedFiles: returned[0].changedFiles, logSize, bundlesRemoved: true, unlocked: true }));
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

test("a crashed Unix daemon closes the survival pipe and restart marks the job interrupted", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporaryDirectory(t, "crashed-node "));
  const runId = randomUUID();
  const code = 'require("node:child_process").spawn(process.execPath,["-e",' +
    JSON.stringify('setTimeout(()=>require("node:fs").writeFileSync("orphan","alive"),1400)') +
    '],{stdio:"inherit"});require("node:fs").writeFileSync("started","1");setTimeout(()=>{},20000)';
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    'import { RemoteEnvHost } from ' + JSON.stringify(new URL("../remote-env-host.js", import.meta.url).href),
    'import { RemoteDeviceLeaseTable } from ' + JSON.stringify(new URL("../remote-device-leases.js", import.meta.url).href),
    'import { WakeInhibitor } from ' + JSON.stringify(new URL("../wake-inhibitor.js", import.meta.url).href),
    'const [root, runId, command, deviceId] = process.argv.slice(1);',
    'const host = new RemoteEnvHost({storageRoot:()=>root,enabled:()=>true,changed(){},wake:new WakeInhibitor(),leases:new RemoteDeviceLeaseTable(),capabilities:{}});',
    'await host.invoke(deviceId,"peer","job.submit",{jobId:runId,workspaceId:"project",memberId:"render",callerScope:"render",command,outputPaths:["orphan"]});',
  ].join("\n"), root, runId, JSON.stringify(process.execPath) + " -e '" + code + "'", hubDevice], { stdio: ["ignore", "ignore", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const env = join(root, "remote-workspaces", hubDevice.replace("hk_dev_", "hk_host_"), workspaceId, "envs", memberId);
  const deadline = Date.now() + 5000;
  while (!(await stat(join(env, "started")).catch(() => undefined)) && Date.now() < deadline) await delay(10);
  assert.equal(await readFile(join(env, "started"), "utf8"), "1");
  assert.ok(child.kill("SIGKILL"));
  await exited;
  const host = new RemoteEnvHost({ storageRoot: () => root, enabled: () => true, changed() {}, wake: new WakeInhibitor(), leases: new RemoteDeviceLeaseTable(),
    capabilities: { targets: async () => ({ targets: [], probedAt: "", sandbox: { supported: false } }) } });
  await host.recover(new Set([hubDevice]));
  const interrupted = await host.jobOperation("status", { jobId: runId }) as RemoteAsyncJobSummary;
  assert.deepEqual([interrupted.execState, interrupted.deliveryState], ["interrupted_by_reboot", "discarded"]);
  await delay(1550);
  await assert.rejects(stat(join(env, "orphan")), { code: "ENOENT" });
  t.diagnostic("SIGKILL daemon; survival-pipe EOF stopped descendant; restart state=interrupted_by_reboot, delivery=discarded");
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
  t.diagnostic("150s silent preparation kept alive by five 30s heartbeats; writeChunk crossed the original 120s deadline; RPC limit=3615000ms");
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
  const manifest = await stopped.assetOperation(hubDevice, "manifest", binding, sourceHost) as AssetManifest;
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
  t.diagnostic(JSON.stringify({ hubWorkspaceBytes: 0, hubTempBytes: 0, peakChunks: peak, maxFrameBytes: maxFrame,
    resumedAt: offsets[0], partRemoved: true, sourceDrift: "ASSET_SOURCE_CHANGED" }));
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
