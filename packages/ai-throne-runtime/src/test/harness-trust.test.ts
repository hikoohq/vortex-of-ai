import * as assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessAdapter, HarnessInstallation, HarnessListModelsOptions, RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { bindHarness, type HarnessPreview } from "../harness-trust.js";
import { servicePaths } from "../local-security.js";
import { QuotaStore } from "../quota-store.js";
import { legacyHarnessConfirmationKey, SecretVault } from "../vault.js";
import { bundledFakeAdapter, sandbox } from "./daemon-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";
import { host, library, setupSessions } from "./session-fixture.js";

const local = { harnessId: "local" };
const failed = { code: "FAILED_PRECONDITION" };
const signatureProvider = "vortex.adapter.fixture";
const bundle = ["Fixture.app", "Contents/MacOS/fixture"] as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function executable(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, "fixture\n", { mode: 0o755 });
  return path;
}

function candidate(adapter: HarnessAdapter, entryPath: string): HarnessInstallation {
  return { targetId: adapter.targetId, kind: adapter.kind, displayName: adapter.displayName, entryPath, available: true, version: null };
}

async function fixture(t: TestContext, app?: typeof bundle) {
  let provider = signatureProvider, verified = true;
  let nextResolution: (() => Promise<void>) | undefined;
  const f = await setupSessions(t, undefined, app, undefined, {
    providerFor: async () => {
      const before = nextResolution;
      nextResolution = undefined;
      await before?.();
      return provider;
    },
    options: (root, home) => ({
      isVerifiedOfficialAdapter: (_, currentProvider) => verified && currentProvider === signatureProvider,
      untrustedHarnessDirectories: [home, join(root, "untrusted")],
    }),
  });
  const register = (entryPath: string, targetId = f.adapter.targetId, id = local.harnessId) =>
    writeResource(f.home, "harness", id, { id, entryPath, targetId });
  const preview = (id = local.harnessId) => f.core<HarnessPreview>("harness.preview", { harnessId: id });
  const open = (ref: { harness?: string; identity?: string } = { harness: local.harnessId }) =>
    f.call<{ id: string }>("sessions.open", { ...ref, cwd: f.workspace });
  const close = (id: string) => f.call("harness.closeSession", { sessionId: id });
  return { ...f, register, preview, open, close, setProvider: (id: string) => { provider = id; },
    unverify: () => { verified = false; }, beforeNextResolution: (work: () => Promise<void>) => { nextResolution = work; } };
}

test("trusted save binds the actual registration before side effects and denies other callers", async t => {
  const f = await fixture(t), targetId = f.adapter.targetId, entryPath = f.entryPath;
  const body = { targetId, entryPath, expectedResolvedEntry: entryPath, confirm: true, shareNativeAssets: false };
  for (const caller of [
    { callerKind: "host", callerId: "secretary-delegate" }, { callerKind: "host", callerId: "unknown" },
    { ...library, callerKind: "plugin" }, { ...library, callerId: "unprivileged" },
    { callerKind: "cli", callerId: "cli" }, { callerKind: "member", callerId: "member" },
  ] satisfies RpcCallContext[]) {
    await assert.rejects(f.core("harnesses.save", { confirm: true }, caller), { code: "FORBIDDEN" });
    await assert.rejects(f.core("harness.confirm", { ...local, digest: "unused" }, caller), { code: "FORBIDDEN" });
  }
  await assert.rejects(f.core("harnesses.save", { ...body, confirm: false }), { code: "INVALID_ARGUMENT" });
  assert.equal((await f.preview()).approvalState, "pending");

  const save = (p: Record<string, unknown>, caller = host) =>
    f.core<{ id: string; available: boolean; granted: boolean; resolvedEntry: string }>("harnesses.save", p, caller);
  const existing = await save(body, library);
  assert.deepEqual([existing.id, existing.granted, existing.resolvedEntry], [local.harnessId, true, entryPath]);
  const replacement = await executable(join(f.root, "replacement"));
  assert.equal((await save({ id: "other", targetId, entryPath: replacement, confirm: true }, { callerKind: "host", callerId: "cli-control" })).granted, true);
  const registration = join(f.home, "harnesses", "local.json"), vaultFile = join(f.privateRoot, "vault.json");
  const readState = () => Promise.all([readFile(registration, "utf8"), readFile(vaultFile, "utf8")]);
  const before = await readState(), clearQuota = t.mock.method(QuotaStore.prototype, "invalidate");
  const native = t.mock.fn(async () => ({ skills: [], mcps: [] }));
  Object.assign(f.adapter, { discoverNativeAssets: native });
  for (const id of [undefined, "local", "new-engine"]) {
    await assert.rejects(save({ ...body, id, entryPath: replacement, shareNativeAssets: true }), {
      ...failed, details: { code: "HARNESS_PATH_MISMATCH", expectedResolvedEntry: entryPath, actualResolvedEntry: replacement },
    });
  }
  assert.deepEqual(await readState(), before);
  await assert.rejects(readFile(join(f.home, "harnesses", "new-engine.json")), { code: "ENOENT" });
  assert.equal(clearQuota.mock.callCount(), 0);
  assert.equal(native.mock.callCount(), 0);
  assert.equal((await save({ ...body, id: "missing", targetId: "missing-cli", expectedResolvedEntry: undefined })).available, false);
  await assert.rejects(save({ ...body, id: "unresolved", targetId: "missing-cli" }));
  await assert.rejects(readFile(join(f.home, "harnesses", "unresolved.json")), { code: "ENOENT" });

  const writeFailure = new Error("Vault write failed");
  const confirm = t.mock.method(f.vault, "confirmHarness", async () => { throw writeFailure; });
  await assert.rejects(save({ ...body, id: "local", entryPath: replacement, expectedResolvedEntry: replacement }), writeFailure);
  confirm.mock.restore();
  const changed = await f.preview();
  assert.deepEqual([changed.approvalState, changed.target.resolvedEntry, changed.previousResolvedEntry], ["changed", replacement, entryPath]);
  await assert.rejects(f.open(), failed);
  assert.equal((await save({ ...body, id: "local", entryPath: replacement, expectedResolvedEntry: replacement })).granted, true);
  await f.close((await f.open()).id);
});

