import * as assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DETAIL_CODES, type HarnessAdapter, type HarnessInstallation, type HarnessListModelsOptions, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { hashFileSha256, type BinaryCodeSignature, type CodeSignatureCheck } from "../harness-signature.js";
import { bindHarness, type HarnessPreview } from "../harness-trust.js";
import { servicePaths } from "../local-security.js";
import { QuotaStore } from "../quota-store.js";
import type { OpenResources } from "../resources.js";
import { legacyHarnessConfirmationKey, legacyHarnessDigest, SecretVault } from "../vault.js";
import { bundledFakeAdapter, sandbox, setTestEnv } from "./daemon-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";
import { host, library, setupSessions } from "./session-fixture.js";

const local = { harnessId: "local" };
const failed = { code: "FAILED_PRECONDITION" };
const signatureProvider = "vortex.adapter.fixture";
const bundle = ["Fixture.app", "Contents/MacOS/fixture"] as const;
const signature: BinaryCodeSignature = { platform: "darwin", scheme: "apple-codesign", teamIdentifier: "FIXTURE123", identifier: "com.example.cli" };
const verifiedSignature: CodeSignatureCheck = { status: "verified", signature };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function executable(path: string, contents = "fixture\n") {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, contents, { mode: 0o755 });
  return path;
}

function candidate(adapter: HarnessAdapter, entryPath: string): HarnessInstallation {
  return { targetId: adapter.targetId, kind: adapter.kind, displayName: adapter.displayName, entryPath, available: true, version: null };
}

function claudePath(root: string, version: string) {
  return join(root, "Users", "alice", "Library", "Application Support", "Claude", "claude-code", version, "claude");
}

async function fixture(t: TestContext, app?: typeof bundle) {
  let provider = signatureProvider, verified = true;
  let nextResolution: (() => Promise<void>) | undefined;
  let nextInspection: (() => Promise<void>) | undefined;
  const signatures = new Map<string, CodeSignatureCheck>();
  const f = await setupSessions(t, undefined, app, undefined, {
    providerFor: async () => {
      const before = nextResolution;
      nextResolution = undefined;
      await before?.();
      return provider;
    },
    options: (root, home) => ({
      isVerifiedOfficialAdapter: (_, currentProvider) => verified && currentProvider === signatureProvider,
      inspectBinaryTrust: async entry => {
        const trust = { sha256: await hashFileSha256(entry), signature: signatures.get(entry) ?? verifiedSignature };
        const after = nextInspection;
        nextInspection = undefined;
        await after?.();
        return trust;
      },
      untrustedHarnessDirectories: [home, join(root, "untrusted")],
    } satisfies Pick<ConstructorParameters<typeof OpenResources>[4], "isVerifiedOfficialAdapter" | "inspectBinaryTrust" | "untrustedHarnessDirectories">),
  });
  const register = (entryPath: string, targetId = f.adapter.targetId, id = local.harnessId) =>
    writeResource(f.home, "harness", id, { id, entryPath, targetId });
  const preview = (id = local.harnessId) => f.core<HarnessPreview>("harness.preview", { harnessId: id });
  const open = (ref: { harness?: string; identity?: string } = { harness: local.harnessId }) =>
    f.call<{ id: string }>("sessions.open", { ...ref, cwd: f.workspace });
  const close = (id: string) => f.call("harness.closeSession", { sessionId: id });
  const list = () => f.core<{ harnesses: { available: boolean; approvalState: string; entryPath: string; resolvedEntry?: string }[] }>("harnesses.list", {});
  return { ...f, register, preview, open, close, list, setSignature: (path: string, check: CodeSignatureCheck) => signatures.set(path, check),
    setProvider: (id: string) => { provider = id; }, unverify: () => { verified = false; },
    beforeNextResolution: (work: () => Promise<void>) => { nextResolution = work; },
    afterNextInspection: (work: () => Promise<void>) => { nextInspection = work; } };
}

