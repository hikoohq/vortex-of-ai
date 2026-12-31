import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { formatMarketCategoryLabel } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { bookmarkMarketClient, bookmarkMarkets, type MarketBookmark } from "./market-bookmark.js";
import { resolveNotificationActionLabel } from "./notification-center.js";
import {
  filterMarketItems,
  formatGroupTemplateModelSummary,
  formatMarketGroupLabel,
  formatMarketTagLabel,
  marketFilters,
  marketPin,
  nextSelectionAfterCatalogRefresh,
  pruneStaleMarketFilter,
  reconcileMarketFilter,
} from "./market-model.js";

const commit = "0123456789012345678901234567890123456789";
const types = ["skill", "mcp", "channel", "secretary_template", "group_template", "provider_preset", "harness_adapter", "identity_template"];
const items = types.map(type => ({
  id: type + "/example", name: type, type, summary: "", market_group: "gear",
  version: "1.0.0", commit_sha: commit, content_sha256: "a".repeat(64), source: "official",
  tags: ["example"], categories: [], dependency_lock: [],
}));
const catalog = { items, releases: items, catalog_revision: 4, taxonomy: {} };

test("each bookmark lists and filters its own single published category and history directly via bridge.invoke", async () => {
  assert.deepEqual(
    Object.keys(bookmarkMarkets).sort(),
    ["channel", "gate", "harness", "identity", "mcp", "secretary", "skill", "templates"],
  );
  for (const [id, scope] of Object.entries(bookmarkMarkets)) {
    assert.equal(scope.types.length, 1, `bookmark ${id} must map to exactly 1 type`);
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bridge = { invoke: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return method === "market.plugin.inventory" ? { plugins: [] } : catalog;
    } } as UiBridge;
    const view = await bookmarkMarketClient(bridge, id as MarketBookmark).list(true);
    const expectedCalls: Array<{ method: string; params?: Record<string, unknown> }> = [
      { method: "market.list", params: { types: scope.types, refresh: true } },
    ];
    if (id === "channel" || id === "harness") {
      expectedCalls.push({ method: "market.plugin.inventory", params: { expectedType: scope.types[0] } });
    }
    assert.deepEqual(calls, expectedCalls);
    assert.deepEqual(view.items.map(i => i.type).sort(), [...scope.types].sort());
    assert.deepEqual(view.releases.map(r => r.id), view.items.map(i => i.id));
    assert.deepEqual(marketFilters(view, "type").find(f => f.id === "type")?.options.map(o => o.value), [...scope.types]);
    assert.equal(marketFilters(catalog).find(f => f.id === "group"), undefined);
    assert.deepEqual(
      marketFilters(catalog).find(f => f.id === "type")?.options.map(o => o.value),
      ["identity_template", "secretary_template", "group_template", "skill", "mcp", "provider_preset", "channel", "harness_adapter"],
    );
    const row = view.items[0];
    assert.deepEqual(filterMarketItems(view.items, { query: "example", values: { type: [row.type] } }), [row]);
    assert.deepEqual(marketPin(row), { id: row.id, version: row.version, commit });
  }
});

test("Skill bookmark selects an exact pin and sends the reviewed options only on explicit installation", async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const bridge = { invoke: async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    return method === "market.list" ? catalog : {};
  } } as UiBridge;
  const client = bookmarkMarketClient(bridge, "skill");
  const row = (await client.list(false)).items[0];
  const request = { ...marketPin(row), options: { localIds: { [row.id]: "my-copy" } } };
  await client.preview(request);
  assert.deepEqual(calls.map(c => c.method), ["market.list", "market.preview"]);
  assert.deepEqual(calls[1].params, request);
  const submission = { ...request, previewId: "current-preview" };
  await client.install(submission);
  assert.deepEqual(calls[2], { method: "market.install", params: submission });
});

test("filterMarketItems matches secretary card_profile SOUL summary and guidelines", () => {
  const rows = [
    {
      id: "secretary-templates/chief", name: "Chief Secretary", type: "secretary_template", summary: "Ops",
      version: "1.0.0", commit_sha: commit, source: "official",
      card_profile: {
        soul_title: "沉稳大管家",
        soul_summary: "先给结论再附动作清单，绝不替人类做破坏性写操作",
        guidelines: ["先核对证据再汇报", "遇权限边界主动确认"],
      },
    },
  ];
  assert.equal(filterMarketItems(rows, { query: "沉稳大管家", values: {} }).length, 1);
  assert.equal(filterMarketItems(rows, { query: "主动确认", values: {} }).length, 1);
  assert.equal(filterMarketItems(rows, { query: "nonexistent", values: {} }).length, 0);
});

