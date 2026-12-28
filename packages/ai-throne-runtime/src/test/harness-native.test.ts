import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAdapter, HarnessLoginShareOptions, HarnessNativeAssetsResult } from "@hikoo-core/ai-law-contracts";
import { harnessNativeLinksPath, readCatalog, readGroup, readHarnessNativeLinks, readResource, readSessionIndex, validateGateway, writeGroup,
  writeResource, type Harness } from "@hikoo-core/ai-scroll-spec";
import { discoverStandardNativeAssets } from "@hikoo-core/ai-tide-core/adapter";
import { HarnessNative } from "../harness-native.js";
import { validateIssuedGatewayEndpoint } from "../session-helpers.js";
import { host, setupSessions } from "./session-fixture.js";

test("unchanged native sync leaves MCP and ledger files intact and emits no change events", async t => {
  const { root, home, adapter, vault } = await setupSessions(t);
  const harness = await readResource(home, "harness", "local") as Harness;
  let command = "initial";
  Object.assign(adapter, { discoverNativeAssets: async () => ({ skills: [], plugins: [],
    mcps: [{ name: "fixture", sourcePath: join(root, "native-mcp.json"), config: { command } }] }) });
  const changed = t.mock.fn();
  const native = new HarnessNative(home, vault, () => adapter, changed);
  const first = await native.sync(harness);
  const mcp = join(home, "mcp", first.mcps[0].id + ".json"), ledger = harnessNativeLinksPath(home);
  const fingerprints = () => Promise.all([mcp, ledger].map(async path => {
    const { ino, mtimeNs } = await stat(path, { bigint: true });
    return [ino, mtimeNs];
  }));
  const before = await fingerprints();
  changed.mock.resetCalls();
  assert.deepEqual(await native.sync(harness), first);
  assert.deepEqual(await fingerprints(), before);
  assert.equal(changed.mock.callCount(), 0);

  command = "updated";
  await native.sync(harness);
  assert.equal(JSON.parse(await readFile(mcp, "utf8")).command, command);
  assert.deepEqual(changed.mock.calls.map(call => call.arguments), [[{ kind: "skill" }], [{ kind: "mcp" }], [{ kind: "harness", id: "local" }]]);
});

