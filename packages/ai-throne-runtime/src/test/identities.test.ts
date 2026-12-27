import * as assert from "node:assert/strict";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { failedPrecondition, type AdapterCapabilitySummary, type CoreIdentityDocumentItem, type HarnessDefaults, type HarnessInstallation,
  type IdentitiesListResult, type QuotaGetResult } from "@hikoo-core/ai-law-contracts";
import { harnessNativeLinksPath, readResource, readUserTagsFile, removeResource, writeResource, type IdentitiesCatalogResult } from "@hikoo-core/ai-scroll-spec";
import { writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { adapterMethods } from "@hikoo-core/ai-tide-core/adapter";
import { Harnesses } from "../harnesses.js";
import { sandbox, writePluginFixture } from "./daemon-fixture.js";
import { bridgeAdapter, setupSessions, written } from "./session-fixture.js";

test("pending market identities can be edited, but require a Harness for routing and derivation", async t => {
  const { core, home, runtime } = await setupSessions(t);
  const id = "downloaded";
  const marketRecommendations = { harness: "fixture", model: "recommended-model" };
  const save = (document: Record<string, unknown>, create = false) =>
    core<CoreIdentityDocumentItem>("identities.save", { id, document: { specVersion: "1", ...document }, create });
  const saved = await save({ model: "recommended-model", marketRecommendations: { ...marketRecommendations, permissionMode: "full-access" } }, true);
  assert.equal(saved.pendingSetup, true);
  assert.deepEqual(saved.marketRecommendations, marketRecommendations);
  assert.equal(saved.permissionMode, undefined);

  const sources = async () => (await core<{ sources: { id: string }[] }>("identities.deriveCatalog", {})).sources;
  assert.ok(!(await sources()).some(source => source.id === id));
  await writeResource(home, "identity", id, { permissionMode: "read-only", marketRecommendations: { ...marketRecommendations, permissionMode: "full-access" } });
  assert.equal((await core<CoreIdentityDocumentItem>("identities.get", { identity: id })).permissionMode, "read-only");
  let failMigration = true, calls = 0;
  runtime.registerModule({
    manifest: { id: written.callerId, name: "Groups", manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "capability" },
    activate: () => ({ methods: { "groups.pinLegacyIdentityPermission": async (params, caller) => {
      calls++;
      assert.deepEqual(params, { identityId: id });
      assert.deepEqual(caller, { callerKind: "host", callerId: "vortex.core" });
      assert.equal((await readResource(home, "identity", id)).document.permissionMode, "read-only");
      if (failMigration) throw failedPrecondition("Permission migration was interrupted.");
    } } }),
  });
  await assert.rejects(save({ name: "Uncommitted", harness: "" }), /Permission migration was interrupted/);
  assert.equal((await readResource(home, "identity", id)).document.permissionMode, "read-only");
  failMigration = false;
  const edited = await save({ name: "Renamed", model: "recommended-model", harness: "" });
  assert.equal(calls, 2);
  assert.equal(edited.name, "Renamed");
  assert.equal(edited.pendingSetup, true);
  assert.equal(Object.hasOwn(edited.document, "harness"), false);
  assert.deepEqual(edited.marketRecommendations, marketRecommendations);
  assert.deepEqual(edited.document.marketRecommendations, marketRecommendations);
  assert.ok(!Object.hasOwn(edited.document, "permissionMode"));
  for (const route of [{ gateway: "preset" }, { accountId: "work" }, { accountPool: true }]) {
    await assert.rejects(save(route), { code: "FAILED_PRECONDITION", details: { code: "HARNESS_UNCONFIGURED" } });
  }
  const copied = await core<CoreIdentityDocumentItem>("identities.copy", { identity: id, newId: "local-copy" });
  assert.equal(copied.pendingSetup, true);
  assert.equal(Object.hasOwn(copied.document, "marketRecommendations"), false);

  const configured = await save({ harness: "local", model: "recommended-model" });
  assert.equal(configured.pendingSetup, false);
  assert.deepEqual(configured.marketRecommendations, marketRecommendations);
  assert.ok((await sources()).some(source => source.id === id));
  assert.equal((await save({ harness: "" })).pendingSetup, true);
});

test("identity catalogs report explicit launch capabilities and the adapter quota tier", async t => {
  const { adapter, core } = await setupSessions(t);
  Object.assign(adapter, { readQuotaOffline: async () => null });
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: false, openDesktop: true, openDesktopDirectory: false, quotaMode: "manual-online" });
  const catalog = await core<IdentitiesCatalogResult>("identities.catalog", {});
  const { openTui, tuiResume, openDesktop, openDesktopDirectory, quotaMode, supportsOfflineQuota } = catalog.adapterCapabilities![adapter.targetId];
  assert.deepEqual({ openTui, tuiResume, openDesktop, openDesktopDirectory, quotaMode, supportsOfflineQuota },
    { openTui: true, tuiResume: false, openDesktop: true, openDesktopDirectory: false, quotaMode: "manual-online", supportsOfflineQuota: true });
});

test("deriveCatalog only adds nativeExtensions for an isolated Harness", async t => {
  const { home, entryPath, adapter, core } = await setupSessions(t);
  const registration = { entryPath, targetId: adapter.targetId };
  await writeResource(home, "harness", "isolated", { ...registration, id: "isolated", nativeExtensions: false });
  await writeResource(home, "harness", "explicit-native", { ...registration, id: "explicit-native", nativeExtensions: true });

  const { harnesses } = await core<{ harnesses: Array<{ id: string; nativeExtensions?: boolean }> }>("identities.deriveCatalog", {});
  const byId = new Map(harnesses.map(harness => [harness.id, harness]));
  const isolated = byId.get("isolated");
  const native = byId.get("explicit-native");
  const legacy = byId.get("local");
  assert.ok(isolated && native && legacy);
  assert.deepEqual(
    [isolated, native, legacy].map(harness => [Object.hasOwn(harness, "nativeExtensions"), harness.nativeExtensions]),
    [[true, false], [false, undefined], [false, undefined]],
  );
});

