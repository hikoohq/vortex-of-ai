import * as assert from "node:assert/strict";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { CoreIdentityDocumentItem, HarnessDefaults, IdentitiesListResult, QuotaGetResult } from "@hikoo-core/ai-law-contracts";
import { harnessNativeLinksPath, readResource, readUserTagsFile, removeResource, writeResource, type IdentitiesCatalogResult } from "@hikoo-core/ai-scroll-spec";
import { writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { sandbox, writePluginFixture } from "./daemon-fixture.js";
import { setupSessions } from "./session-fixture.js";

test("identity catalogs report explicit launch capabilities and the adapter quota tier", async t => {
  const { adapter, core } = await setupSessions(t);
  Object.assign(adapter, { readQuotaOffline: async () => null });
  Object.assign(adapter.capabilities, { openTui: true, tuiResume: false, openDesktop: true, openDesktopDirectory: false, quotaMode: "manual-online" });
  const catalog = await core<IdentitiesCatalogResult>("identities.catalog", {});
  const { openTui, tuiResume, openDesktop, openDesktopDirectory, quotaMode, supportsOfflineQuota } = catalog.adapterCapabilities![adapter.targetId];
  assert.deepEqual({ openTui, tuiResume, openDesktop, openDesktopDirectory, quotaMode, supportsOfflineQuota },
    { openTui: true, tuiResume: false, openDesktop: true, openDesktopDirectory: false, quotaMode: "manual-online", supportsOfflineQuota: true });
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
    { ...base, id: "new", permissionMode: "full-access", accountId: "work", avatar: "avatar://sample.png",
      tools: [{ kind: "combination", id: "review" }] }]);
  assert.equal(copied.permissionMode, "full-access");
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
  assert.deepEqual([created.avatar, created.permissionMode, created.fromMarket], ["avatar://test.png", "read-only", false]);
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