test("native sync links real Skills, puts MCP credentials in Vault and excludes unlinked assets", async t => {
  const { root, home, adapter, core, entryPath, vault } = await setupSessions(t);
  const sourcePath = join(root, "native", "skill"), md = join(sourcePath, "SKILL.md"), own = join(home, "cycle");
  await mkdir(sourcePath); await writeFile(md, "---\nname: fixture\ndescription: Fixture skill\n---\n");
  await mkdir(own); await writeFile(join(own, "SKILL.md"), "must not link");
  const digest = async () => createHash("sha256").update(await readFile(md)).digest("hex");
  const before = await digest(), secret = "Bearer fixture-secret";
  const remote = { name: "remote", sourcePath: join(root, "native", "settings.json"), config: {
    type: "streamable-http", url: "https://example.invalid/mcp", headers: { Authorization: secret, "X-Mode": "test" },
  } };
  Object.assign(adapter, { discoverNativeAssets: async () => ({
    skills: [{ name: "cycle", sourcePath: own }, { name: "fixture", sourcePath, origin: "native" }], plugins: [],
    mcps: [remote, { ...remote, name: "hikoo-bridge" },
      { ...remote, name: "userinfo", config: { url: "https://user:pass@example.invalid/mcp" } },
      { ...remote, name: "query", config: { url: "https://example.invalid/mcp?%74oken=secret" } },
      { ...remote, name: "flag", config: { command: "fixture", args: ["--api-key", "fixture-value"] } },
      { ...remote, name: "bearer-env", config: { ...remote.config, bearer_token_env_var: "FIXTURE_TOKEN" } },
      { ...remote, name: "header-env", config: { ...remote.config, env_http_headers: { "X-Auth": "FIXTURE_TOKEN" } } },
      { ...remote, name: "unknown", config: { ...remote.config, type: "unknown" } }],
  }) });
  const sync = () => core<HarnessNativeAssetsResult>("harnesses.syncNativeAssets", { id: "local" });
  const { skills, mcps, warnings, nativeSummary } = await sync(), [skill] = skills;
  assert.deepEqual(skills.map(item => item.name), ["fixture"]);
  assert.deepEqual(mcps.filter(item => item.linked).map(item => item.name), ["remote"]);
  assert.ok(!mcps.some(item => item.name === "hikoo-bridge") && warnings.length === 6);
  const detail = await core<HarnessNativeAssetsResult>("harnesses.nativeAssets", { id: "local" });
  assert.deepEqual([detail.mcps, detail.warnings], [mcps, warnings]);
  assert.ok([secret, "fixture-value", "FIXTURE_TOKEN"].every(value => !JSON.stringify(detail).includes(value)));
  for (const item of mcps.filter(item => !item.linked)) await assert.rejects(lstat(join(home, "mcp", item.id + ".json")), { code: "ENOENT" });
  assert.deepEqual([nativeSummary?.skills, nativeSummary?.mcps], [1, 1]);
  const skillLink = join(home, "skills", skill.id), id = mcps.find(item => item.name === "remote")!.id;
  assert.deepEqual([skill.linked, await readlink(skillLink), await digest()], [true, await realpath(sourcePath), before]);
  const mcpPath = join(home, "mcp", id + ".json"), doc = await readFile(mcpPath, "utf8");
  assert.ok(!doc.includes(secret));
  assert.deepEqual([JSON.parse(doc).type, JSON.parse(doc).headers, vault.mcpSecretRead(id, "Authorization").value],
    ["http", { Authorization: { $secret: "mcp/" + id + "/Authorization" }, "X-Mode": "test" }, secret]);
  assert.equal((await readHarnessNativeLinks(home)).mcps[id].harnessId, "local");
  await rm(sourcePath, { recursive: true });
  await core("harnesses.unlinkNativeAsset", { kind: "skill", id: skill.id });
  await assert.rejects(lstat(skillLink), { code: "ENOENT" });
  await mkdir(sourcePath); await writeFile(md, "---\nname: fixture\ndescription: Fixture skill\n---\n");
  assert.equal((await sync()).skills[0].linked, false);
  const toggle = (shareNativeAssets: boolean) => core<HarnessNativeAssetsResult>("harnesses.setNativeOptions", { id: "local", shareNativeAssets });
  await core("harnesses.save", { targetId: adapter.targetId, entryPath, shareNativeAssets: false });
  await assert.rejects(lstat(mcpPath), { code: "ENOENT" });
  assert.equal(vault.mcpSecretsStatus(id, ["Authorization"])[0].configured, false);
  assert.equal((await toggle(true)).skills[0].linked, true);
  assert.equal(await digest(), before);
});

test("native sync resolves wrapper directories with symlinked SKILL.md and skips escaping skills", async t => {
  const { root, home, adapter, core } = await setupSessions(t);
  const canonicalDir = join(root, "native", "gstack", "autoplan");
  const wrapperDir = join(root, "native", "wrappers", "autoplan");
  const badDir = join(root, "native", "bad-skill");
  const outsideFile = join(root, "native", "outside.txt");
  await mkdir(canonicalDir, { recursive: true });
  await mkdir(wrapperDir, { recursive: true });
  await mkdir(badDir, { recursive: true });
  await writeFile(join(canonicalDir, "SKILL.md"), "---\nname: autoplan\ndescription: Wrapper target\n---\n");
  await symlink(join(canonicalDir, "SKILL.md"), join(wrapperDir, "SKILL.md"));
  await writeFile(outsideFile, "secret");
  await writeFile(join(badDir, "SKILL.md"), "---\nname: bad\ndescription: Escapes root\n---\n");
  await symlink(outsideFile, join(badDir, "escape.txt"));
  Object.assign(adapter, {
    discoverNativeAssets: async () => ({
      skills: [
        { name: "autoplan", sourcePath: wrapperDir, origin: "native" },
        { name: "bad", sourcePath: badDir, origin: "native" },
      ],
      plugins: [],
      mcps: [],
    }),
  });
  const res = await core<HarnessNativeAssetsResult>("harnesses.syncNativeAssets", { id: "local" });
  assert.deepEqual(res.skills.map(s => s.name), ["autoplan"]);
  assert.equal(res.skills[0].linked, true);
  assert.equal(await readlink(join(home, "skills", res.skills[0].id)), await realpath(canonicalDir));
  assert.ok(res.warnings.some(w => w.includes("bad")));
  const catalog = await readCatalog(home, ["skill"]);
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.resources.length, 1);
  assert.equal(catalog.resources[0].id, res.skills[0].id);
});