test("identity save inspects only its bound Harness and projects the same identity as get", async t => {
  const { adapter, core, home, root } = await setupSessions(t);
  const otherEntry = join(root, "other-engine");
  await writeFile(otherEntry, "Other Harness", { mode: 0o755 });
  await writeResource(home, "harness", "other", { id: "other", targetId: adapter.targetId, entryPath: otherEntry });
  await writeResource(home, "identity", "daily", { harness: "local" });
  await writeResource(home, "identity", "unrelated", { harness: "other" });
  const inspect = t.mock.method(Harnesses.prototype, "inspect");

  type Result = CoreIdentityDocumentItem & { adapterCapabilities: Record<string, AdapterCapabilitySummary>;
    harnessCapabilities: Record<string, AdapterCapabilitySummary> };
  const saved = await core<Result>("identities.save", { id: "daily", userTags: ["work"],
    document: { specVersion: "1", harness: "local", name: "Edited", model: "fixture", tools: [{ kind: "skill", id: "missing" }] } });
  assert.deepEqual(inspect.mock.calls.map(({ arguments: [harness] }) => harness.id), ["local"]);
  const read = await core<Result>("identities.get", { identity: "daily" });
  const { harnessCapabilities: savedCapabilities, ...savedIdentity } = saved;
  const { harnessCapabilities: allCapabilities, ...readIdentity } = read;
  assert.deepEqual(savedIdentity, readIdentity);
  assert.deepEqual(Object.keys(allCapabilities).sort(), ["local", "other"]);
  assert.deepEqual(savedCapabilities, { local: allCapabilities.local });
});

test("W8-13 standalone catalogs only advertise inline tools when the caller can read and save them", async t => {
  const { root, start, connect } = await sandbox(t);
  const ui = { entry: "ui/index.html", modes: ["standalone" as const] };
  const hand = "hikoo.hand-of-ai", path = "hikoo.path-of-ai";
  const standalone = ["hikoo.gate-of-ai", "hikoo.library-of-ai", "hikoo.echoes-of-ai"];
  for (const id of standalone) await writePluginFixture(join(root, id), { id, privileges: ["harness"], ui }, "() => ({})");
  await writePluginFixture(join(root, path), { id: path, privileges: ["identity-auth"], ui }, "() => ({})");
  await writePluginFixture(join(root, hand), { id: hand, privileges: ["tooling"], ui,
    capabilities: [{ name: "tooling", version: 2, methods: ["core.tool.get", "core.tool.save"] }] }, "() => ({})");
  await start({ adapterPackages: [...standalone, path, hand].map(id => join(root, id)) });
  const shell = await connect("shell");
  const call = (callerId: string, method: string) => shell.call("vortex.core", method, {},
    { callerKind: "ui", callerId, expectedPluginVersion: "1.0.0", windowKind: "standalone" });
  assert.equal((await call(path, "identities.catalog") as IdentitiesCatalogResult).toolingConfigAvailable, true);
  for (const id of standalone) {
    await assert.rejects(call(id, "identities.tool.get"), { code: "FORBIDDEN" });
    await assert.rejects(call(id, "identities.tool.save"), { code: "FORBIDDEN" });
    assert.equal((await call(id, "identities.catalog") as IdentitiesCatalogResult).toolingConfigAvailable, false, id);
  }
});

test("inline identity tools require an official provider and refresh catalog secret counts on save", { timeout: 8_000 }, async t => {
  const { home, root, start, connect } = await sandbox(t);
  const id = "fixture-mcp", hand = "hikoo.hand-of-ai", path = "hikoo.path-of-ai";
  const community = "example.tooling", harness = "hikoo.library-of-ai";
  const ui = { entry: "ui/index.html" };
  const legacy = join(root, "legacy-tooling"), current = join(root, "current-tooling");
  const tooling = { name: "tooling", version: 2, methods: ["core.tool.get", "core.tool.save"] };
  await writePluginFixture(legacy, { id: hand, privileges: ["tooling"], capabilities: [{ ...tooling, methods: ["tooling.resolve"] }] }, "() => ({})");
  await writePluginFixture(join(root, community), { id: community, privileges: ["tooling"], capabilities: [tooling], ui }, "() => ({})");
  await writePluginFixture(join(root, path), { id: path, privileges: ["identity-auth"], ui },
    'ctx => ({ methods: { forward: p => ctx.host.callCapability("hikoo.core", p.method, p.params) } })');
  await writePluginFixture(join(root, harness), { id: harness, privileges: ["harness"], ui }, "() => ({})");
  await writePluginFixture(current, { id: hand, privileges: ["tooling"], capabilities: [tooling], ui }, `ctx => ({ methods: {
    "core.tool.get": (p, caller) => {
      if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.core") throw new Error("Missing Core caller.");
      return { ...p, name: "Fixture MCP" };
    },
    "core.tool.save": async ({ kind, id, secretValues }, caller) => {
      if (caller?.callerKind !== "plugin" || caller.callerId !== "vortex.core") throw new Error("Missing Core caller.");
      await ctx.host.callCapability("hikoo.core", "mcp.secrets.set", { mcpId: id, key: "TOKEN", value: secretValues.TOKEN });
      return { kind, id };
    },
  } })`);
  const tool = { kind: "mcp", id };
  const save = { ...tool, name: "Fixture MCP", transport: "stdio", command: "fixture", secretValues: { TOKEN: "vault-only-fixture" } };
  await writeResource(home, "mcp", id, { name: save.name, command: save.command,
    env: { REGION: "local", TOKEN: { $secret: `mcp/${id}/TOKEN` } } });

  const otherPackages = [community, path, harness].map(plugin => join(root, plugin));
  await start({ adapterPackages: [legacy, ...otherPackages] });
  let host = await connect("control");
  const core = (method: string, params: Record<string, unknown> = {}) => host.call("vortex.core", method, params);
  const catalog = () => core("identities.catalog") as Promise<IdentitiesCatalogResult>;
  assert.equal((await catalog()).toolingConfigAvailable, false);
  for (const [method, params] of [["identities.tool.get", tool], ["identities.tool.save", save]] as const) {
    await assert.rejects(core(method, params), { code: "FAILED_PRECONDITION", details: { code: "TOOLING_PROVIDER_UNAVAILABLE" } });
  }

  host.close();
  await start({ adapterPackages: [current, ...otherPackages] });
  host = await connect("control");
  const shell = await connect("shell"), cli = await connect("cli");
  const fromUi = (callerId: string, method: string, params: Record<string, unknown>) => shell.call("vortex.core", method, params,
    { callerKind: "ui", callerId, expectedPluginVersion: "1.0.0", windowKind: "embedded" });
  const currentCatalog = await catalog();
  assert.equal(currentCatalog.toolingConfigAvailable, true);
  assert.equal(currentCatalog.tools.find(row => row.id === id)?.missingSecretCount, 1);
  assert.deepEqual(await fromUi(path, "identities.tool.get", tool), { ...tool, name: save.name });
  assert.deepEqual(await fromUi(hand, "identities.tool.get", tool), { ...tool, name: save.name });
  const denied = { code: "FORBIDDEN" };
  for (const [action, params] of [["get", tool], ["save", save]] as const) {
    const method = "identities.tool." + action;
    await assert.rejects(fromUi(harness, method, params), denied);
    await assert.rejects(fromUi(community, method, params), denied);
    await assert.rejects(host.call(path, "forward", { method, params }), denied);
    await assert.rejects(cli.call("vortex.core", method, params), denied);
    await assert.rejects(core("secretary.delegate", { target: "core", method, params }),
      { ...denied, message: "Core method unavailable for secretary delegation." });
    await assert.rejects(core("secretary.delegate", { target: "plugin", pluginId: hand, method: "core.tool." + action, params }),
      { ...denied, message: "Plugin method unavailable for secretary delegation." });
  }
  const changes: unknown[] = [];
  const off = shell.onEvent((topic, payload) => { if (topic === "opendata.changed") changes.push(payload); });
  t.after(off);
  assert.deepEqual(await fromUi(path, "identities.tool.save", save), tool);
  assert.equal((await catalog()).tools.find(row => row.id === id)?.missingSecretCount, 0);
  assert.ok(changes.some(change => (change as { id?: string }).id === id));
});

