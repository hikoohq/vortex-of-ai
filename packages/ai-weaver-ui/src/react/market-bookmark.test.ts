import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import { bookmarkMarketClient, bookmarkMarkets, type MarketBookmark } from "./market-bookmark.js";
import {
  filterMarketItems,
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

test("each bookmark lists and filters its own published categories and history", async () => {
  for (const [id, scope] of Object.entries(bookmarkMarkets)) {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bridge = { invoke: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      return catalog;
    } } as UiBridge;
    const view = await bookmarkMarketClient(bridge, id as MarketBookmark).list(true);
    assert.deepEqual(calls, id === "harness" ? [{ method: "throne.callCapability", params: {
      capability: "market", method: "market.list", params: { types: scope.types, refresh: true },
    } }] : [{ method: "market.list", params: { types: scope.types, refresh: true } }]);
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

test("Hand selects an exact pin and sends the reviewed options only on explicit installation", async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const bridge = { invoke: async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    return method === "market.list" ? catalog : {};
  } } as UiBridge;
  const client = bookmarkMarketClient(bridge, "hand");
  const row = (await client.list(false)).items[0];
  const request = { ...marketPin(row), options: { localIds: { [row.id]: "my-copy" } } };
  await client.preview(request);
  assert.deepEqual(calls.map(c => c.method), ["market.list", "market.preview"]);
  assert.deepEqual(calls[1].params, request);
  const submission = { ...request, previewId: "current-preview" };
  await client.install(submission);
  assert.deepEqual(calls[2], { method: "market.install", params: submission });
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