test("marketFilters cross-filters options and counts across facets and search query", () => {
  const handCatalog = {
    taxonomy: { officialCategories: ["研发", "产品", "秘书"] },
    items: [
      {
        id: "skills/writer", name: "Writer Skill", type: "skill", summary: "writing helper",
        market_group: "gear", version: "1.0.0", commit_sha: commit, source: "community",
        categories: ["产品", "研发"], tags: ["writing", "shared"],
      },
      {
        id: "skills/coder", name: "Coder Skill", type: "skill", summary: "coding helper",
        market_group: "gear", version: "1.0.0", commit_sha: commit, source: "official",
        categories: ["研发"], tags: ["git"],
      },
      {
        id: "mcps/calendar", name: "Calendar MCP", type: "mcp", summary: "calendar sync",
        market_group: "gear", version: "1.0.0", commit_sha: commit, source: "official",
        categories: ["秘书", "研发"], tags: ["calendar", "shared"],
      },
    ],
  };

  // Selecting type=mcp refreshes category/tag/source to MCP-only options & counts, while keeping type siblings.
  const mcpFields = marketFilters(handCatalog, "type", false, { query: "", values: { type: ["mcp"] } });
  assert.deepEqual(
    mcpFields.find(f => f.id === "type")?.options.map(o => [o.value, o.count]),
    [["skill", 2], ["mcp", 1]],
  );
  assert.deepEqual(
    mcpFields.find(f => f.id === "category")?.options.map(o => [o.value, o.count]),
    [["研发", 1], ["秘书", 1]],
  );
  assert.deepEqual(
    mcpFields.find(f => f.id === "tag")?.options.map(o => [o.value, o.count]),
    [["calendar", 1], ["shared", 1]],
  );
  assert.deepEqual(
    mcpFields.find(f => f.id === "source")?.options.map(o => [o.value, o.count]),
    [["official", 1]],
  );

  // Search query alone refreshes all facets to matching items.
  const searchOnlyFields = marketFilters(handCatalog, "type", false, { query: "calendar", values: {} });
  assert.deepEqual(
    searchOnlyFields.find(f => f.id === "type")?.options.map(o => [o.value, o.count]),
    [["mcp", 1]],
  );
  assert.deepEqual(
    searchOnlyFields.find(f => f.id === "category")?.options.map(o => [o.value, o.count]),
    [["研发", 1], ["秘书", 1]],
  );

  // Search query with an already-selected category keeps that selected option visible with count 0.
  const queryFields = marketFilters(handCatalog, "type", false, {
    query: "calendar",
    values: { category: ["产品"] },
  });
  assert.deepEqual(
    queryFields.find(f => f.id === "category")?.options.map(o => [o.value, o.count]),
    [["研发", 1], ["产品", 0], ["秘书", 1]],
  );
  assert.equal(queryFields.find(f => f.id === "type"), undefined);

  // Reconciling drops incompatible selections from other facets when type changes, keeping compatible ones.
  const prev = { query: "", values: { type: ["skill"], category: ["产品", "研发"], tag: ["writing", "shared"] } };
  const switched = reconcileMarketFilter(handCatalog.items, prev, {
    query: "",
    values: { type: ["mcp"], category: ["产品", "研发"], tag: ["writing", "shared"] },
  });
  assert.deepEqual(switched.values, { type: ["mcp"], category: ["研发"], tag: ["shared"] });

  // Query-only edits never wipe out existing facet selections.
  const queryEdit = reconcileMarketFilter(handCatalog.items, prev, { ...prev, query: "nonexistent" });
  assert.deepEqual(queryEdit.values, prev.values);

  // Prune drops selections that disappeared after catalog refresh and keeps object identity when already valid.
  const pruned = pruneStaleMarketFilter([handCatalog.items[2]], prev);
  assert.deepEqual(pruned.values, { category: ["研发"], tag: ["shared"] });
  assert.equal(pruneStaleMarketFilter([handCatalog.items[2]], pruned), pruned);

  // Install status facet appears once any item is installed and lets "installed" match both installed & updatable.
  const mixedCatalog = {
    items: [
      { ...handCatalog.items[0], local_status: "installed" as const, local_copies: 1 },
      { ...handCatalog.items[1], local_status: "updatable" as const, local_copies: 2 },
      handCatalog.items[2],
    ],
  };
  assert.equal(marketFilters(handCatalog).find(f => f.id === "install"), undefined);
  assert.deepEqual(
    marketFilters(mixedCatalog).find(f => f.id === "install")?.options.map(o => [o.value, o.count]),
    [["updatable", 1], ["installed", 2], ["not_installed", 1]],
  );
  assert.deepEqual(
    filterMarketItems(mixedCatalog.items, { query: "", values: { install: ["installed"] } }).map(i => i.id),
    ["skills/writer", "skills/coder"],
  );
  assert.deepEqual(
    filterMarketItems(mixedCatalog.items, { query: "", values: { install: ["updatable"] } }).map(i => i.id),
    ["skills/coder"],
  );
  assert.deepEqual(
    filterMarketItems(mixedCatalog.items, { query: "", values: { install: ["not_installed"] } }).map(i => i.id),
    ["mcps/calendar"],
  );
});