test("same-source discoveries renew preview, list and execution while the MCP stays bound to its own digest", async t => {
  const f = await fixture(t, bundle);
  const initial = await f.preview();
  await f.confirm();
  const first = await executable(join(f.root, "vendor", "v1", "cli"));
  const link = join(f.root, "vendor", "entry");
  await symlink(first, link, "file");
  const find = t.mock.method(f.adapter, "discover", async () => [
    { ...candidate(f.adapter, first), targetId: "wrong-cli" }, { ...candidate(f.adapter, first), kind: "desktop" as const },
    candidate(f.adapter, link),
  ]);
  const { discovered } = await f.core<{ discovered: HarnessInstallation[] }>("harnesses.discover", {});
  assert.deepEqual(discovered.map(item => item.entryPath), [link]);
  await f.register(link);
  const updated = await f.preview();
  assert.equal(updated.approvalState, "granted");
  assert.notEqual(updated.digest, initial.digest);

  const mcp = { ...local, mcpId: "harness" };
  await writeResource(f.home, "mcp", mcp.mcpId, { command: process.execPath });
  await writeResource(f.home, "identity", "with-tool", { harness: local.harnessId, tools: [{ kind: "mcp", id: mcp.mcpId }] });
  const approveMcp = async () => {
    const { digest } = await f.core<{ digest: string }>("mcp.preview", mcp);
    await f.core("mcp.confirm", { ...mcp, digest });
  };
  await approveMcp();
  for (const [index, read] of [
    async () => {
      const { harnesses } = await f.core<{ harnesses: { granted: boolean }[] }>("harnesses.list", {});
      assert.equal(harnesses[0]?.granted, true);
    },
    async () => {
      await assert.rejects(f.open({ identity: "with-tool" }), { ...failed, details: mcp });
      await approveMcp();
      await f.close((await f.open({ identity: "with-tool" })).id);
    },
  ].entries()) {
    const path = await executable(join(f.root, "vendor", "next-" + index, "cli"));
    await unlink(link);
    await symlink(path, link, "file");
    await read();
    assert.equal(f.vault.confirmedHarness(local.harnessId)?.meta?.resolvedEntry, path);
  }
  assert.equal(f.adapter.opened.at(-1)?.entryPath, f.vault.confirmedHarness(local.harnessId)?.meta?.resolvedEntry);
  const before = find.mock.callCount();
  await f.core("mcp.remove", { mcpId: mcp.mcpId });
  assert.equal((await f.preview()).approvalState, "granted");
  assert.equal(find.mock.callCount(), before);
});

