import * as assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DETAIL_CODES, HOST_PREFERENCES_CHANGED_EVENT, notFound, notSupported, type RpcHandler } from "@hikoo-core/ai-law-contracts";
import { gatewayDestinationDigest, validateGateway } from "@hikoo-core/ai-scroll-spec";
import { assertCorePolicy, isUiCoreMethod } from "../core-policy.js";
import { createSecretaryDelegate } from "../secretary-delegate.js";
import { packRelease, sandbox, setTestEnv, writePluginFixture } from "./daemon-fixture.js";

test("secretary delegation cannot forward workspace file mutations or desktop actions", async t => {
  const home = (await sandbox(t)).home;
  const call = t.mock.fn(async (): Promise<never> => { throw new Error("Unexpected delegated call"); });
  const delegate = createSecretaryDelegate({
    home, runtime: { call },
    authority: { isOfficial: () => true, hasPrivilege: () => false },
    plugins: { inventory() {}, list() {}, installBundled() {}, setEnabled() {}, rollback() {} },
    trackPluginCall: (_, pending) => pending, shellPeers: () => [], emit() {},
  });
  const caller = { callerKind: "plugin", callerId: "hikoo.as-ai-has-written" } as const;
  for (const method of ["workspaces.files.write", "workspaces.files.trash", "workspaces.cleanup.execute", "workspaces.cleanup",
    "workspaces.artifacts.clean", "workspaces.files.reveal", "workspaces.files.open"])
    await assert.rejects(delegate({ target: "plugin", method, pluginId: "hikoo.library-of-ai" }, caller), { code: "FORBIDDEN" });
  for (const method of ["locations.trashItem", "locations.revealInFileManager", "locations.openWorkspaceFile",
    "locations.openLocalFile", "locations.revealLocalFile", "media.issueWorkspaceStream", "media.issueLocalFileStream"])
    await assert.rejects(delegate({ target: "core", method }, caller), { code: "FORBIDDEN" });
  assert.equal(call.mock.callCount(), 0);
  await mkdir(join(home, "gateways"), { recursive: true });
  await writeFile(join(home, "gateways", "direct.json"), JSON.stringify({ specVersion: "1", entryKind: "external",
    protocol: "openai-responses", endpoint: "http://127.0.0.1:8000/v1" }));
  const gate = (method: string, params = {}) => delegate({ target: "plugin", pluginId: "hikoo.gate-of-ai", method, params }, caller);
  const direct = await gate("gateways.get", { id: "direct" }) as { id: string; endpoint: string };
  assert.deepEqual([direct.id, direct.endpoint], ["direct", "http://127.0.0.1:8000/v1"]);
  assert.deepEqual(await gate("gateways.list"), { gateways: [direct] });
  await assert.rejects(gate("gateways.delete", { id: "direct" }), { code: "FAILED_PRECONDITION" });
  await assert.rejects(delegate({ target: "core", method: "gateway.external.secrets.status" }, caller), { code: "FORBIDDEN" });
});

test("secretary openExternal validates before forwarding and handles an absent desktop", async t => {
  const { home } = await sandbox(t);
  const open = t.mock.fn(async <T>(method: string, params?: Record<string, unknown>, timeout?: number): Promise<T> => {
    assert.deepEqual([method, params, timeout], ["shell.openExternal", { url: "https://example.test/docs?q=1#part" }, 10_000]);
    return { opened: true, ...params } as T;
  });
  const peers: Array<{ call: typeof open }> = [];
  const delegate = createSecretaryDelegate({
    home, runtime: { call: async () => { throw new Error("Unexpected core call"); } },
    authority: { isOfficial: () => true, hasPrivilege: () => false },
    plugins: { inventory() {}, list() {}, installBundled() {}, setEnabled() {}, rollback() {} },
    trackPluginCall: (_, pending) => pending, shellPeers: () => peers, emit() {},
  });
  const call = (params: Record<string, unknown>, callerId = "hikoo.as-ai-has-written") =>
    delegate({ target: "host", method: "shell.openExternal", params }, { callerKind: "plugin", callerId });
  const good = { url: "  HTTPS://Example.test/docs?q=1#part  " };
  await assert.rejects(call(good), { code: "UNAVAILABLE" });
  peers.push({ call: open });
  for (const params of [{ url: "file:///etc/passwd" }, { url: "https://@example.test" }, { ...good, extra: 1 }])
    await assert.rejects(call(params), { code: "INVALID_ARGUMENT" });
  await assert.rejects(call(good, "example.tools"), { code: "FORBIDDEN" });
  assert.equal(open.mock.callCount(), 0);
  assert.deepEqual(await call(good), { opened: true, url: "https://example.test/docs?q=1#part" });
  assert.equal(open.mock.callCount(), 1);
});