test("native sessions preserve login, roll back a handoff on adapter exit and attribute gateway leases", async t => {
  const pluginId = "hikoo.gate-of-ai", selector = { workspaceId: "project", memberId: "lead" };
  const { home, workspace, adapter, runtime, vault, call, core, confirm } = await setupSessions(t, { pluginId });
  const share = t.mock.fn(async (_options: HarnessLoginShareOptions) => {});
  Object.assign(adapter, { shareLogin: share });
  await confirm();
  const member = await call<{ id: string; recordId: string }>("sessions.openMember", selector);
  assert.equal(share.mock.calls.at(-1)?.arguments[0].nativeExtensions, true);
  const open = adapter.openSession.bind(adapter), claim = vault.claimSession.bind(vault);
  let closeNew!: () => Promise<void>;
  const opening = t.mock.method(adapter, "openSession", async (options: Parameters<typeof open>[0]) => {
    const session = await open(options);
    closeNew = () => session.close();
    return session;
  });
  const claiming = t.mock.method(vault, "claimSession", async (...args: Parameters<typeof claim>) => {
    await claim(...args);
    await closeNew();
  });
  const handoff = { previousRecordId: member.recordId, prompt: "handoff context" };
  await assert.rejects(call("sessions.openMember", { ...selector, handoff }), /Cannot register this session/);
  assert.equal((await readSessionIndex(workspace, selector.memberId))?.current, member.recordId);
  assert.deepEqual((await call<{ id: string }[]>("harness.listSessions", {})).map(s => s.id), [member.id]);
  claiming.mock.restore();
  opening.mock.restore();
  await call("harness.closeSession", { sessionId: member.id });
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  await call("sessions.resume", { ...selector, recordId: member.recordId });
  assert.equal(share.mock.calls.at(-1)?.arguments[0].nativeExtensions, false);
  const direct = await call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: workspace });
  const profile = join(home, "runtime", "clean-profiles", adapter.targetId, "local");
  assert.ok((await lstat(profile)).isDirectory());
  await call("harness.closeSession", { sessionId: direct.id });
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: true });
  await assert.rejects(call("sessions.resume", { recordId: direct.recordId }), { code: "FAILED_PRECONDITION",
    details: { code: "NATIVE_MODE_CHANGED", previousDir: profile, currentDir: adapter.nativeDir } });
  await core("harnesses.setNativeOptions", { id: "local", nativeExtensions: false });
  await call("sessions.resume", { recordId: direct.recordId });
  for (const { arguments: [{ installation, ...options }] } of share.mock.calls.slice(-2)) {
    assert.equal(installation?.targetId, adapter.targetId);
    assert.deepEqual(options, { nativeDir: adapter.nativeDir, harnessDir: profile, identityProfileDir: undefined,
      nativeExtensions: false, isolatedConfig: true });
  }

  const issue = t.mock.fn((_: Record<string, unknown>) => ({ leaseId: "fixture",
    endpoint: { protocol: "openai-chat", apiKey: "fixture", baseUrl: "http://127.0.0.1:17632/g/proxy/v1" } }));
  runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: { "gateway.issueEndpoint": issue, "gateway.revokeEndpoint": () => true } }) });
  Object.assign((adapter as HarnessAdapter).capabilities, { supportedModelProtocols: ["openai-chat"] });
  await writeResource(home, "gateway", "proxy", { protocol: "openai-chat", upstreamUrl: "https://example.invalid/v1", authMode: "none" });
  await writeResource(home, "identity", "daily", { harness: "local", gateway: "proxy" });
  const group = (await readGroup(workspace))!, cwd = join(workspace, "nested");
  await mkdir(cwd);
  await writeGroup(workspace, { ...group, members: [{ ...group.members[0], harness: undefined, identity: "daily", cwd: "nested" }] });
  await call("sessions.openMember", selector);
  const issuedParams = issue.mock.calls[0].arguments[0];
  assert.equal("expectedDigest" in issuedParams, false);
  assert.deepEqual(issuedParams, { gatewayId: "proxy", targetId: adapter.targetId, protocol: "openai-chat", identityId: "daily",
    ...selector, workspacePath: await realpath(workspace) });
});