test("legacy approval migrates on preview only after an exact binding match", async t => {
  const f = await fixture(t), initial = await f.preview();
  await f.vault.confirm("harness/local", initial.digest);
  await f.close((await f.open()).id);
  assert.equal(f.vault.confirmedHarness(local.harnessId), undefined);
  assert.equal(f.vault.permits("harness/local", initial.digest), true);

  const next = await executable(join(f.root, "next"));
  await f.register(next);
  const discovery = t.mock.method(f.adapter, "discover", async () => [candidate(f.adapter, next)]);
  assert.equal((await f.preview()).approvalState, "changed");
  await assert.rejects(f.open(), failed);
  assert.equal(discovery.mock.callCount(), 0);
  await f.register(f.entryPath);
  assert.equal((await f.preview()).approvalState, "granted");
  assert.deepEqual(f.vault.confirmedHarness(local.harnessId), { digest: initial.digest, meta: initial.target });
  assert.equal(f.vault.permits("harness/local", initial.digest), false);

  await f.vault.confirmHarness(local.harnessId, initial.digest, { ...initial.target, targetId: "other-cli" });
  const invalid = await f.preview();
  assert.deepEqual([invalid.approvalState, invalid.previousResolvedEntry], ["changed", undefined]);
  await assert.rejects(f.open(), failed);
});

test("removed legacy approval stays pending after a cold restart and registration with the same ID", async t => {
  const f = await sandbox(t), id = local.harnessId;
  const adapterPackages = [await bundledFakeAdapter(f.root)];
  const entryPath = await executable(join(f.root, "entry-a"));
  const next = await executable(join(f.root, "entry-b"));
  const registration = { id, targetId: "fake-cli", entryPath, shareNativeAssets: false };
  const old = bindHarness(registration, await realpath(entryPath), "vortex.a3-test-adapter");
  const { privateRoot } = await servicePaths(f.home), legacyKey = legacyHarnessConfirmationKey(id);
  await writeResource(f.home, "harness", id, registration);
  await (await SecretVault.open(privateRoot)).confirm(legacyKey, old.digest);
  await writeResource(f.home, "harness", id, { entryPath: next });

  const first = await f.start({ adapterPackages });
  await first.ready;
  let control = await f.connect("control");
  const core = (method: string, params: Record<string, unknown>) => control.call("vortex.core", method, params);
  const preview = () => core("harness.preview", local) as Promise<HarnessPreview & { granted: boolean }>;
  assert.equal((await preview()).approvalState, "changed");
  await core("harnesses.remove", { id });
  control.close();
  await first.stop();

  const cold = await SecretVault.open(privateRoot);
  assert.equal(cold.permits(legacyKey, old.digest), true);
  assert.equal(await cold.migrateLegacyHarness(id, old.digest, old.target), false);
  const restarted = await f.start({ adapterPackages });
  await restarted.ready;
  control = await f.connect("control");
  const rebuilt = await core("secretary.delegate", { target: "core", method: "harnesses.save",
    params: { ...registration, entryPath: next, create: true } }) as Pick<HarnessPreview, "approvalState">;
  assert.equal(rebuilt.approvalState, "pending");
  await writeResource(f.home, "harness", id, { entryPath });
  const restored = await preview();
  assert.deepEqual([restored.approvalState, restored.granted, restored.digest], ["pending", false, old.digest]);
  await assert.rejects(control.call("vortex.chase", "sessions.open", { harness: id, cwd: f.root }), { ...failed, details: local });

  await core("harness.confirm", { ...local, digest: old.digest });
  assert.equal((await preview()).approvalState, "granted");
  const mcp = { ...local, mcpId: "harness" };
  await writeResource(f.home, "mcp", mcp.mcpId, { command: entryPath });
  const { digest } = await core("mcp.preview", mcp) as { digest: string };
  await core("mcp.confirm", { ...mcp, digest });
  await core("harnesses.remove", { id });
  control.close();
  await restarted.stop();
  assert.equal((await SecretVault.open(privateRoot)).permits(legacyKey, digest), true);
});