test("Harness save reports structured path errors and expands a home-relative entry", async t => {
  const f = await setupSessions(t);
  setTestEnv(t, process.platform === "win32" ? "USERPROFILE" : "HOME", f.root);
  const save = (entryPath: string) => f.core<{ entryPath: string }>("harnesses.save", {
    id: "local", targetId: f.adapter.targetId, entryPath,
  });
  await assert.rejects(save("bin/cli"), { code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.HARNESS_ENTRY_RELATIVE } });
  await assert.rejects(save("~/missing"), { code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.HARNESS_ENTRY_NOT_FOUND } });
  assert.equal((await save(" ~/cli ")).entryPath, f.entryPath);
  assert.equal(JSON.parse(await readFile(join(f.home, "harnesses", "local.json"), "utf8")).entryPath, f.entryPath);
});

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

test("signed symlink updates renew list and execution while the MCP stays bound to its own digest", async t => {
  const f = await fixture(t, bundle);
  assert.equal((await f.preview()).target.resolvedEntry, f.entryPath);
  const first = await executable(claudePath(f.root, "2.1.345"));
  const link = join(f.root, "entry");
  await symlink(first, link, "file");
  const find = t.mock.method(f.adapter, "discover", async () => [
    { ...candidate(f.adapter, first), targetId: "wrong-cli" }, { ...candidate(f.adapter, first), kind: "desktop" as const },
    candidate(f.adapter, link),
  ]);
  const { discovered } = await f.core<{ discovered: HarnessInstallation[] }>("harnesses.discover", {});
  assert.deepEqual(discovered.map(item => item.entryPath), [link]);
  await f.register(link);
  await f.confirm();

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
    const path = await executable(claudePath(f.root, `2.1.${350 + index}`));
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
  const legacyDigest = legacyHarnessDigest(initial.target);
  await f.vault.confirm("harness/local", legacyDigest);
  await f.close((await f.open()).id);
  assert.equal(f.vault.confirmedHarness(local.harnessId), undefined);
  assert.equal(f.vault.permits("harness/local", legacyDigest), true);

  const next = await executable(join(f.root, "next"));
  await f.register(next);
  const discovery = t.mock.method(f.adapter, "discover", async () => [candidate(f.adapter, next)]);
  assert.equal((await f.preview()).approvalState, "changed");
  await assert.rejects(f.open(), failed);
  assert.equal(discovery.mock.callCount(), 0);
  await f.register(f.entryPath);
  assert.equal((await f.preview()).approvalState, "granted");
  assert.deepEqual(f.vault.confirmedHarness(local.harnessId), { digest: initial.digest, meta: initial.target });
  assert.equal(f.vault.permits("harness/local", legacyDigest), false);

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
  assert.deepEqual([restored.approvalState, restored.granted, legacyHarnessDigest(restored.target)], ["pending", false, old.digest]);
  await assert.rejects(control.call("vortex.chase", "sessions.open", { harness: id, cwd: f.root }), { ...failed, details: local });

  await core("harness.confirm", { ...local, digest: restored.digest });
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

test("renewal refuses pending, unsafe, different-source and unverified entries", async t => {
  const f = await fixture(t), other = new FakeAdapter(f.adapter.nativeDir, "other-cli");
  f.chase.registerAdapter(other);
  const first = await executable(claudePath(f.root, "2.1.345"));
  const standard = await executable(claudePath(f.root, "2.1.353"));
  const crossSource = await executable(claudePath(join(f.root, "different-source"), "2.1.353"));
  const link = join(f.root, "entry");
  await symlink(first, link, "file");
  await f.register(link);
  assert.equal((await f.preview()).approvalState, "pending");
  await assert.rejects(f.open(), failed);
  await f.confirm();
  await unlink(link);
  await symlink(crossSource, link, "file");
  const preview = await f.preview();
  assert.deepEqual([preview.approvalState, preview.previousResolvedEntry, preview.target.resolvedEntry],
    ["changed", first, crossSource]);
  await assert.rejects(f.open(), failed);
  await unlink(link);
  await symlink(standard, link, "file");
  if (process.platform !== "win32") {
    for (const path of [standard, dirname(standard)]) {
      await chmod(path, 0o777);
      assert.equal((await f.preview()).approvalState, "changed");
      await chmod(path, 0o755);
    }
  }
  await f.register(link, other.targetId);
  assert.equal((await f.preview()).previousTargetId, f.adapter.targetId);
  await assert.rejects(f.open(), failed);
  await f.register(link);
  f.setProvider("vortex.adapter.different");
  assert.equal((await f.preview()).approvalState, "changed");
  f.setProvider(signatureProvider);
  f.unverify();
  assert.equal((await f.preview()).approvalState, "changed");
});

test("renewal refuses a signed executable registered through an untrusted directory", async t => {
  const f = await fixture(t), untrusted = join(f.root, "untrusted");
  const link = join(untrusted, "entry");
  await mkdir(untrusted);
  await symlink(f.entryPath, link, "file");
  await f.register(link);
  await f.confirm();
  await executable(f.entryPath, "updated binary");
  assert.equal((await f.preview()).approvalState, "changed");
  await assert.rejects(f.open(), failed);
});

test("renewal rechecks concurrent removal, symlink swaps and executable replacement before committing", { timeout: 15_000 }, async t => {
  const f = await fixture(t), link = join(f.root, "entry"), next = await executable(join(f.root, "next"));
  for (const change of ["swap", "replace", "remove"] as const) {
    await symlink(f.entryPath, link, "file");
    await f.register(link);
    await f.confirm();
    await unlink(link);
    await symlink(next, link, "file");
    const started = deferred<void>(), finish = deferred<void>();
    f.afterNextInspection(() => { started.resolve(); return finish.promise; });
    const pending = f.preview();
    await started.promise;
    if (change === "remove") await f.core("harnesses.remove", { id: local.harnessId });
    else if (change === "replace") await rename(await executable(join(f.root, "fresh"), "different binary"), next);
    else {
      await unlink(link);
      await symlink(f.entryPath, link, "file");
    }
    finish.resolve();
    assert.equal((await pending).approvalState, change === "remove" ? "pending" : "changed");
    assert.equal(f.vault.confirmedHarness(local.harnessId)?.meta?.resolvedEntry, change === "remove" ? undefined : f.entryPath);
    await unlink(link);
  }
});

test("same-path changes require the confirmed signing identity and renew the actual byte digest", async t => {
  const f = await fixture(t);
  const original = await f.preview();
  await f.confirm();
  const weakened: CodeSignatureCheck[] = [
    { status: "verified", signature: { ...signature, teamIdentifier: "OTHERTEAM" } },
    { status: "verified", signature: { ...signature, identifier: "com.example.other" } },
    { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" },
    { status: "invalid", reason: "CODESIGN_ADHOC" },
    { status: "unsigned" },
  ];
  for (const [index, check] of weakened.entries()) {
    await executable(f.entryPath, `changed binary ${index}`);
    f.setSignature(f.entryPath, check);
    assert.equal((await f.preview()).approvalState, "changed");
    assert.equal(f.vault.confirmedHarness(local.harnessId)?.digest, original.digest);
  }
  await assert.rejects(f.open(), failed);
  f.setSignature(f.entryPath, verifiedSignature);
  await f.close((await f.open()).id);
  const approved = f.vault.confirmedHarness(local.harnessId)?.meta;
  assert.equal(approved?.binarySha256, await hashFileSha256(f.entryPath));
  assert.notEqual(approved?.binarySha256, original.target.binarySha256);
  assert.equal((await f.preview()).approvalState, "granted");
});

test("unsigned binaries require confirmation after an in-place rewrite", async t => {
  const f = await fixture(t);
  f.setSignature(f.entryPath, { status: "unsigned" });
  await f.confirm();
  await f.close((await f.open()).id);
  assert.equal(f.vault.confirmedHarness(local.harnessId)?.meta?.codeSignature, undefined);
  await executable(f.entryPath, "changed unsigned binary");
  assert.equal((await f.preview()).approvalState, "changed");
  await assert.rejects(f.open(), failed);
});

test("path-only Vault records backfill the same entry and block a changed registration", async t => {
  const f = await fixture(t);
  const old = bindHarness({ id: local.harnessId, targetId: f.adapter.targetId, entryPath: f.entryPath }, f.entryPath, signatureProvider);
  await f.vault.confirmHarness(local.harnessId, old.digest, old.target);
  f.setSignature(f.entryPath, { status: "invalid", reason: "CODESIGN_ADHOC" });
  assert.equal((await f.preview()).approvalState, "changed");
  assert.equal(f.vault.confirmedHarness(local.harnessId)?.digest, old.digest);
  f.setSignature(f.entryPath, verifiedSignature);
  const updated = await f.preview();
  assert.equal(updated.approvalState, "granted");
  assert.equal(updated.target.binarySha256, await hashFileSha256(f.entryPath));
  assert.deepEqual((await SecretVault.open(f.privateRoot)).confirmedHarness(local.harnessId), { digest: updated.digest, meta: updated.target });

  await f.vault.confirmHarness(local.harnessId, old.digest, old.target);
  const next = await executable(join(f.root, "manual-entry"));
  await f.register(next);
  assert.equal((await f.preview()).approvalState, "changed");
  await assert.rejects(f.open(), failed);
  assert.equal(f.vault.confirmedHarness(local.harnessId)?.digest, old.digest);
});

test("versioned renewal persists the newest same-source signed executable after the old file is removed", async t => {
  const f = await fixture(t), id = local.harnessId;
  const path = (version: string) => claudePath(f.root, version);
  const old = await executable(path("2.1.345"), "version 345");
  const downgrade = await executable(path("2.1.344"));
  const lower = await executable(path("2.1.350"));
  const current = await executable(path("2.1.353"), "version 353");
  const wrongSigner = await executable(path("2.1.360"));
  const crossSource = await executable(claudePath(join(f.root, "different-source"), "2.1.400"));
  f.setSignature(wrongSigner, { status: "verified", signature: { ...signature, identifier: "com.example.other" } });
  await f.register(old);
  await writeResource(f.home, "harness", id, { label: "Pinned harness" });
  await f.confirm();
  const oldDigest = f.vault.confirmedHarness(id)?.digest;
  await unlink(old);
  f.adapter.discover = async () => [downgrade, crossSource].map(entry => candidate(f.adapter, entry));
  assert.equal((await f.list()).harnesses[0]?.approvalState, "changed");
  const file = join(f.home, "harnesses", `${id}.json`);
  f.adapter.discover = async () => [lower, crossSource, current, wrongSigner].map(entry => candidate(f.adapter, entry));

  const [first, second] = await Promise.all([f.list(), f.list()]);
  for (const listed of [first, second]) {
    const row = listed.harnesses[0];
    assert.deepEqual([row?.available, row?.approvalState, row?.entryPath, row?.resolvedEntry], [true, "granted", current, current]);
  }
  const { entryPath, label } = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual([entryPath, label], [current, "Pinned harness"]);
  const approved = (await SecretVault.open(f.privateRoot)).confirmedHarness(id);
  assert.notEqual(approved?.digest, oldDigest);
  assert.deepEqual(approved?.meta, { ...approved?.meta, entryPath: current, resolvedEntry: current,
    binarySha256: await hashFileSha256(current), codeSignature: signature });
  await f.close((await f.open()).id);
  assert.equal(f.adapter.opened.at(-1)?.entryPath, current);
});

test("the first account-pool launch uses the versioned entry renewed during startup", async t => {
  const f = await fixture(t), { targetId } = f.adapter;
  const old = await executable(claudePath(f.root, "2.1.345"), "version 345");
  const current = await executable(claudePath(f.root, "2.1.353"), "version 353");
  await f.register(old);
  await f.confirm();
  await writeResource(f.home, "identity", "pool", { specVersion: "1", harness: "local", accountPool: true });
  await f.core("harnessAccounts.create", { id: "first", targetId, label: "First" });
  await f.core("harnessAccounts.auth.status", { accountId: "first", refresh: true });
  await unlink(old);
  f.adapter.discover = async () => [candidate(f.adapter, current)];

  await f.close((await f.open({ identity: "pool" })).id);
  assert.equal(f.adapter.opened.at(-1)?.entryPath, current);
});

test("probing models and launching sessions use the confirmed executable", async t => {
  const f = await fixture(t), link = join(f.root, "link");
  await symlink(f.entryPath, link, "file");
  await f.register(link);
  await f.confirm();
  const renewed = await executable(join(f.root, "renewed")), alternate = await executable(join(f.root, "alternate"));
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