test("Core forwards an inherited model's declared buckets only to native derived identities", async t => {
  const fixture = await setupSessions(t);
  const { adapter, core, home, entryPath } = fixture;
  adapter.capabilities.quotaBuckets = "model-family";
  Object.assign(adapter, { resolveModelQuotaBuckets: (model: string) => model === "gemini-4-neon" ? ["gemini"] : undefined });
  const remote = await bridgeAdapter(fixture, "example.quota-buckets", [...adapterMethods, "adapter.quota.resolveModelBuckets"]);
  assert.deepEqual(await remote.resolveModelQuotaBuckets?.("gemini-4-neon"), ["gemini"]);

  await writeResource(home, "harness", "local", { id: "local", targetId: adapter.targetId, entryPath, defaultModel: "gemini-4-neon" });
  await writeResource(home, "gateway", "external", { entryKind: "external", protocol: "openai-chat", endpoint: "https://example.invalid/v1" });
  await writeResource(home, "identity", "native", { harness: "local" });
  await writeResource(home, "identity", "custom", { harness: "local", model: "custom-lab-x1" });
  await writeResource(home, "identity", "routed", { harness: "local", model: "gemini-4-neon", gateway: "external" });

  assert.deepEqual(await core("harnesses.resolveModelQuotaBuckets", { targetId: adapter.targetId, model: "gemini-4-neon" }),
    { quotaBuckets: ["gemini"], quotaScopeBucket: "gemini" });
  for (const method of ["identities.list", "identities.catalog"]) {
    const { identities } = await core<IdentitiesListResult>(method, {});
    assert.deepEqual(identities.find(row => row.ref.identity === "native")?.quotaBuckets, ["gemini"]);
    assert.ok(identities.filter(row => row.ref.identity !== "native").every(row => row.quotaBuckets === undefined));
    assert.deepEqual(identities.map(row => [row.id, row.quotaScopeBucket]).sort(),
      [["custom", "other"], ["local", undefined], ["native", "gemini"], ["routed", undefined]]);
  }
  const [item, { sources }] = await Promise.all([
    core<CoreIdentityDocumentItem>("identities.get", { identity: "native" }),
    core<{ sources: Pick<CoreIdentityDocumentItem, "id" | "quotaBuckets" | "quotaScopeBucket">[] }>("identities.deriveCatalog", {}),
  ]);
  assert.deepEqual([item.quotaBuckets, sources.find(row => row.id === "native")?.quotaBuckets], [["gemini"], ["gemini"]]);
  assert.deepEqual([item.quotaScopeBucket, sources.find(row => row.id === "native")?.quotaScopeBucket], ["gemini", "gemini"]);
});