test("a gateway identity opens with the selected model's compatible native protocol", async t => {
  const pluginId = "hikoo.gate-of-ai";
  const { home, workspace, runtime, adapter, core, call, confirm } = await setupSessions(t, { pluginId });
  Object.assign(adapter.capabilities, { supportedModelProtocols: ["openai-chat", "anthropic-messages"] });
  await writeResource(home, "gateway", "provider", {
    protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/chat", authMode: "none",
    endpoints: { "anthropic-messages": {
      upstreamUrl: "https://fixture.invalid/messages", defaultModel: "native", models: [{ id: "native", contextLength: 200_000 }],
    } },
  });
  await writeResource(home, "identity", "daily", { harness: "local", gateway: "provider", model: "native" });
  const models = [{ id: "native", contextLength: 200_000, maxOutputTokens: 16_384 }];
  runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: {
      "gateway.issueEndpoint": ({ protocol }) => ({ leaseId: "fixture",
        endpoint: { protocol, baseUrl: "http://127.0.0.1:17632/g/provider", apiKey: "fixture", defaultModelId: "native", models } }),
      "gateway.revokeEndpoint": () => true,
    } }) });
  await confirm();
  await call("sessions.open", { identity: "daily", cwd: workspace }, host);
  assert.equal(adapter.opened[0].modelEndpoint?.protocol, "anthropic-messages");
  assert.deepEqual(adapter.opened[0].modelEndpoint?.models, models);
  const directory = await core<{
    gateways: Array<{ models: Array<{ id: string; protocol: string; contextLength?: number }> }>;
  }>("identities.deriveCatalog", {});
  const native = directory.gateways[0].models.find(model => model.id === "native");
  assert.equal(native?.protocol, "anthropic-messages");
  assert.equal(native?.contextLength, 200_000);
  const { document } = await core<{ document: Record<string, unknown> }>("identities.get", { identity: "daily" });
  await core("identities.save", { id: "daily", document: { ...document, name: "Edited" } });
  await assert.rejects(core("identities.save", { id: "daily", expectedDocument: document, document: { ...document, gateway: "new-provider" } }),
    { code: "CONFLICT", details: { code: "MERGE_STATE_CHANGED" } });
});

test("issued virtual models keep token limits only for exposed group models", () => {
  const routes = [{ gatewayId: "provider" }];
  const gateway = validateGateway("pool", { specVersion: "1", entryKind: "group", virtualModels: [
    { id: "visible", routes }, { id: "legacy", routes }, { id: "hidden", routes, exposed: false },
  ] });
  const protocol = "openai-chat";
  const endpoint = { protocol, apiKey: "fixture", baseUrl: "http://127.0.0.1:17632/g/pool/v1" };
  const visible = { id: "visible", contextLength: 512_000, maxOutputTokens: 32_768 };
  assert.deepEqual(validateIssuedGatewayEndpoint(gateway, { ...endpoint, models: [visible, { id: "hidden" }] }, protocol).models,
    [visible, { id: "legacy" }]);
  for (const model of [{ ...visible, contextLength: 0 }, { ...visible, maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => validateIssuedGatewayEndpoint(gateway, { ...endpoint, models: [model] }, protocol),
      { code: "FAILED_PRECONDITION", details: { code: "GATEWAY_ENDPOINT_INVALID", gatewayId: "pool" } });
  }
});

test("Zed JSONC updates MCP links, unreadable settings preserve them until confirmed deletion", async t => {
  const { root, home, adapter, vault } = await setupSessions(t);
  const path = join(root, "settings.json"), spec = { path, keys: ["context_servers"], format: "jsonc" as const };
  Object.assign(adapter, { discoverNativeAssets: () => discoverStandardNativeAssets({ mcpFiles: [spec] }) });
  const harness = await readResource(home, "harness", "local") as Harness;
  const native = new HarnessNative(home, vault, () => adapter, () => {});
  const config = (command: string) => JSON.stringify({ context_servers: { fixture: { command, env: { TEST_TOKEN: "fixture" } } } });
  await writeFile(path, config("before"));
  const [{ id }] = (await native.sync(harness)).mcps, managed = join(home, "mcp", id + ".json");
  await writeFile(path, "// Zed\n" + config("after").slice(0, -1) + ",}");
  assert.equal((await native.sync(harness)).mcps[0]?.id, id);
  const saved = await readFile(managed, "utf8");
  assert.equal(JSON.parse(saved).command, "after");
  await writeFile(path, "{");
  assert.ok((await native.sync(harness)).warnings.length);
  assert.equal((await readHarnessNativeLinks(home)).mcps[id]?.sourcePath, path);
  assert.equal(await readFile(managed, "utf8"), saved);
  assert.equal(vault.mcpSecretRead(id, "TEST_TOKEN").value, "fixture");
  await writeFile(path, "{}");
  await native.sync(harness);
  assert.equal((await readHarnessNativeLinks(home)).mcps[id], undefined);
  await assert.rejects(lstat(managed), { code: "ENOENT" });
  assert.equal(vault.mcpSecretsStatus(id, ["TEST_TOKEN"])[0].configured, false);
});