test("nextSelectionAfterCatalogRefresh advances latest selections while preserving manual historical pins", () => {
  const c09 = "9".repeat(40);
  const c10 = "1".repeat(40);
  const c11 = "2".repeat(40);
  const oldCatalog = {
    items: [{ id: "skills/foo", version: "1.0.0", commit_sha: c10 }],
    releases: [
      { id: "skills/foo", version: "0.9.0", commit_sha: c09 },
      { id: "skills/foo", version: "1.0.0", commit_sha: c10 },
    ],
  };
  const nextCatalog = {
    items: [{ id: "skills/foo", version: "1.1.0", commit_sha: c11 }],
    releases: [
      { id: "skills/foo", version: "0.9.0", commit_sha: c09 },
      { id: "skills/foo", version: "1.0.0", commit_sha: c10 },
      { id: "skills/foo", version: "1.1.0", commit_sha: c11 },
    ],
  };

  // Viewing the previous latest row automatically follows the newly published latest version.
  assert.deepEqual(
    nextSelectionAfterCatalogRefresh({ id: "skills/foo", version: "1.0.0", commit: c10 }, oldCatalog, nextCatalog),
    { id: "skills/foo", version: "1.1.0", commit: c11 },
  );

  // Manually pinning an older historical release stays on that release while it remains available.
  assert.deepEqual(
    nextSelectionAfterCatalogRefresh({ id: "skills/foo", version: "0.9.0", commit: c09 }, oldCatalog, nextCatalog),
    { id: "skills/foo", version: "0.9.0", commit: c09 },
  );

  // Explicit followLatest=true catches up to v1.1.0 even after previousCatalog already advanced during dirty protection.
  assert.deepEqual(
    nextSelectionAfterCatalogRefresh({ id: "skills/foo", version: "1.0.0", commit: c10 }, nextCatalog, nextCatalog, true),
    { id: "skills/foo", version: "1.1.0", commit: c11 },
  );
  // Explicit followLatest=false keeps a manually pinned historical release even when catalog refreshes.
  assert.deepEqual(
    nextSelectionAfterCatalogRefresh({ id: "skills/foo", version: "0.9.0", commit: c09 }, nextCatalog, nextCatalog, false),
    { id: "skills/foo", version: "0.9.0", commit: c09 },
  );

  // Removed items clear the selection cleanly.
  assert.equal(
    nextSelectionAfterCatalogRefresh({ id: "skills/removed", version: "1.0.0", commit: c10 }, oldCatalog, nextCatalog),
    undefined,
  );
});