test("registered auto names distinguish installation paths without rewriting labels or approvals", async t => {
  const { home, root, start, connect } = await sandbox(t);
  const targetId = "codex-cli", entryPath = join(root, "codex"), adapterDir = join(root, "codex-adapter");
  await writePluginFixture(adapterDir, { id: "vortex.adapter.codex-name-test", kind: "harness-adapter" }, `() => ({ methods: {
    "adapter.info": () => ({ targetId: "codex-cli", displayName: "Codex", kind: "cli", cliVersionRange: "1.x",
      loginSharing: "relogin", capabilities: { openTui: true } }),
  } })`);
  const desktopPath = join(root, "Codex.app", "Contents", "MacOS", "codex");
  await mkdir(dirname(desktopPath), { recursive: true });
  await Promise.all([entryPath, desktopPath].map(path => writeFile(path, "Fixture", { mode: 0o755 })));
  const oldLabel = "Codex (Desktop / CLI)";
  for (const [id, path, label] of [["local", entryPath, oldLabel], ["desktop", desktopPath, oldLabel], ["custom", entryPath, "Daily coding"]]) {
    await writeResource(home, "harness", id, { id, targetId, entryPath: path, label });
  }
  const options = { adapterPackages: [adapterDir] };
  await start(options);
  let client = await connect("control");
  const core = <T>(method: string, params: Record<string, unknown> = {}) => client.call("vortex.core", method, params) as Promise<T>;
  const approvals = new Map<string, string>();
  for (const id of ["local", "desktop"]) {
    const { digest } = await core<{ digest: string }>("harness.preview", { harnessId: id });
    await core("harness.confirm", { harnessId: id, digest });
    approvals.set(id, digest);
  }
  const list = () => core<{ harnesses: { id: string; name: string; label: string; granted: boolean; digest: string }[] }>("harnesses.list");
  const { harnesses } = await list();
  const cli = harnesses.find(row => row.id === "local")!, desktop = harnesses.find(row => row.id === "desktop")!;
  assert.match(cli.label, /^Codex CLI \(/);
  assert.equal(desktop.label, "Codex (Codex.app)");
  assert.equal(harnesses.find(row => row.id === "custom")?.name, "Daily coding");
  client.close();
  await start(options);
  client = await connect("control");
  const restarted = (await list()).harnesses;
  const catalog = await core<IdentitiesCatalogResult>("identities.catalog");
  const identities = await core<IdentitiesListResult>("identities.list");
  for (const { id, label } of [cli, desktop]) {
    const installation = restarted.find(row => row.id === id);
    assert.deepEqual([installation?.label, installation?.granted, installation?.digest], [label, true, approvals.get(id)]);
    assert.equal(catalog.harnesses.find(row => row.id === id)?.label, label);
    for (const result of [catalog, identities])
      assert.equal(result.identities.find(row => row.ref.harness === id)?.name, `${label} · 本机原生`);
    assert.equal((await readResource(home, "harness", id)).document.label, oldLabel);
  }

  const saved = await core<CoreIdentityDocumentItem>("identities.save", { id: "daily", create: true,
    document: { specVersion: "1", name: "Daily", harness: desktop.id } });
  const [read, bound] = await Promise.all([
    core<CoreIdentityDocumentItem>("identities.get", { identity: saved.id }),
    core<CoreIdentityDocumentItem>("identities.get", { harness: saved.harnessId }),
  ]);
  assert.deepEqual([saved.name, saved.harnessId], [read.name, desktop.id]);
  assert.equal(bound.name, `${desktop.label} · 本机原生`);
});

test("discovery and identity catalogs project capabilities by installation without probing unconfirmed paths", async t => {
  const { adapter, core, home, root, entryPath } = await setupSessions(t);
  const desktopPath = join(root, "daimon");
  await writeFile(desktopPath, "Fixture", { mode: 0o755 });
  const registration = { id: "desktop", targetId: adapter.targetId, entryPath: desktopPath };
  await writeResource(home, "harness", "desktop", registration);
  await writeResource(home, "gateway", "fixture-gateway", { entryKind: "external", protocol: "openai-chat", endpoint: "https://example.invalid/v1" });
  await writeResource(home, "identity", "old-route", { harness: "desktop", gateway: "fixture-gateway" });
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true, identityLogin: true,
    supportedModelProtocols: ["openai-chat"] });

  let appInstalled = true;
  let versionAvailable = true;
  const installation = (path: string): HarnessInstallation => ({
    targetId: adapter.targetId, kind: adapter.kind, entryPath: path, displayName: "Fixture",
    ...(path === desktopPath && !versionAvailable ? { version: null, available: false, reason: "VERSION_PROBE_TIMEOUT" }
      : { version: "1.2.3", available: true }),
    capabilities: path === desktopPath ? { openTui: false, openDesktop: appInstalled, openDesktopDirectory: false,
      identityLogin: false, supportedModelProtocols: [] }
      : { openDesktop: false },
  });
  const probe = t.mock.method(adapter, "probe", async (path: string) => installation(path));
  t.mock.method(adapter, "discover", async () => [installation(entryPath), installation(desktopPath)]);
  const catalog = () => core<IdentitiesCatalogResult>("identities.catalog", {});
  await catalog();
  assert.equal(probe.mock.callCount(), 0);

  type Projected = { harnessCapabilities: Record<string, AdapterCapabilitySummary> };
  const { digest } = await core<{ digest: string }>("harness.preview", { harnessId: "desktop" });
  await core("harness.confirm", { harnessId: "desktop", digest });
  const [full, deriveCatalog, get] = await Promise.all([catalog(), core<Projected>("identities.deriveCatalog", {}),
    core<Projected>("identities.get", { identity: "old-route" })]);
  const desktop = full.harnessCapabilities!.desktop;
  assert.equal(probe.mock.callCount(), 1);
  assert.deepEqual([desktop.openTui, desktop.tuiResume, desktop.openDesktop, desktop.openDesktopDirectory,
    desktop.identityLogin, desktop.supportedModelProtocols], [false, false, true, false, false, []]);
  assert.deepEqual(deriveCatalog.harnessCapabilities.desktop, desktop);
  assert.deepEqual(get.harnessCapabilities.desktop, desktop);
  assert.deepEqual(full.adapterCapabilities![adapter.targetId].supportedModelProtocols, ["openai-chat"]);
  assert.ok(full.identities.find(row => row.id === "old-route")?.issues?.some(issue => issue.code === "GATEWAY_PROTOCOL_INCOMPATIBLE"));
  const deriveDesktop = (route: Record<string, unknown>) => core("identities.derive", {
    id: "rejected", name: "Fixture", source: { kind: "harness", harnessId: "desktop" }, route,
  });
  const gatewayRoute = { mode: "gateway", gatewayId: "fixture-gateway" };
  const incompatibleGateway = { details: { code: "GATEWAY_PROTOCOL_INCOMPATIBLE" } };
  const saveIdentity = (id: string, document: Record<string, unknown>, create = false) =>
    core("identities.save", { id, create, document: { specVersion: "1", ...document } });
  await assert.rejects(deriveDesktop(gatewayRoute), incompatibleGateway);

  await core("harnessAccounts.create", { id: "fixture-account", targetId: adapter.targetId, label: "Fixture" });
  const routes = [
    [gatewayRoute, { gateway: "fixture-gateway" }, incompatibleGateway],
    [{ mode: "account", accountId: "fixture-account" }, { accountId: "fixture-account" }, { details: { code: "IDENTITY_LOGIN_UNSUPPORTED" } }],
    [{ mode: "account-pool" }, { accountPool: true }, { details: { code: "IDENTITY_LOGIN_UNSUPPORTED" } }],
  ] as const;
  for (const [route, document, error] of routes) {
    await assert.rejects(deriveDesktop(route), error);
    await assert.rejects(saveIdentity("rejected", { harness: "desktop", ...document }, true), error);
    await assert.rejects(readFile(join(home, "identities", "rejected.json")), { code: "ENOENT" });
  }
  await saveIdentity("working", { harness: "local", gateway: "fixture-gateway" }, true);
  await assert.rejects(saveIdentity("working", { harness: "desktop", gateway: "fixture-gateway" }), incompatibleGateway);
  assert.equal((await readResource(home, "identity", "working")).document.harness, "local");
  await saveIdentity("old-route", { harness: "desktop" });
  assert.equal((await readResource(home, "identity", "old-route")).document.gateway, undefined);

  appInstalled = false;
  versionAvailable = false;
  const { discovered } = await core<{ discovered: HarnessInstallation[] }>("harnesses.discover", {});
  assert.equal(new Set(discovered.map(row => row.displayName)).size, discovered.length);
  const { harnesses } = await core<{ harnesses: { id: string; capabilities: AdapterCapabilitySummary }[] }>("harnesses.list", {});
  const afterDiscovery = harnesses.find(row => row.id === "desktop")?.capabilities;
  assert.deepEqual([afterDiscovery?.openTui, afterDiscovery?.openDesktop, afterDiscovery?.identityLogin, afterDiscovery?.supportedModelProtocols],
    [false, false, false, []]);
  assert.equal(probe.mock.callCount(), 1);
  assert.deepEqual((await catalog()).harnessCapabilities?.desktop, afterDiscovery);
  await assert.rejects(deriveDesktop(gatewayRoute), incompatibleGateway);
  const afterProbe = await core<{ capabilities: AdapterCapabilitySummary }>("harnesses.save", registration);
  assert.deepEqual(afterProbe.capabilities, afterDiscovery);

  appInstalled = true;
  versionAvailable = true;
  const saved = await core<{ capabilities: AdapterCapabilitySummary }>("harnesses.save", registration);
  assert.equal(saved.capabilities.openDesktop, true);
  assert.equal(saved.capabilities.identityLogin, false);
});