test("preference updates use the default locale without storing request metadata", async t => {
  const { home, start, connect } = await sandbox(t);
  setTestEnv(t, "LC_ALL", "zh_TW.UTF-8");
  await start();
  const shell = await connect("shell");
  const file = join(home, "desktop", "ui-preferences.json");
  const update = (defaultLocale: string) => shell.call("vortex.core", "secretary.delegate", {
    target: "host", method: "preferences.update", params: { defaultLocale, futureCompactPanel: false },
  });

  const preferences = await update("en");
  const original = await readFile(file, "utf8");
  const saved = JSON.parse(original) as Record<string, unknown>;
  assert.deepEqual(preferences, saved);
  assert.equal(saved.locale, "en");
  assert.equal(saved.futureCompactPanel, false);
  assert.equal(Object.hasOwn(saved, "defaultLocale"), false);

  assert.deepEqual(await update("zh-CN"), preferences);
  assert.equal(await readFile(file, "utf8"), original);
});

test("secretary delegation keeps caller, plugin, core and host authority bounded", { timeout: 20_000 }, async t => {
  const { root, home, start, connect } = await sandbox(t);
  const secretary = "hikoo.as-ai-has-written", outsider = "example.tools";
  const targets = ["hikoo.path-of-ai", "hikoo.gate-of-ai", "hikoo.hand-of-ai", "hikoo.library-of-ai", "hikoo.echoes-of-ai"];
  const ids = [secretary, outsider, ...targets], adapterPackages = ids.map(id => join(root, id));
  const savedDoc = { specVersion: "1", upstreamUrl: "https://api.example.com/v1", protocol: "openai-chat" };
  const savedDigest = gatewayDestinationDigest(validateGateway("gw-1", savedDoc));
  const gateCode = `const nf = () => Object.assign(new Error("missing"), { code: "NOT_FOUND", [Symbol.for("vortex-of-ai.error")]: true });
    return ctx => ({ methods: { forward: p => ctx.host.callCapability("hikoo.core", "secretary.delegate", p), ownUi: (_, c) => c,
      "gateways.get": p => p.id === "gw-1" ? { id: "gw-1", entryKind: "provider", diskDigest: ${JSON.stringify(savedDigest)} } : (() => { throw nf(); })(),
      "gateways.test": p => p.id, "gateways.listModels": p => p.id, "gateways.save": p => p.id } });`;
  const activate = 'ctx => ({ methods: { forward: p => ctx.host.callCapability("hikoo.core", "secretary.delegate", p), ownUi: (_, c) => c } })';
  for (const id of ids)
    await writePluginFixture(join(root, id), { id, privileges: id === secretary ? [] : id === "hikoo.gate-of-ai" ? ["gateway"] : ["groups"] },
      id === "hikoo.gate-of-ai" ? `(() => { ${gateCode} })()` : activate);
  await start({ adapterPackages });
  let control = await connect("control");
  const request = (target: string, method: string, extra = {}) => control.call("vortex.core", "secretary.delegate", { target, method, ...extra });
  const forbid = (call: Promise<unknown>) => assert.rejects(call, { code: "FORBIDDEN" });
  const list = { target: "host", method: "plugins.list" };
  await forbid((await connect("cli", "secretary-test")).call("vortex.core", "secretary.delegate", list));
  for (const id of [secretary, outsider]) await forbid(control.call(id, "forward", list));
  assert.equal(isUiCoreMethod("secretary.delegate"), false);
  for (const callerKind of ["ui", "member"] as const) assert.throws(() =>
    assertCorePolicy("secretary.delegate", { callerKind, callerId: secretary }, { isOfficial: () => true, hasPrivilege: () => true }), { code: "FORBIDDEN" });
  for (const pluginId of [secretary, "vortex.core", "vortex.chase", outsider, "vortex.adapter.codex", "hikoo.channels.telegram"])
    await forbid(request("plugin", "ownUi", { pluginId }));
  const official = generateKeyPairSync("ed25519");
  await start({ adapterPackages, officialKey: official.publicKey.export({ format: "pem", type: "spki" }).toString() }, 20);
  control = await connect("control");
  await control.installPlugin(await packRelease(root, secretary, "1.0.1", official.privateKey, undefined, activate, ["groups"]));
  assert.deepEqual(await control.call(secretary, "forward", list), await control.listPlugins());
  for (const pluginId of targets)
    assert.deepEqual(await control.call(secretary, "forward", { target: "plugin", method: "ownUi", pluginId }), { callerKind: "host", callerId: "secretary-delegate" });
  await forbid(control.call("hikoo.gate-of-ai", "forward", list));
  for (const method of ["gateways.secret.reveal", "gateway.network.nodes.revealSecret", "gateway.issueEndpoint", "gateway.revokeEndpoint", "ui.mcp.secrets.read", "channels.secret.reveal"])
    await forbid(request("plugin", method, { pluginId: "hikoo.gate-of-ai" }));
  await forbid(request("plugin", "market.identities.apply", { pluginId: "hikoo.path-of-ai" }));
  assert.equal(await request("plugin", "gateways.test", { pluginId: "hikoo.gate-of-ai", params: { id: "gw-1", document: { ...savedDoc, name: "Renamed" } } }), "gw-1");
  assert.equal(await request("plugin", "gateways.save", { pluginId: "hikoo.gate-of-ai", params: { id: "gw-new", document: { ...savedDoc, upstreamUrl: "https://new.example.com/v1" } } }), "gw-new");
  for (const [method, patch] of [["gateways.test", { upstreamUrl: "https://evil.example.com/v1" }],
    ["gateways.listModels", { proxy: { mode: "custom", url: "http://proxy.example.com:8080" } }],
    ["gateways.save", { upstreamUrl: "https://evil.example.com/v1" }]] as const)
    await assert.rejects(request("plugin", method, { pluginId: "hikoo.gate-of-ai", params: { id: "gw-1", document: { ...savedDoc, ...patch } } }), { code: "FAILED_PRECONDITION" });
  for (const method of ["secretary.delegate", "secrets.readOwn", "mcp.secrets.read", "network.nodes.revealSecret", "gateway.readAuthorized", "gateway.commit", "gateway.authorizeSubscription", "harness.confirm", "terminal.future", "sessions.openTui", "constructor"])
    await forbid(request("core", method));
  await forbid(control.call(secretary, "forward", { target: "core", method: "harnesses.save", params: { confirm: true } }));
  const entryPath = join(root, "delegated-entry");
  await writeFile(entryPath, "fixture\n", { mode: 0o755 });
  const draft = await control.call(secretary, "forward", { target: "core", method: "harnesses.save",
    params: { targetId: "fixture-cli", entryPath } }) as { granted: boolean; approvalState: string };
  assert.deepEqual([draft.granted, draft.approvalState], [false, "pending"]);
  assert.deepEqual(await request("core", "resources.list"), await control.call("vortex.core", "resources.list", {}));
  assert.deepEqual(await request("core", "harnessAccounts.list"), { accounts: [] });
  for (const method of ["create", "update", "remove", "auth.status", "auth.start", "auth.cancel", "auth.logout"])
    await forbid(request("core", "harnessAccounts." + method));
  for (const method of ["plugins.trust", "plugins.untrust", "plugins.install", "plugins.uninstall", "daemon.shutdown"])
    await forbid(request("host", method));
  await forbid(request("host", "plugins.setEnabled", { params: { id: secretary, enabled: false } }));
  await forbid(request("host", "plugins.installBundled", { params: { id: secretary } }));
  const dir = join(root, "shipped"), id = "hikoo.channel-telegram";
  await packRelease(dir, id, "1.0.0", official.privateKey);
  await control.request("plugins.preinstallBundled", { dir });
  await control.call(secretary, "forward", { target: "host", method: "plugins.installBundled", params: { id } });
  assert.equal(await control.call(id, "probe", {}), "1.0.0");
  for (const [target, method, extra] of [["unknown", "plugins.list"], ["host", " "], ["plugin", "ownUi"],
    ["plugin", "ownUi", { pluginId: "" }], ["host", "plugins.list", { params: [] }], ["host", "autostart.set", { params: { enabled: 1 } }]] as const)
    await assert.rejects(request(target, method, extra), { code: "INVALID_ARGUMENT" });
  const unavailable = { supported: false, enabled: false };
  assert.deepEqual(await request("host", "autostart.get"), unavailable);
  const feedback = { category: "bug", description: "A detailed product feedback example", idempotencyKey: "approved-fixture-request" };
  const submit = () => request("host", "feedback.submit", { params: feedback });
  await assert.rejects(submit(), { code: "UNAVAILABLE" });
  const shell = await connect("shell"), events: unknown[] = [];
  shell.onEvent((topic, payload, owner) => { if (topic === HOST_PREFERENCES_CHANGED_EVENT) events.push({ payload, owner }); });
  assert.deepEqual(await request("host", "autostart.get"), unavailable);
  const submitFeedback: RpcHandler = p => {
    assert.deepEqual(p, feedback);
    return { ok: true, ticket_no: "FB-fixture" };
  };
  const offFeedback = shell.onRequest("shell.feedback.submit", submitFeedback);
  const standalone = await connect("shell", undefined, true);
  for (const skip of [notFound, notSupported]) {
    const offSkip = standalone.onRequest("shell.feedback.submit", () => { throw skip("No feedback window."); });
    assert.deepEqual(await submit(), { ok: true, ticket_no: "FB-fixture" });
    offSkip();
  }
  await forbid(control.call("hikoo.gate-of-ai", "forward", { target: "host", method: "feedback.submit", params: feedback }));
  assert.deepEqual(await control.call(secretary, "forward", { target: "host", method: "feedback.submit", params: feedback }),
    { ok: true, ticket_no: "FB-fixture" });
  offFeedback();
  await assert.rejects(submit(), { code: "UNAVAILABLE" });
  let enabled = false;
  shell.onRequest("shell.autostart.get", () => ({ supported: true, enabled }));
  shell.onRequest("shell.autostart.set", p => { enabled = p.enabled === true; return { supported: true, enabled }; });
  assert.deepEqual(await request("host", "autostart.set", { params: { enabled: true } }), { supported: true, enabled: true });
  assert.deepEqual(await request("host", "autostart.get"), { supported: true, enabled: true });
  const file = join(home, "desktop", "ui-preferences.json"), update = { target: "host", method: "preferences.update", params: { theme: "night" } };
  setTestEnv(t, "LC_ALL", "zh_TW.UTF-8");
  const snapshot = (defaultLocale?: string) => request("host", "preferences.get", { params: { withSavedFile: true, defaultLocale } }) as
    Promise<{ hasSavedFile: boolean; preferences: { locale: string } }>;
  const unsaved = await snapshot("en");
  assert.deepEqual([unsaved.hasSavedFile, unsaved.preferences.locale], [false, "en"]);
  assert.equal((await snapshot()).preferences.locale, "zh-CN");
  const updated = await shell.call("vortex.core", "secretary.delegate", update);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), updated);
  await shell.call("vortex.core", "secretary.delegate", update);
  assert.deepEqual(events, [{ payload: updated, owner: undefined }]);
  const savedLocale = (await snapshot()).preferences.locale;
  const savedSnapshot = await snapshot(savedLocale === "en" ? "zh-CN" : "en");
  assert.deepEqual([savedSnapshot.hasSavedFile, savedSnapshot.preferences.locale], [true, savedLocale]);
  await writeFile(file, JSON.stringify({ theme: "system" }));
  assert.equal((await request("host", "preferences.get") as { theme: string }).theme, "system");
  const path = join(await realpath(dirname(home)), "workspaces");
  const setDir = (value: unknown) => shell.call("vortex.core", "secretary.delegate", {
    target: "host", method: "preferences.update", params: { defaultWorkspacesDir: value },
  });
  await setDir(path);
  const saved = await readFile(file, "utf8"), broadcasts = events.length;
  await assert.rejects(setDir(home), {
    code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason: "protected_path" },
  });
  assert.equal(await readFile(file, "utf8"), saved);
  assert.equal(events.length, broadcasts);
  assert.equal(JSON.parse(saved).defaultWorkspacesDir, path);
  await setDir("");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, "utf8")), "defaultWorkspacesDir"), false);
});