test("channel and harness bookmarks merge local plugin inventory and preview bundled items", async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const bridge = {
    invoke: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "market.list") return { catalog_revision: 1, items: [], releases: [], taxonomy: {} };
      if (method === "market.plugin.inventory" && params?.expectedType === "channel") {
        return {
          plugins: [
            { id: "hikoo.channel-telegram", name: "Telegram", description: "Telegram Bot", source: "bundled", enabled: true, activeVersion: "1.0.0", publisher: "official" },
            { id: "hikoo.channel-whatsapp", name: "WhatsApp", description: "Unofficial", source: "available", activeVersion: "1.0.0", publisher: "official" },
          ],
        };
      }
      if (method === "market.plugin.installBundled") return { id: params?.pluginId, installed: true };
      if (method === "market.plugin.setEnabled") return { id: params?.pluginId, enabled: params?.enabled };
      return {};
    },
  } as UiBridge;
  const client = bookmarkMarketClient(bridge, "channel");
  const list = await client.list(false);
  assert.equal(list.items.length, 2);
  const tg = list.items.find(i => i.id === "plugin:hikoo.channel-telegram");
  const wa = list.items.find(i => i.id === "plugin:hikoo.channel-whatsapp");
  assert.equal(tg?.local_status, "installed");
  assert.equal(wa?.local_status, undefined);
  const tgPreview = await client.preview({ id: "plugin:hikoo.channel-telegram", version: "1.0.0", commit: "local" });
  assert.equal(tgPreview.target.pluginRelease?.pluginId, "hikoo.channel-telegram");
  assert.equal(tgPreview.target.pluginRelease?.activeVersion, "1.0.0");
  assert.equal(tgPreview.issues.length, 0);
  const waPreview = await client.preview({ id: "plugin:hikoo.channel-whatsapp", version: "1.0.0", commit: "local" });
  assert.equal(waPreview.target.pluginRelease?.activeVersion, undefined);
  assert.equal(waPreview.ready, true);
  assert.equal(waPreview.issues.some((i) => i.code === "BUNDLED_AVAILABLE"), false);
  assert.deepEqual(waPreview.issues, []);
  const waInstalled = await client.install({ id: "plugin:hikoo.channel-whatsapp", version: "1.0.0", commit: "local", previewId: waPreview.previewId });
  assert.equal(waInstalled.ok, true);
  assert.deepEqual(calls.find(c => c.method === "market.plugin.installBundled")?.params, {
    pluginId: "hikoo.channel-whatsapp",
    expectedType: "channel",
  });
  assert.equal(client.getPluginState?.("hikoo.channel-whatsapp")?.source, "installed");
  await client.setPluginEnabled?.("hikoo.channel-telegram", false);
  assert.deepEqual(calls.find(c => c.method === "market.plugin.setEnabled")?.params, {
    pluginId: "hikoo.channel-telegram",
    expectedType: "channel",
    enabled: false,
  });
  assert.equal(client.getPluginState?.("hikoo.channel-telegram")?.enabled, false);
});

test("coexisting catalog row and available bundled plugin preserve both remote preview and local bundled install", async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const remoteRow = {
    id: "channels/whatsapp", name: "WhatsApp", type: "channel", summary: "Remote",
    version: "1.0.0", commit_sha: commit, content_sha256: "b".repeat(64), source: "official",
  };
  const bridge = {
    invoke: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "market.list") return { catalog_revision: 2, items: [remoteRow], releases: [remoteRow], taxonomy: {} };
      if (method === "market.plugin.inventory") {
        return { plugins: [{ id: "hikoo.channel-whatsapp", name: "WhatsApp", source: "available", activeVersion: "1.0.0", publisher: "official" }] };
      }
      if (method === "market.plugin.installBundled") return { id: params?.pluginId, installed: true };
      return { ok: true };
    },
  } as UiBridge;
  const client = bookmarkMarketClient(bridge, "channel");
  const list = await client.list(false);
  assert.ok(list.items.some(i => i.id === "channels/whatsapp"));
  assert.ok(list.items.some(i => i.id === "plugin:hikoo.channel-whatsapp"));
  await client.preview({ id: "channels/whatsapp", version: "1.0.0", commit });
  assert.ok(calls.some(c => c.method === "market.preview" && c.params?.id === "channels/whatsapp"));
  const bundledPreview = await client.preview({ id: "plugin:hikoo.channel-whatsapp", version: "1.0.0", commit: "local" });
  assert.equal(bundledPreview.ready, true);
  const bundledRes = await client.install({ id: "plugin:hikoo.channel-whatsapp", version: "1.0.0", commit: "local", previewId: bundledPreview.previewId });
  assert.equal(bundledRes.ok, true);
  assert.ok(calls.some(c => c.method === "market.plugin.installBundled" && c.params?.pluginId === "hikoo.channel-whatsapp"));
});