test("harness defaults persist, leave trust and quota intact, and never materialize in native children", async t => {
  const { home, entryPath, core, adapter, confirm } = await setupSessions(t);
  const registration = { id: "local", entryPath, targetId: adapter.targetId };
  type Description = HarnessDefaults & { name: string; granted: boolean; digest: string };
  const save = (patch: Record<string, unknown>) => core<Description>("harnesses.save", { ...registration, create: false, ...patch });
  await save({ label: "Local fixture" });
  await confirm();
  const before = await core<Description>("harness.preview", { harnessId: registration.id });
  Object.assign(adapter, { readQuotaOffline: async () => ({
    source: "adapter-query", state: "ok", remaining: 64, checkedAt: new Date().toISOString(),
  }) });
  const quotaRef = { scope: "harness", scopeId: registration.id };
  const quota = await core<QuotaGetResult>("quota.refresh", quotaRef);
  assert.equal(quota.snapshot?.remaining, 64);
  const saved = await save({ defaultModel: "  native-model  ", defaultReasoningEffort: "high" });
  assert.deepEqual([saved.name, saved.granted, saved.digest], ["Local fixture", true, before.digest]);
  assert.deepEqual([saved.defaultModel, saved.defaultReasoningEffort], ["native-model", "high"]);
  assert.deepEqual(await core("quota.get", quotaRef), quota);

  const base = await core<CoreIdentityDocumentItem>("identities.get", { harness: registration.id });
  assert.deepEqual([base.defaultModel, base.defaultReasoningEffort, base.model, base.reasoningEffort],
    ["native-model", "high", "native-model", "high"]);
  const catalog = await core<{ harnesses: HarnessDefaults[] }>("identities.deriveCatalog", {});
  assert.deepEqual([catalog.harnesses[0].defaultModel, catalog.harnesses[0].defaultReasoningEffort], ["native-model", "high"]);
  const childId = "native-child";
  await core("identities.derive", {
    source: { kind: "harness", harnessId: registration.id }, id: childId, name: "Native child",
  });
  const child = (await core<IdentitiesListResult>("identities.list", { includeDocument: true })).identities.find(row => row.id === childId)!;
  assert.deepEqual([child.model, child.reasoningEffort], ["native-model", "high"]);
  assert.equal(Object.hasOwn(child.document!, "model"), false);
  assert.equal(Object.hasOwn(child.document!, "reasoningEffort"), false);
  await core("identities.save", { id: childId, document: { ...child.document, name: "Edited child" } });

  const updated = await core<Description>("harnesses.save", { ...registration, id: undefined, defaultModel: "new-model" });
  assert.equal(updated.defaultReasoningEffort, "high");
  const current = await core<CoreIdentityDocumentItem>("identities.get", { identity: childId });
  assert.deepEqual([current.model, current.reasoningEffort], ["new-model", "high"]);
  assert.equal(Object.hasOwn(current.document, "model"), false);
  assert.equal(Object.hasOwn(current.document, "reasoningEffort"), false);

  await assert.rejects(save({ defaultModel: "line\nmodel" }), { code: "INVALID_ARGUMENT" });
  const cleared = await save({ defaultModel: null, defaultReasoningEffort: "" });
  assert.equal(cleared.granted, true);
  const { document } = await readResource(home, "harness", registration.id);
  for (const field of ["defaultModel", "defaultReasoningEffort"]) assert.equal(Object.hasOwn(document, field), false);
  assert.deepEqual(await core("quota.get", quotaRef), quota);
});

test("saving an existing harness by entry merges options and tags, including omitted and cleared fields", async t => {
  const { home, entryPath, core, adapter } = await setupSessions(t);
  const registration = { entryPath, targetId: adapter.targetId };
  type Entry = HarnessDefaults & {
    id: string; label?: string; nativeExtensions: boolean; shareNativeAssets: boolean; userTags: string[]; quota: unknown;
  };
  const save = (patch: Record<string, unknown>) => core<Entry>("harnesses.save", { ...registration, ...patch });
  const list = async () => (await core<{ harnesses: Entry[] }>("harnesses.list", {})).harnesses[0];
  await save({ label: "Original", userTags: ["old"] });
  Object.assign(adapter, { readQuotaOffline: async () => ({
    source: "adapter-query", state: "ok", remaining: 64, checkedAt: new Date().toISOString(),
  }) });
  const quota = await core<QuotaGetResult>("quota.refresh", { scope: "harness", scopeId: "local" });
  assert.equal(quota.snapshot?.remaining, 64);

  const edited = await save({ label: " Renamed ", nativeExtensions: false, shareNativeAssets: false,
    defaultModel: "native-model", defaultReasoningEffort: "high", userTags: [" local ", "local"] });
  assert.deepEqual([edited.id, edited.label, edited.nativeExtensions, edited.shareNativeAssets, edited.defaultModel,
    edited.defaultReasoningEffort, edited.userTags, edited.quota], ["local", "Renamed", false, false, "native-model", "high", ["local"], null]);
  assert.deepEqual((await list()).userTags, ["local"]);
  assert.equal((await readResource(home, "harness", "local")).document.label, "Renamed");

  await assert.rejects(save({ label: "Invalid edit", userTags: ["bad\ntag"] }), { code: "INVALID_ARGUMENT" });
  const unchanged = await save({});
  assert.deepEqual([unchanged.label, unchanged.userTags], ["Renamed", ["local"]]);
  const cleared = await save({ label: " ", userTags: [] });
  assert.deepEqual([cleared.label, cleared.userTags, cleared.defaultModel], [undefined, [], "native-model"]);
  assert.deepEqual((await list()).userTags, []);
});