test("renewal refuses pending, undiscovered, unsafe, different-source and unverified entries", async t => {
  const f = await fixture(t), other = new FakeAdapter(f.adapter.nativeDir, "other-cli");
  f.chase.registerAdapter(other);
  const standard = await executable(join(f.root, "standard", "cli"));
  const unsafe = await executable(join(f.root, "untrusted", "cli"));
  const openData = await executable(join(f.home, "cli"));
  const link = join(f.root, "entry");
  await symlink(f.entryPath, link, "file");
  await f.register(link);
  let found: HarnessInstallation[] = [];
  const discover = t.mock.method(f.adapter, "discover", async () => found);
  assert.equal((await f.preview()).approvalState, "pending");
  await assert.rejects(f.open(), failed);
  assert.equal(discover.mock.callCount(), 0);
  await f.confirm();
  const cases: [string, HarnessInstallation[]][] = [[standard, []], [unsafe, [candidate(f.adapter, unsafe)]],
    [openData, [candidate(f.adapter, openData)]]];
  const caseAlias = join(f.root, "Untrusted", "cli");
  if (await realpath(caseAlias).catch(() => undefined)) cases.push([caseAlias, [candidate(f.adapter, caseAlias)]]);
  for (const [path, hits] of cases) {
    await unlink(link);
    await symlink(path, link, "file");
    found = hits;
    const preview = await f.preview();
    assert.deepEqual([preview.approvalState, preview.previousResolvedEntry, preview.target.resolvedEntry],
      ["changed", f.entryPath, await realpath(link)]);
    await assert.rejects(f.open(), failed);
  }

  await f.register(standard);
  found = [candidate(f.adapter, standard)];
  if (process.platform !== "win32") {
    for (const path of [standard, dirname(standard)]) {
      await chmod(path, 0o777);
      assert.equal((await f.preview()).approvalState, "changed");
      await chmod(path, 0o755);
    }
  }
  other.discover = async () => [candidate(other, standard)];
  await f.register(standard, other.targetId);
  assert.equal((await f.preview()).previousTargetId, f.adapter.targetId);
  await assert.rejects(f.open(), failed);
  await f.register(standard);
  f.setProvider("vortex.adapter.different");
  assert.equal((await f.preview()).approvalState, "changed");
  f.setProvider(signatureProvider);
  f.unverify();
  assert.equal((await f.preview()).approvalState, "changed");
});

test("renewal rechecks concurrent removal, symlink swaps and executable replacement before committing", { timeout: 15_000 }, async t => {
  const f = await fixture(t), link = join(f.root, "entry"), next = await executable(join(f.root, "next"));
  for (const change of ["swap", "replace", "remove"] as const) {
    await symlink(f.entryPath, link, "file");
    await f.register(link);
    await f.confirm();
    await unlink(link);
    await symlink(next, link, "file");
    const started = deferred<void>(), finish = deferred<HarnessInstallation[]>();
    f.adapter.discover = () => { started.resolve(); return finish.promise; };
    const pending = f.preview();
    await started.promise;
    if (change === "remove") await f.core("harnesses.remove", { id: local.harnessId });
    else if (change === "replace") await rename(await executable(join(f.root, "fresh")), next);
    else {
      await unlink(link);
      await symlink(f.entryPath, link, "file");
    }
    finish.resolve([candidate(f.adapter, next)]);
    assert.equal((await pending).approvalState, "changed");
    assert.equal(f.vault.confirmedHarness(local.harnessId)?.meta?.resolvedEntry, change === "remove" ? undefined : f.entryPath);
    await unlink(link);
  }
});

test("probing models and launching sessions use the confirmed executable", async t => {
  const f = await fixture(t), link = join(f.root, "link");
  await symlink(f.entryPath, link, "file");
  await f.register(link);
  await f.confirm();
  const renewed = await executable(join(f.root, "renewed")), alternate = await executable(join(f.root, "alternate"));
  f.adapter.discover = async () => [candidate(f.adapter, renewed)];
  f.beforeNextResolution(async () => {
    await unlink(link);
    await symlink(renewed, link, "file");
  });
  const probe = t.mock.method(f.adapter, "probe", async () => candidate(f.adapter, alternate));
  const list = t.mock.fn(async (_options: HarnessListModelsOptions) => ({ models: [{ id: "model" }], source: "protocol" as const }));
  Object.assign(f.adapter, { listModels: list });
  await f.core("harnesses.listModels", local);
  assert.equal(probe.mock.calls[0]?.arguments[0], renewed);
  assert.equal(list.mock.calls[0]?.arguments[0].entryPath, renewed);
  await f.close((await f.open()).id);
  assert.equal(f.adapter.opened.at(-1)?.entryPath, renewed);
});