test("GATEWAY_IN_USE lists referencing model groups in zh and en, and notification action localizes in en", () => {
  const prevLocale = i18n.get();
  try {
    i18n.set("zh-CN");
    const zhMsg = formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "GATEWAY_IN_USE", referencedBy: ["prod-coding-tier"] } });
    assert.match(zhMsg, /prod-coding-tier/);
    assert.match(zhMsg, /模型组/);
    assert.match(formatVortexError({ code: "CONFLICT", details: { code: "CHIEF_SECRETARY_HANDOFF_REQUIRED" } }), /秘书长/);

    i18n.set("en");
    const enMsg = formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "GATEWAY_IN_USE", referencedBy: ["prod-coding-tier"] } });
    assert.match(enMsg, /prod-coding-tier/);
    assert.match(enMsg, /model group/i);
    assert.match(formatVortexError({ code: "CONFLICT", details: { code: "CHIEF_SECRETARY_HANDOFF_REQUIRED" } }), /Chief Secretary/);

    const actionLabel = resolveNotificationActionLabel(
      { id: "n1", dedupKey: "k1", code: "PLUGIN_REVOKED", category: "system", severity: "warn", title: "", body: "demo", read: false, dismissed: false, createdAt: "", updatedAt: "" },
      { kind: "navigate", label: "插件与市场 → 已安装", payload: { pageId: "market", tab: "installed" } },
    );
    assert.equal(actionLabel, "Open Plugins & Market");
  } finally {
    i18n.set(prevLocale);
  }
});

test("Wave C1 A9: localizes market group/tag/category labels and exposes hidden group field only when active", () => {
  const prevLocale = i18n.get();
  try {
    assert.equal(formatMarketGroupLabel("extensions", false), "扩展能力");
    assert.equal(formatMarketGroupLabel("extensions", true), "Extensions");
    assert.equal(formatMarketTagLabel("group:extensions", false), "扩展能力");
    assert.equal(formatMarketTagLabel("group:extensions", true), "Extensions");
    assert.equal(formatMarketTagLabel("bundled", false), "随应用提供");
    assert.equal(formatMarketTagLabel("bundled", true), "Bundled");
    assert.equal(formatMarketTagLabel("type:skill", true), "Skill");
    i18n.set("en");
    assert.equal(formatMarketCategoryLabel("研发"), "R&D");
    i18n.set("zh-CN");
    assert.equal(formatMarketCategoryLabel("研发"), "研发");

    const extCatalog = {
      items: [
        {
          id: "skills/demo", name: "Demo", type: "skill", summary: "demo",
          market_group: "extensions", version: "1.0.0", commit_sha: commit, source: "official",
          tags: ["group:extensions", "bundled"], categories: ["研发"],
        },
      ],
    };
    assert.equal(marketFilters(extCatalog).find(f => f.id === "group"), undefined, "group stays hidden/omitted when unselected");
    const activeZh = marketFilters(extCatalog, "type", false, { query: "", values: { group: ["extensions"] } });
    const zhGroup = activeZh.find(f => f.id === "group");
    assert.ok(zhGroup && zhGroup.hidden === true);
    assert.equal(zhGroup.label, "分组");
    assert.equal(zhGroup.options.find(o => o.value === "extensions")?.label, "扩展能力");
    const activeEn = marketFilters(extCatalog, "type", true, { query: "", values: { group: ["extensions"] } });
    const enGroup = activeEn.find(f => f.id === "group");
    assert.equal(enGroup?.label, "Group");
    assert.equal(enGroup?.options.find(o => o.value === "extensions")?.label, "Extensions");
  } finally {
    i18n.set(prevLocale);
  }
});

test("BEAR-7: formatGroupTemplateModelSummary separates trailing +N overflow with a space while keeping slash-joined models", () => {
  assert.equal(formatGroupTemplateModelSummary(undefined), undefined);
  assert.equal(formatGroupTemplateModelSummary(["", "   "]), undefined);
  assert.equal(formatGroupTemplateModelSummary(["Claude", "Gemini", "GPT"]), "模型：Claude / Gemini / GPT");
  assert.equal(formatGroupTemplateModelSummary(["Claude", "Gemini", "GPT"], true), "Models: Claude / Gemini / GPT");
  assert.equal(formatGroupTemplateModelSummary(["Claude", "Gemini", "GPT", "+3"]), "模型：Claude / Gemini / GPT +3");
  assert.equal(formatGroupTemplateModelSummary(["Claude", "Gemini", "GPT", "+3"], true), "Models: Claude / Gemini / GPT +3");
  assert.equal(formatGroupTemplateModelSummary(["Claude", "+1"]), "模型：Claude +1");
  assert.equal(formatGroupTemplateModelSummary(["+2"]), "模型：+2");
  assert.equal(formatGroupTemplateModelSummary(["Claude", "+1a"]), "模型：Claude / +1a");
});