test("identity derivation and editing persist or clear context windows and report adapter support", async t => {
  const { home, adapter, core } = await setupSessions(t);
  adapter.capabilities.contextWindowOverride = true;
  const input = { source: { kind: "harness", harnessId: "local" }, id: "context", name: "Context" };
  await assert.rejects(core("identities.derive", { ...input, contextWindowTokens: Number.MAX_SAFE_INTEGER + 1 }), { code: "INVALID_ARGUMENT" });
  const derived = await core<CoreIdentityDocumentItem>("identities.derive", { ...input, contextWindowTokens: 512_000 });
  assert.equal(derived.contextWindowTokens, 512_000);
  const catalog = await core<IdentitiesCatalogResult>("identities.catalog", {});
  const identity = catalog.identities.find(({ id }) => id === input.id)!;
  assert.equal(catalog.adapterCapabilities?.[adapter.targetId].contextWindowOverride, true);
  assert.deepEqual([identity.contextWindowTokens, identity.document.contextWindowTokens], [512_000, 512_000]);

  const { contextWindowTokens: _remove, ...document } = identity.document;
  const saved = await core<CoreIdentityDocumentItem>("identities.save", { id: input.id, document });
  assert.equal(saved.contextWindowTokens, undefined);
  assert.equal(Object.hasOwn((await readResource(home, "identity", input.id)).document, "contextWindowTokens"), false);
});

test("core identity RPCs share the catalog and preserve data through concurrent edits and rollback", async t => {
  const { home, root, start, connect } = await sandbox(t);
  const adapter = join(root, "adapter");
  await writePluginFixture(adapter, { id: "vortex.adapter.identities-test", name: "Fixture", kind: "harness-adapter" }, `() => ({ methods: {
    "adapter.info": () => ({ targetId: "fixture", displayName: "Fixture", kind: "cli",
      cliVersionRange: "1.x", loginSharing: "relogin",
      capabilities: { supportedModelProtocols: ["openai-chat"], modelOverride: true, dispatchOnly: true, reasoningEfforts: ["low", "high"],
        permissionModes: ["read-only", "full-access"] } }),
  } })`);
  for (const [id, name, label] of [["engine", "Engine", "Local engine"], ["plain", "Plain engine"]])
    await writeResource(home, "harness", id, { id, name, label, targetId: "fixture", entryPath: process.execPath });
  await writeResource(home, "gateway", "chat", {
    name: "Chat gateway", entryKind: "external", protocol: "anthropic-messages", endpoint: "https://example.invalid/v1",
  });
  await writeResource(home, "gateway", "bridged", {
    name: "Bridged provider", protocol: "anthropic-messages", upstreamUrl: "https://example.invalid/v1", defaultModel: "claude-sonnet",
  });
  await writeResource(home, "mcp", "tool", { name: "Tool", command: process.execPath });
  const provenance = {
    marketId: "official", resourceKind: "identity-template", upstreamId: "model", upstreamPath: "identity-templates/model.json",
    baseVersion: "1.0.0", baseFingerprint: "a".repeat(64), forkedAt: new Date().toISOString(), marketCategories: ["研发"],
  };
  await writeResource(home, "identity", "fork", {
    name: "Fork", harness: "engine", gateway: "chat", login: "identity", model: "local-model", reasoningEffort: "high",
    tools: [{ kind: "mcp", id: "tool" }], systemPrompt: "Local prompt",
    categories: ["旧货架"], tags: ["Legacy tag"], "x-hikoo-market": provenance,
  });
  await writeResource(home, "identity", "native", { harness: "engine", accountId: "work", tags: ["旧标签"], categories: ["旧分类", "旧标签"],
    tools: [{ kind: "mcp", id: "missing" }] });
  await writeResource(home, "identity", "legacy-market", {
    harness: "engine", category: "历史货架", "x-hikoo-market": { ...provenance, upstreamPath: "../model.json" },
  });
  await writeFile(join(home, "identities", "broken.json"), "{");
  await writeJsonAtomic(join(home, "user-tags.json"), { specVersion: "1",
    categories: { "harness:engine": ["默认分类"], "identity:fork": ["独立归类"] },
    items: { "identity:fork": ["私签"], "harness:engine": ["默认私签"] },
  });

  await start({ adapterPackages: [adapter] });
  const host = await connect("control");
  const list = (params = {}) => host.callCapability("hikoo.core", "identities.list", params, "vortex.core") as Promise<IdentitiesListResult>;
  const result = await list();
  const byId = (id: string) => result.identities.find(item => item.id === id)!;
  const engine = byId("engine"), fork = byId("fork"), native = byId("native"), legacy = byId("legacy-market");
  assert.deepEqual(engine.ref, { harness: "engine" });
  assert.deepEqual([engine.default, engine.isNativeDefault, engine.nativeExtensions], [true, true, true]);
  assert.equal(engine.name, "Local engine · 本机原生");
  assert.equal(byId("plain").name, "Plain engine · 本机原生");
  assert.deepEqual(engine.userTags, ["默认私签", "默认分类"]);
  assert.deepEqual([fork.fromMarket, fork.marketCategories, fork.userTags], [true, ["旧货架"], ["私签", "独立归类"]]);
  assert.deepEqual([legacy.fromMarket, legacy.userTags, legacy.marketCategories], [true, [], ["历史货架"]]);
  const tagStore = await readUserTagsFile(home);
  assert.deepEqual([native.userTags, native.marketCategories, tagStore.items["identity:native"], tagStore.categories?.["identity:native"]],
    [["旧标签", "旧分类"], [], ["旧标签"], ["旧分类", "旧标签"]]);
  assert.deepEqual([fork.harnessId, fork.targetId, fork.gateway, fork.gatewayName, fork.model, fork.reasoningEffort],
    ["engine", "fixture", "chat", "Chat gateway", "local-model", "high"]);
  assert.deepEqual(fork.issues.map(issue => issue.code), ["GATEWAY_PROTOCOL_INCOMPATIBLE"]);
  assert.deepEqual(native.issues.map(issue => issue.code), ["TOOL_NOT_FOUND", "IDENTITY_LOGIN_UNSUPPORTED"]);
  assert.equal(native.accountId, "work");
  assert.ok(result.issues.some(issue => issue.kind === "identity" && issue.file.endsWith("broken.json")));
  for (const field of ["document", "systemPrompt", "resolvedTools"]) assert.equal(Object.hasOwn(fork, field), false);

  const custom = await list({ includeDefault: false, includeDocument: true, includeSystemPrompt: true, includeResolvedTools: true });
  assert.ok(custom.identities.every(item => !item.default));
  const detailed = custom.identities.find(item => item.id === "fork")!;
  assert.deepEqual([detailed.document?.categories, Object.hasOwn(detailed.document!, "login")], [["旧货架"], false]);
  assert.equal(detailed.systemPrompt, "Local prompt");
  assert.deepEqual(detailed.resolvedTools?.map(({ kind, id, sources }) => ({ kind, id, sources })),
    [{ kind: "mcp", id: "tool", sources: ["mcp:tool"] }]);
  const defaults = await list({ includeDocument: true });
  assert.deepEqual(defaults.identities.find(item => item.default && item.id === "engine")?.document, { specVersion: "1", harness: "engine" });
  const catalog = await host.call("vortex.core", "identities.catalog", {}) as IdentitiesCatalogResult;
  assert.deepEqual(catalog.identities, defaults.identities);
  assert.deepEqual([catalog.harnesses, catalog.tools, catalog.gateways].map(rows => rows.map(row => row.id)), [["engine", "plain"], ["tool"], ["bridged", "chat"]]);
  assert.deepEqual(catalog.gateways.find(g => g.id === "bridged")?.protocols, ["openai-chat", "openai-responses", "anthropic-messages"]);
  assert.deepEqual(catalog.gateways.find(g => g.id === "chat")?.protocols, ["anthropic-messages"]);
  assert.deepEqual(catalog.adapterCapabilities?.fixture, {
    supportedModelProtocols: ["openai-chat"], modelOverride: true, dispatchOnly: true, reasoningEfforts: ["low", "high"],
    permissionModes: ["read-only", "full-access"], supportsOfflineQuota: false,
  });
  for (const field of ["includeDefault", "includeDocument", "includeResolvedTools", "includeSystemPrompt"])
    await assert.rejects(list({ [field]: "true" }), { code: "INVALID_ARGUMENT" });

  const base = { specVersion: "1", harness: "engine" };
  await writeResource(home, "combination", "review", { name: "Review", items: [] });
  await writeResource(home, "identity", "source", { ...base, id: "source", login: "identity",
    permissionMode: "full-access", accountId: "work", avatar: "avatar://sample.png", "x-hikoo-market": true, categories: ["工程"] });
  await mkdir(join(home, "browsers", "source"), { recursive: true });
  await writeFile(join(home, "browsers", "source", "session"), "source profile");
  const second = await connect("control");
  const call = (method: string, params: Record<string, unknown>) => host.call("vortex.core", method, params);
  const derive = (id: string, fields = {}) => call("identities.derive", {
    source: { kind: "harness", harnessId: "engine" }, id, name: id, ...fields,
  });
  await derive("supported-effort", { reasoningEffort: "high" });
  await derive("unsupported-effort", { reasoningEffort: "extreme" });
  await derive("inherited-effort", { source: { kind: "identity", identityId: "fork" }, route: { mode: "native" } });
  await derive("bridged-derive", { route: { mode: "gateway", gatewayId: "bridged" } });
  assert.equal((await readResource(home, "identity", "bridged-derive")).document.model, "claude-sonnet");
  for (const [id, effort] of [["supported-effort", "high"], ["unsupported-effort", undefined], ["inherited-effort", "high"]] as const)
    assert.equal((await readResource(home, "identity", id)).document.reasoningEffort, effort);
  await assert.rejects(derive("invalid-permission", { permissionMode: "full-access" }), { code: "INVALID_ARGUMENT" });
  const save = (id: string, document: Record<string, unknown>, create?: true) =>
    call("identities.save", { id, document: { ...base, ...document }, ...(create && { create }) }) as Promise<CoreIdentityDocumentItem>;
  await call("identities.userTags.set", { identity: "source", userTags: [" 私签 "] });
  const copy = (client: typeof host, newId: string, combinationId = "review") =>
    client.call("vortex.core", "identities.copy", { identity: "source", newId, combinationId });
  await assert.rejects(copy(host, "new", "missing"), { code: "NOT_FOUND" });
  await assert.rejects(readFile(join(home, "identities", "new.json")), { code: "ENOENT" });
  const concurrent = await Promise.allSettled([copy(host, "new"), copy(second, "new")]);
  const copied = concurrent.find(row => row.status === "fulfilled")?.value as CoreIdentityDocumentItem;
  assert.equal(concurrent.find(row => row.status === "rejected")?.reason?.code, "ALREADY_EXISTS");
  assert.deepEqual([copied.ref, copied.userTags, copied.document], [{ identity: "new" }, ["私签"],
    { ...base, id: "new", accountId: "work", avatar: "avatar://sample.png",
      tools: [{ kind: "combination", id: "review" }] }]);
  assert.equal(copied.permissionMode, undefined);
  const derived = await call("identities.derive", {
    id: "derived", name: "Derived", source: { kind: "identity", identityId: "source" }, route: { mode: "native" },
  }) as CoreIdentityDocumentItem;
  assert.equal(derived.permissionMode, undefined);
  assert.ok(!Object.hasOwn((await readResource(home, "identity", "derived")).document, "permissionMode"));
  const again = await call("identities.copy", { identity: "new", newId: "again", combinationId: "review" }) as CoreIdentityDocumentItem;
  assert.deepEqual(again.document.tools, copied.document.tools);
  assert.equal((await readResource(home, "identity", "source")).document.tools, undefined);
  await assert.rejects(readFile(join(home, "browsers", "new", "session")), { code: "ENOENT" });

  const edited = await save("source", { avatar: " ", permissionMode: "inherit" });
  assert.deepEqual([edited.document, edited.userTags, edited.marketCategories], [
    { ...base, id: "source", "x-hikoo-market": true, categories: ["工程"] }, ["私签"], ["工程"],
  ]);
  assert.ok(!Object.hasOwn((await readResource(home, "identity", "source")).document, "permissionMode"));
  await mkdir(join(home, "market"), { recursive: true });
  await writeJsonAtomic(join(home, "market", "installations.json"), { schemaVersion: 2, packages: {}, skillInstances: {}, mcpInstances: {}, templateInstances: {}, identityInstances: { "project-historian": { localId: "project-historian", marketId: "identity-templates/project-historian", base: { version: "1.0.0", commit: "f".repeat(40), content_sha256: "a".repeat(64) } } } });
  await writeJsonAtomic(join(home, "identities", "project-historian.json"), { ...base, id: "project-historian", name: "项目忆庭", categories: ["忆庭", "知识沉淀"], tags: ["决策记录", "交接"] });
  const h0 = await call("identities.get", { identity: "project-historian" }) as CoreIdentityDocumentItem, h1 = await save("project-historian", { ...h0.document, model: "gpt-6.2-sol" }), h2 = await save("project-historian", { id: "project-historian", name: "项目忆庭", model: "gpt-6.2-astra" });
  assert.deepEqual([h0.fromMarket, h0.marketCategories, h1.document.categories, h1.document.tags, h2.document.categories, h2.document.tags, h2.document.model], [true, ["忆庭", "知识沉淀"], ["忆庭", "知识沉淀"], ["决策记录", "交接"], ["忆庭", "知识沉淀"], ["决策记录", "交接"], "gpt-6.2-astra"]);
  await assert.rejects(save("invalid", { accountId: "work", gateway: "route" }, true), { code: "INVALID_ARGUMENT" });
  const created = await save("created", { avatar: " avatar://test.png ", permissionMode: "read-only", "x-hikoo-market": true }, true);
  assert.deepEqual([created.avatar, created.permissionMode, created.fromMarket], ["avatar://test.png", undefined, false]);
  await second.call("vortex.core", "identities.save", { id: "created", document: { ...created.document, model: "saved-by-second-window" } });
  const attach = () => call("identities.attachCombination", { identity: "created", combinationId: "review" }) as Promise<CoreIdentityDocumentItem>;
  for (let i = 0; i < 2; i++) {
    const { document } = await attach();
    assert.deepEqual([document.model, document.tools], ["saved-by-second-window", [{ kind: "combination", id: "review" }]]);
  }
  await removeResource(home, "combination", "review");
  const file = join(home, "identities", "created.json"), before = await readFile(file);
  await assert.rejects(attach(), { code: "NOT_FOUND" });
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(call("identities.remove", { harness: "engine" }), { code: "INVALID_ARGUMENT" });
  await mkdir(join(home, "browsers", "new"), { recursive: true });
  await writeFile(join(home, "browsers", "new", "session"), "new profile");
  assert.deepEqual(await second.call("vortex.core", "identities.remove", { identity: "new", removeBrowsers: true }), { removed: true });
  await assert.rejects(readFile(join(home, "browsers", "new", "session")), { code: "ENOENT" });
  assert.equal(await readFile(join(home, "browsers", "source", "session"), "utf8"), "source profile");
  assert.equal((await readUserTagsFile(home)).items["identity:new"], undefined);
  await assert.rejects(call("identities.get", { identity: "new" }), { code: "NOT_FOUND" });

  const skills = join(home, "skills");
  for (const id of ["brief", "ignored", "broken"]) await mkdir(join(skills, id), { recursive: true });
  await writeFile(join(skills, "brief", "SKILL.md"), "---\nname: Brief\ndescription: Summarize a review.\n---\n");
  await writeFile(join(skills, "ignored", "SKILL.md"), "# Unreferenced");
  await writeFile(join(skills, "brief", "example.md"), "Review summary fixture.");
  const brief = await readResource(home, "skill", "brief");
  assert.ok(brief.kind === "skill");
  await writeResource(home, "combination", "review", { name: "Review", items: ["brief", "missing", "broken"].map(id => ({ kind: "skill", id })) });
  await writeResource(home, "combination", "unused", { name: "Unused", items: [{ kind: "skill", id: "ignored" }] });
  await writeResource(home, "identity", "reviewer", { harness: "engine", tools: [{ kind: "combination", id: "review" }] });
  const skillScope = await list({ includeDefault: false, includeResolvedTools: true });
  const identity = skillScope.identities.find(item => item.id === "reviewer")!;
  assert.deepEqual(skillScope.issues.filter(({ kind }) => kind === "skill").map(({ file }) => file), ["broken"]);
  assert.deepEqual(identity.issues.map(({ code, details }) => [code, details.id]),
    [["TOOL_NOT_FOUND", "missing"], ["TOOL_NOT_FOUND", "broken"]]);
  assert.deepEqual(identity.resolvedTools, [
    { kind: "skill", id: "brief", name: "Brief", targetId: "brief", digest: brief.digest, sources: ["combination:review/skill:brief"] },
  ]);
  const withSkills = await host.call("vortex.core", "identities.catalog", { includeDocument: true }) as IdentitiesCatalogResult;
  assert.deepEqual(withSkills.tools.filter(({ kind }) => kind !== "mcp").map(({ id }) => id), ["brief", "ignored", "review", "unused"]);
  assert.deepEqual(withSkills.issues, skillScope.issues);

  // Verify identities.catalog projects harnessSource, userTags, and combination itemCount for the tool picker.
  await mkdir(join(home, "local"), { recursive: true });
  await writeJsonAtomic(harnessNativeLinksPath(home), {
    specVersion: "1",
    links: {
      skills: {
        brief: { harnessId: "engine", targetId: "claude-code-cli", displayName: "Claude Code", sourcePath: "/native/skills/brief", origin: "native" },
      },
      mcps: {},
    },
  });
  await writeResource(home, "mcp", "claude-mcp", {
    name: "Claude MCP",
    command: process.execPath,
    tags: ["docs"],
    "x-hikoo-harness-source": { harnessId: "engine", targetId: "claude-code-cli", displayName: "Claude Code", sourcePath: "/native/mcp.json", origin: "native" },
  });
  await call("tags.set", { kind: "skill", id: "brief", tags: ["review-tag"] });
  await call("tags.set", { kind: "combination", id: "review", tags: ["team-bundle"] });
  const enrichedCatalog = await host.call("vortex.core", "identities.catalog", { includeDocument: true }) as IdentitiesCatalogResult;
  const briefTool = enrichedCatalog.tools.find(item => item.kind === "skill" && item.id === "brief");
  const mcpTool = enrichedCatalog.tools.find(item => item.kind === "mcp" && item.id === "claude-mcp");
  const reviewCombo = enrichedCatalog.tools.find(item => item.kind === "combination" && item.id === "review");
  assert.equal(briefTool?.harnessSource?.displayName, "Claude Code");
  assert.deepEqual(briefTool?.userTags, ["review-tag"]);
  assert.equal(mcpTool?.harnessSource?.targetId, "claude-code-cli");
  assert.deepEqual(mcpTool?.tags, ["docs"]);
  assert.equal(reviewCombo?.itemCount, 3);
  assert.deepEqual(reviewCombo?.userTags, ["team-bundle"]);

  await call("tags.set", { kind: "identity", id: "blocked", tags: ["prior"] });
  const external = join(root, "external"), identities = join(home, "identities");
  await rename(identities, external);
  await symlink(external, identities);
  const previous = await readUserTagsFile(home);
  await assert.rejects(call("identities.copy", { harness: "engine", newId: "blocked" }), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(await readUserTagsFile(home), previous);
  await assert.rejects(readFile(join(external, "blocked.json")), { code: "ENOENT" });
});
